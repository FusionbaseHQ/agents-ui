export type FsEntry = { name: string; path: string; isDir: boolean; size: number };
type Request = { target: string | null; root: string; path: string; background: boolean; revision: number };
type Update = { revision: number; prefix: number; suffix: number; entries: FsEntry[] };
type Listing = { entries: FsEntry[]; base?: FsEntry[]; prefix: number; suffix: number };

// Snapshots belong to immutable arrays, including while a project is parked.
// Persisted arrays and optimistic edits have no token and get a full listing.
export function createDirectoryReader(read: (request: Request) => Promise<Update>) {
  const versions = new WeakMap<FsEntry[], number>();
  const polls = new Map<string, Promise<Listing>>();

  async function fetch(request: Request, base?: FsEntry[]): Promise<Listing> {
    const { prefix, suffix, entries: changed, revision } = await read(request);
    if (!Number.isSafeInteger(prefix) || prefix < 0 || !Number.isSafeInteger(suffix) || suffix < 0 ||
        prefix + suffix > (request.revision ? base!.length : 0) || !Array.isArray(changed)) {
      throw new Error("Invalid directory refresh");
    }
    let entries = changed;
    if (base && !changed.length && prefix + suffix === base.length) {
      entries = base;
    } else if (base && (prefix || suffix)) {
      entries = base.slice(0, prefix).concat(changed, base.slice(base.length - suffix));
    }
    if (revision) versions.set(entries, revision);
    return { entries, base, prefix, suffix };
  }

  return (root: string, path: string, target: string | null, base: FsEntry[] | undefined, background: boolean) => {
    const revision = base ? versions.get(base) ?? 0 : 0;
    const request = { root, path, target, revision, background };
    // Only share concurrent background reads. A manual open or refresh
    // always gets a fresh foreground listing with the existing SSH priority.
    const key = JSON.stringify([target, root, path]);
    if (!background) {
      // Future polls must not share a read from before a manual refresh.
      polls.delete(key);
      return fetch(request, base);
    }
    const pending = polls.get(key);
    if (pending) return pending;
    const result = fetch(request, base).finally(() => {
      if (polls.get(key) === result) polls.delete(key);
    });
    polls.set(key, result);
    return result;
  };
}

// Per explorer. A user action supersedes older work, while a burst of
// watcher notifications during a load requests exactly one fresh listing.
type DirectoryRequest = { path: string; again: boolean };
export class DirectoryRequests {
  private active = new Map<string, DirectoryRequest>();

  busy(path: string) { return this.active.has(path); }
  current(request: DirectoryRequest) { return this.active.get(request.path) === request; }
  invalidate(path: string) { this.active.delete(path); }
  invalidateMatching(matches: (path: string) => boolean) {
    const interrupted = new Set<string>();
    for (const path of this.active.keys()) {
      if (!matches(path)) continue;
      this.active.delete(path);
      interrupted.add(path);
    }
    return interrupted;
  }
  clear() { this.active.clear(); }

  load(path: string): DirectoryRequest {
    const request = { path, again: false };
    this.active.set(path, request);
    return request;
  }

  poll(path: string) {
    const active = this.active.get(path);
    if (!active) return this.load(path);
    active.again = true;
    return undefined;
  }

  finish(request: DirectoryRequest): boolean {
    if (!this.current(request)) return false;
    this.active.delete(request.path);
    return request.again;
  }
}

// Check the small set of open directories against a removal batch in
// O(path depth), even when a checkout removes thousands of siblings.
export function directorySubtrees(roots: string[]) {
  const paths = new Set(roots);
  return (path: string) => {
    if (paths.has(path)) return true;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      if (paths.has(path.slice(0, i))) return true;
    }
    return path.startsWith("/") && paths.has("/");
  };
}

export function removedDirectories(old: FsEntry[], listing: Listing): string[] {
  // A second explorer may have shared a read from a different revision.
  // Only the exact base can skip the unchanged prefix and suffix.
  const same = old === listing.base;
  const start = same ? listing.prefix : 0;
  const keep = same ? listing.suffix : 0;
  const removed = new Set<string>();
  for (let i = start; i < old.length - keep; i++) {
    if (old[i].isDir) removed.add(old[i].path);
  }
  for (let i = start; removed.size && i < listing.entries.length - keep; i++) {
    if (listing.entries[i].isDir) removed.delete(listing.entries[i].path);
  }
  return [...removed];
}

type VisibleItem =
  | { type: "entry"; entry: FsEntry; depth: number }
  | { type: "loading"; path: string; depth: number }
  | { type: "error"; path: string; depth: number; message: string }
  | { type: "status"; path: string; depth: number; message: string };

type DirectoryState = { entries: FsEntry[]; loading: boolean; error: string | null };
type Section = { type: "range"; entries: FsEntry[]; first: number; end: number; depth: number }
  | Exclude<VisibleItem, { type: "entry" }>;

// A directory contributes one contiguous range plus a break at each open
// child. Switching projects doesn't allocate a row object for every file.
export class DirectoryRows {
  private sections: Section[] = [];
  length = 0;

  constructor(open: boolean, root: string, expanded: ReadonlySet<string>,
    directories: Record<string, DirectoryState>, filter: string) {
    if (!open) return;
    if (!root) {
      this.sections.push({ type: "status", path: "", depth: 0, message: "resolving remote folder…" });
      this.length++;
      return;
    }
    const query = filter.trim().toLowerCase();
    const visited = new Set<string>();
    const hasChildren = expanded.size > 1 || !expanded.has(root);
    const walk = (path: string, depth: number) => {
      // Persisted or remote entries can contain a reference to an ancestor.
      if (visited.has(path)) return;
      visited.add(path);
      const state = directories[path];
      if (!state || state.error || (state.loading && (depth > 0 || !state.entries.length))) {
        if (!query) {
          this.sections.push(state?.error
            ? { type: "error", path, depth, message: state.error }
            : { type: "loading", path, depth });
          this.length++;
        }
        if (depth || !state) return;
      }
      const entries = state.entries;
      const add = (first: number, end: number) => {
        if (first === end) return;
        if (query) {
          const matches = [];
          for (let i = first; i < end; i++) {
            if (entries[i].name.toLowerCase().includes(query)) matches.push(entries[i]);
          }
          if (!matches.length) return;
          this.sections.push({ type: "range", entries: matches, first: 0, end: matches.length, depth });
          this.length += matches.length;
        } else {
          this.sections.push({ type: "range", entries, first, end, depth });
          this.length += end - first;
        }
      };
      let first = 0;
      if (hasChildren) {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!entry.isDir || !expanded.has(entry.path)) continue;
          add(first, i + 1);
          first = i + 1;
          walk(entry.path, depth + 1);
        }
      }
      add(first, entries.length);
    };
    walk(root, 0);
  }

  indexOfEntry(matches: (entry: FsEntry) => boolean): number {
    let index = 0;
    for (const section of this.sections) {
      if (section.type !== "range") { index++; continue; }
      for (let i = section.first; i < section.end; i++, index++) {
        if (matches(section.entries[i])) return index;
      }
    }
    return -1;
  }

  slice(start: number, end: number): VisibleItem[] {
    const out: VisibleItem[] = [];
    let row = 0;
    for (const section of this.sections) {
      if (row >= end) break;
      if (section.type !== "range") {
        if (row >= start) out.push(section);
        row++;
        continue;
      }
      const { entries, first, end: limit, depth } = section;
      const stop = Math.min(limit, first + end - row);
      for (let i = first + Math.max(0, start - row); i < stop; i++) {
        out.push({ type: "entry", entry: entries[i], depth });
      }
      row += limit - first;
    }
    return out;
  }
}
