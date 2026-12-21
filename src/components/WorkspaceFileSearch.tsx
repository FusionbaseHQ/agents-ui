import { scanWorkspaceFiles } from "../utils/workspaceFileScan";
import React from "react";
import { Icon } from "./Icon";
import {
  FILESYSTEM_TEXT_INPUT_PROPS,
  isImeCompositionKey,
  isUnsupportedFilenameEncodingError,
} from "./filesystemInput";

type FsEntry = {
  name: string;
  path: string;
  rel: string;
  lowerPath: string;
  lowerName: string;
};

type WorkspaceFileSearchProps = {
  isOpen: boolean;
  provider: "local" | "ssh";
  rootDir: string;
  sshTarget?: string | null;
  onOpenFile: (path: string) => void;
  onClose: () => void;
};

const MIN_BACKEND_QUERY_LENGTH = 2;
const MAX_RESULTS = 80;
const SAMPLE_CACHE_TTL_MS = 60_000;
const MAX_CACHED_ROOTS = 12;
const collator = new Intl.Collator();

type SampleCacheEntry = {
  entries: FsEntry[];
  status: string;
  createdAt: number;
  loading: boolean;
};

const sampleCache = new Map<string, SampleCacheEntry>();

function sampleCacheKey(provider: "local" | "ssh", root: string, target: string): string {
  return `${provider}\0${target}\0${root}`;
}

function indexPaths(root: string, paths: string[]): FsEntry[] {
  // A backslash is a valid part of a POSIX basename, including over SSH.
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(root);
  const separator = windows ? "\\" : "/";
  const prefix = (windows ? root.replaceAll("/", "\\").replace(/\\+$/, "") : root.replace(/\/+$/, "")) + separator;
  return paths.map(path => {
    const display = windows ? path.replaceAll("/", "\\") : path;
    const rel = display.startsWith(prefix) ? display.slice(prefix.length) : display;
    const name = rel.slice(rel.lastIndexOf(separator) + 1);
    return { name, path, rel, lowerPath: rel.toLowerCase(), lowerName: name.toLowerCase() };
  });
}

function fuzzyScore(entry: FsEntry, q: string): number | null {
  if (!q) return 1;
  const { lowerName: base, lowerPath: text } = entry;
  if (base === q) return 200;
  if (base.startsWith(q)) return 170;
  if (base.includes(q)) return 145;
  if (text.includes(q)) return 120;

  let qi = 0;
  let consecutive = 0;
  let bestRun = 0;
  let first = -1;
  for (let i = 0; i < text.length && qi < q.length; i++) {
    if (text[i] === q[qi]) {
      if (first < 0) first = i;
      qi++;
      consecutive++;
      bestRun = Math.max(bestRun, consecutive);
    } else {
      consecutive = 0;
    }
  }
  if (qi !== q.length) return null;
  return 60 + bestRun * 8 - Math.max(0, first);
}

export function WorkspaceFileSearch(props: WorkspaceFileSearchProps) {
  if (!props.isOpen) return null;
  const target = props.provider === "ssh" ? (props.sshTarget ?? "").trim() : null;
  const location = sampleCacheKey(props.provider, props.rootDir, target ?? "");
  // A location change must never offer a path from the previous project,
  // even for the first paint while an old IPC reply is being delivered.
  return <FilePicker key={location} location={location} rootDir={props.rootDir}
    target={target} onOpenFile={props.onOpenFile} onClose={props.onClose} />;
}

function FilePicker({ location, rootDir, target, onOpenFile, onClose }:
  Pick<WorkspaceFileSearchProps, "rootDir" | "onOpenFile" | "onClose"> & { location: string; target: string | null }) {
  const [query, setQuery] = React.useState("");
  const [sample, setSample] = React.useState(() => {
    const cached = sampleCache.get(location);
    if (cached && Date.now() - cached.createdAt <= SAMPLE_CACHE_TTL_MS) return cached;
    const status = !rootDir ? "Workspace root unavailable" :
      target === "" ? "Missing SSH target." : "Loading workspace sample...";
    return { entries: [] as FsEntry[], status, createdAt: 0, loading: !!rootDir && target !== "" };
  });
  const [searchState, setSearchState] = React.useState<{
    query: string; entries: FsEntry[]; status: string; phase: "loading" | "ready" | "error";
  } | null>(null);
  const [selection, setSelection] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const compositionRef = React.useRef(false);
  const q = query.trim();
  function changeQuery(value: string) {
    if (value.trim() !== q) {
      setSelection(null);
      setSearchState(null);
    }
    setQuery(value);
  }

  React.useLayoutEffect(() => { inputRef.current?.focus(); }, []);

  React.useEffect(() => {
    if (!rootDir || target === "" || sample.createdAt) return;
    const files: FsEntry[] = [];
    return scanWorkspaceFiles(rootDir, target, null, page => {
      files.push(...indexPaths(rootDir, page.paths));
      if (!page.done) {
        setSample({ entries: files.slice(), status: "Loading workspace sample...", createdAt: 0, loading: true });
        return;
      }
      if (page.error) {
        setSample({ entries: files, status: "Workspace sample failed: " + page.error, createdAt: 0, loading: false });
        return;
      }
      const status = files.length.toLocaleString() + " sampled" +
        (page.capped ? " (limited)" : "") + (page.skipped ? " - some folders skipped" : "") +
        " - type " + MIN_BACKEND_QUERY_LENGTH + "+ chars to search all";
      const now = Date.now();
      for (const [key, entry] of sampleCache) {
        if (now - entry.createdAt > SAMPLE_CACHE_TTL_MS) sampleCache.delete(key);
      }
      if (sampleCache.size >= MAX_CACHED_ROOTS) {
        const oldest = sampleCache.keys().next();
        if (!oldest.done) sampleCache.delete(oldest.value);
      }
      const next = { entries: files, status, createdAt: now, loading: false };
      sampleCache.set(location, next);
      setSample(next);
    });
  }, [location, rootDir, target, sample.createdAt]);

  React.useLayoutEffect(() => {
    if (!rootDir || q.length < MIN_BACKEND_QUERY_LENGTH || target === "") return;
    let cancel: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      setSearchState({ query: q, entries: [], status: "Searching full workspace...", phase: "loading" });
      cancel = scanWorkspaceFiles(rootDir, target, q, page => {
        const entries = indexPaths(rootDir, page.paths);
        const status = page.error ? "Full search failed: " + page.error :
          entries.length.toLocaleString() + " full-search match" + (entries.length === 1 ? "" : "es") +
            (page.capped ? " (limited)" : "");
        setSearchState({ query: q, entries, status, phase: page.error ? "error" : "ready" });
      });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      cancel?.();
    };
  }, [q, rootDir, target]);

  const full = searchState?.query === q && searchState.phase === "ready";
  const entries = full ? searchState.entries : sample.entries;
  const results = React.useMemo(() => {
    const lower = q.toLowerCase();
    const matches: { entry: FsEntry; score: number }[] = [];
    for (const entry of entries) {
      const score = fuzzyScore(entry, lower);
      if (score !== null) matches.push({ entry, score });
    }
    return matches.sort((a, b) => b.score - a.score || collator.compare(a.entry.rel, b.entry.rel)).slice(0, MAX_RESULTS);
  }, [entries, q]);

  const status = !rootDir || target === "" || q.length < MIN_BACKEND_QUERY_LENGTH ? sample.status :
    searchState?.query === q ? searchState.status : "Preparing full workspace search...";

  // Preserve the highlighted path when a late page changes its rank.
  const selectedIndex = selection ? Math.max(0, results.findIndex(item => item.entry.path === selection)) : 0;

  const openResult = React.useCallback(
    (index: number) => {
      const item = results[index];
      if (!item) return;
      onOpenFile(item.entry.path);
      onClose();
    },
    [onClose, onOpenFile, results],
  );

  const onKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if (compositionRef.current || isImeCompositionKey(event.nativeEvent)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelection(results[Math.min(selectedIndex + 1, results.length - 1)]?.entry.path ?? null);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelection(results[Math.max(0, selectedIndex - 1)]?.entry.path ?? null);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        openResult(selectedIndex);
      }
    },
    [onClose, openResult, results, selectedIndex],
  );

  const listboxId = React.useId();
  const activeOptionId =
    results.length > 0 && selectedIndex >= 0 && selectedIndex < results.length
      ? `${listboxId}-opt-${selectedIndex}`
      : undefined;
  React.useLayoutEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);

  return (
    <div className="workspaceFileSearchBackdrop" onClick={onClose}>
      <div
        className="workspaceFileSearch"
        role="dialog"
        aria-modal="true"
        aria-label="Search workspace files"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Tab") {
            event.preventDefault();
            inputRef.current?.focus();
          }
        }}
      >
        <div className="workspaceFileSearchInputRow">
          <Icon name="search" size={15} />
          <input
            {...FILESYSTEM_TEXT_INPUT_PROPS}
            ref={inputRef}
            className="workspaceFileSearchInput"
            role="combobox"
            aria-expanded={results.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            onCompositionStart={() => {
              compositionRef.current = true;
            }}
            onCompositionEnd={(event) => {
              compositionRef.current = false;
              changeQuery(event.currentTarget.value);
            }}
            onKeyDown={onKeyDown}
            placeholder="Open file by name or path"
            aria-label="Search workspace files by name or path"
          />
        </div>
        <div
          className="workspaceFileSearchStatus"
          role={isUnsupportedFilenameEncodingError(status) ? "alert" : "status"}
          aria-live={isUnsupportedFilenameEncodingError(status) ? "assertive" : "polite"}
        >
          {status}
        </div>
        <div
          id={listboxId}
          className="workspaceFileSearchList"
          role="listbox"
          aria-label="Matching files"
        >
          {results.length === 0 ? (
            <div className="workspaceFileSearchEmpty">
              {searchState?.phase === "loading"
                ? "Searching..."
                : sample.loading && !full ? "Scanning..." : "No matching files."}
            </div>
          ) : (
            results.map((item, index) => (
              <button
                key={item.entry.path}
                id={`${listboxId}-opt-${index}`}
                type="button"
                role="option"
                aria-selected={index === selectedIndex}
                className={`workspaceFileSearchItem ${index === selectedIndex ? "workspaceFileSearchItemSelected" : ""}`}
                onMouseMove={() => setSelection(item.entry.path)}
                onClick={() => openResult(index)}
                title={item.entry.path}
              >
                <Icon name="file" size={14} />
                <span className="workspaceFileSearchName">{item.entry.name}</span>
                <span className="workspaceFileSearchPath">{item.entry.rel}</span>
              </button>
            ))
          )}
        </div>
        <div className="workspaceFileSearchFooter">
          <kbd>Up</kbd><kbd>Down</kbd> navigate <kbd>Enter</kbd> open <kbd>Esc</kbd> close
        </div>
      </div>
    </div>
  );
}
