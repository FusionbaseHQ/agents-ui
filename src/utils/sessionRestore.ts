// The foreground tab is restored separately. Check known backends together
// while keeping actual shell launches, names and saved commands in order.
const GROUP = 4;
type Saved = { persistId: string; sessionKind?: string; worktree?: unknown };
type Attached = { id: string; persistId?: string | null; exited: boolean; adopted: boolean };
type Claim = [persistId: string, id: string, exited: boolean];

type ProjectTab = Saved & { projectId: string };

// A PTY launch failure is not a request to delete a saved tab. Keep the
// persistent identity for autosave, sidebar order and every Canvas layout,
// but give the placeholder its own id so it cannot consume backend output.
export function failedRestore<T extends ProjectTab & {
  persistent?: boolean;
  sshTarget?: string | null;
  sshRootDir?: string | null;
}>(tab: T, id: string, reason: string, isSsh: boolean) {
  return {
    ...tab,
    id,
    command: "",
    persistent: tab.persistent ?? false,
    sshTarget: tab.sshTarget ?? null,
    sshRootDir: tab.sshRootDir ?? null,
    connectionState: "disconnected" as const,
    disconnectReason: reason || "The terminal could not be opened.",
    manualReconnectAvailable: !(tab.worktree && isSsh),
    worktreeUnavailable: Boolean(tab.worktree),
    restoreUnavailable: true,
    exited: true,
  };
}

// Only a fresh non-persistent shell needs its saved input. A successful
// adoption already has a running command or scrollback to recover.
export function restoreInput(tab: {
  launchCommand?: string | null;
  restoreCommand?: string | null;
  persistent?: boolean;
  exited?: boolean;
  backendAttachment?: { adopted: boolean };
}) {
  if (tab.persistent || tab.exited || tab.backendAttachment?.adopted || tab.launchCommand) return null;
  return tab.restoreCommand?.trim().replace(/\r?\n/g, " ") || null;
}

// Only alive for the startup pass. Deleting a project can race an unclaimed
// backend, a launch already in flight, or a tab waiting for a batch flush.
export class RestoreProjects {
  private removed = new Set<string>();
  private discarded = new Set<string>();

  constructor(
    private tabs: ProjectTab[],
    private known: ReadonlyMap<string, [string, boolean]>,
    private unclaimed: Set<string>,
    private close: (id: string) => void,
  ) {}

  remove(projectId: string) {
    this.removed.add(projectId);
    for (const tab of this.tabs) {
      if (tab.projectId !== projectId || tab.sessionKind === "vnc") continue;
      const id = this.known.get(tab.persistId)?.[0];
      if (id && this.unclaimed.has(id)) this.accept(tab, id);
    }
  }

  includes(tab: ProjectTab) {
    return !this.removed.has(tab.projectId);
  }

  accept(tab: ProjectTab, id: string) {
    if (this.includes(tab)) return true;
    if (!this.discarded.has(id) && tab.sessionKind !== "vnc") {
      // Older records can repeat a persistent identity in two projects.
      // Never retire a shared backend still wanted by a surviving project.
      if (this.tabs.some(other => other.persistId === tab.persistId && this.includes(other))) return false;
      this.discarded.add(id);
      this.unclaimed.delete(id);
      this.close(id);
    }
    return false;
  }
}

type TerminalStatus = {
  id: string;
  sessionKind?: string;
  exited?: boolean;
  closing?: boolean;
  connectionState?: string;
};

function checkable(session: TerminalStatus) {
  return session.sessionKind !== "vnc" && !session.exited && !session.closing &&
    session.connectionState !== "reconnecting";
}

// Scope the comparison to terminals that existed when the check started.
// An IPC reply from before a new tab opened cannot declare that tab lost.
export async function missingTerminals<S extends TerminalStatus>(
  current: () => ReadonlyMap<string, S>,
  check: (ids: string[]) => Promise<[string, number | null][]>,
  recover: (id: string, through: number) => void,
): Promise<S[]> {
  const ids = [];
  for (const session of current().values()) if (checkable(session)) ids.push(session.id);
  if (!ids.length) return [];
  const unavailable = await check(ids);
  const missing: S[] = [];
  for (const [id, through] of unavailable) {
    const session = current().get(id);
    if (!session) continue;
    if (through !== null) recover(id, through);
    else if (checkable(session)) missing.push(session);
  }
  return missing;
}

export async function restoreBackgroundTabs<T extends Saved, A extends Attached, R>(
  candidates: T[],
  known: ReadonlyMap<string, [string, boolean]>,
  adopt: ((claims: Claim[]) => Promise<(A | null)[]>) | undefined,
  restore: (item: T, attachment?: A) => Promise<R | null>,
  publish: (ready: R[], remaining: number) => void,
  cancelled: () => boolean,
  includes: (item: T) => boolean = () => true,
) {
  let ready: R[] = [];
  let attempted = 0;
  let published = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (cancelled() || published === attempted) return;
    published = attempted;
    publish(ready, candidates.length - attempted);
    ready = [];
  };
  try {
    for (let offset = 0; offset < candidates.length && !cancelled(); offset += GROUP) {
      const group = candidates.slice(offset, offset + GROUP);
      const matches = new Map<string, A>();
      if (adopt && known.size) {
        const claims: Claim[] = [];
        for (const item of group) {
          if (!includes(item)) continue;
          const previous = known.get(item.persistId);
          if (previous && item.sessionKind !== "vnc" && !item.worktree) claims.push([item.persistId, ...previous]);
        }
        if (claims.length > 1) {
          // A lost response is safe to retry through the normal single
          // session path. The native batch operation cannot launch a PTY.
          const results = await adopt(claims).catch(() => []);
          claims.forEach(([persistId, id, exited], index) => {
            const result = results?.[index];
            if (result?.adopted && result.id === id && result.persistId === persistId && result.exited === exited) {
              matches.set(persistId, result);
            }
          });
        }
      }
      for (const item of group) {
        if (cancelled()) return;
        const restored = includes(item) ? await restore(item, matches.get(item.persistId)) : null;
        if (cancelled()) return;
        if (restored) ready.push(restored);
        attempted++;
        // Never hold completed sessions behind a slow SSH or shell launch.
        timer ??= setTimeout(flush, 12);
      }
      flush();
    }
  } finally {
    flush();
  }
}
