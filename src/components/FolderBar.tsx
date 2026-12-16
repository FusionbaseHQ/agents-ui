import React from "react";
import {
  folderCompletion, folderCrumbs, folderNames, folderRequest, matchingFolders, openFolder,
  parsePlaces, visitFolder, type FolderPlaces,
} from "../utils/folders";
import { classifyImeEnter, FILESYSTEM_TEXT_INPUT_PROPS, isImeCompositionKey } from "./filesystemInput";
import type { FileExplorerPersistedEntry } from "./FileExplorerPanel";
import { Icon } from "./Icon";
import { showToast } from "../ui";

function readPlaces(key: string | null) {
  try {
    return parsePlaces(key ? localStorage.getItem(key) : null);
  } catch {
    return parsePlaces(null);
  }
}

export function useFolderPlaces(key: string | null, loadedRoot: string | null) {
  const [stored, setStored] = React.useState(() => ({ key, places: readPlaces(key) }));
  const places = stored.key === key ? stored.places : readPlaces(key);

  const update = React.useCallback((change: (current: FolderPlaces) => FolderPlaces) => {
    if (!key) return;
    const next = change(readPlaces(key));
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      showToast({ tone: "error", message: "Could not save folder shortcuts." });
    }
    setStored({ key, places: next });
  }, [key]);

  React.useEffect(() => {
    if (!loadedRoot || !key) return;
    update((current) => visitFolder(current, loadedRoot));
  }, [key, loadedRoot, update]);

  function toggle(path: string) {
    update((current) => ({
      ...current,
      pins: current.pins.includes(path) ? current.pins.filter((p) => p !== path) : [path, ...current.pins],
    }));
  }
  return { ...places, enabled: Boolean(key), toggle };
}

type Props = {
  root: string;
  target: string | null;
  projectFolder?: { path: string; label: string } | null;
  terminalPath?: string | null;
  places: ReturnType<typeof useFolderPlaces>;
  onNavigate: (path: string, entries: FileExplorerPersistedEntry[]) => void;
};

export type FolderBarHandle = {
  edit: () => void;
  open: (path: string) => void;
};

export const FolderBar = React.forwardRef<FolderBarHandle, Props>(function FolderBar(
  { root, target, projectFolder, terminalPath, places, onNavigate }, ref,
) {
  const location = target === null ? "Local" : "Remote";
  const [mode, setMode] = React.useState<"path" | "edit" | "places">("path");
  const [draft, setDraft] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [suggestions, setSuggestions] = React.useState<string[]>([]);
  const [completionDone, setCompletionDone] = React.useState(false);
  const [highlight, setHighlight] = React.useState(-1);
  const bar = React.useRef<HTMLDivElement>(null);
  const input = React.useRef<HTMLInputElement>(null);
  const crumbs = React.useRef<HTMLDivElement>(null);
  const composing = React.useRef(false);
  const generation = React.useRef(0);
  const timer = React.useRef<number>();
  const cache = React.useRef<{ parent: string; names: Promise<string[]> } | null>(null);
  const parts = React.useMemo(() => folderCrumbs(root), [root]);
  const listId = React.useId();

  // Every edit or dismissal supersedes outstanding replies, including a
  // slow folder check which finishes after the user chose another location.
  const invalidate = React.useCallback(() => {
    window.clearTimeout(timer.current);
    return ++generation.current;
  }, []);

  const close = React.useCallback(() => {
    invalidate();
    cache.current = null;
    composing.current = false;
    setMode("path");
    setBusy(false);
    setError("");
    setSuggestions([]);
    setCompletionDone(false);
    setHighlight(-1);
  }, [invalidate]);

  React.useLayoutEffect(() => {
    close();
    return () => {
      invalidate();
      cache.current = null;
    };
  }, [root, target, close, invalidate]);

  React.useLayoutEffect(() => {
    if (mode === "edit") input.current?.select();
    if (mode === "places") bar.current?.focus({ preventScroll: true });
    if (crumbs.current) crumbs.current.scrollLeft = crumbs.current.scrollWidth;
  }, [mode, root]);

  React.useEffect(() => {
    if (mode === "path" && !busy) return;
    const outside = (e: Event) => {
      if (e.target instanceof Node && !bar.current?.contains(e.target)) close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [mode, busy, close]);

  function edit() {
    close();
    setDraft(root);
    setMode("edit");
    input.current?.select();
  }

  async function open(value: string) {
    const id = invalidate();
    cache.current = null;
    setBusy(true);
    setError("");
    setMode("edit");
    setDraft(value);
    setSuggestions([]);
    setHighlight(-1);
    try {
      const request = folderRequest(value, root);
      const result = await openFolder(target, request, () => id === generation.current);
      if (!result || id !== generation.current) return;
      onNavigate(result.path, result.entries);
      close();
      bar.current?.focus({ preventScroll: true });
    } catch (err) {
      if (id !== generation.current) return;
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
      input.current?.focus();
    }
  }

  React.useImperativeHandle(ref, () => ({ edit, open }));

  function change(value: string, immediate = false) {
    const id = invalidate();
    setDraft(value);
    setBusy(false);
    setError("");
    setHighlight(-1);
    setSuggestions([]);
    setCompletionDone(false);
    if (!value || composing.current) return;
    timer.current = window.setTimeout(async () => {
      try {
        const { parent, prefix, partial } = folderCompletion(value, root);
        if (cache.current?.parent !== parent) {
          const current = () => id === generation.current || cache.current?.parent === parent;
          const names = folderNames(target, parent, current);
          cache.current = { parent, names };
        }
        const names = await cache.current.names;
        if (id !== generation.current) return;
        const matches = matchingFolders(names, prefix, partial);
        if (immediate && matches.length) change(matches[0]);
        else {
          setSuggestions(matches);
          setCompletionDone(true);
        }
      } catch {
        // Suggestions are optional. A denied parent must never block Enter.
        if (id === generation.current) {
          cache.current = null;
          setCompletionDone(true);
        }
      }
    }, immediate ? 0 : 240);
  }

  const parent = parts[parts.length - 2];
  const pinned = places.pins.includes(root);
  const recent = places.recent.filter((p) => p !== root && !places.pins.includes(p)).slice(0, 5);
  const shortcut = /Mac/.test(navigator.platform) ? "⌘⇧G" : "Ctrl+Shift+G";
  return (
    <div ref={bar} className="folderBar" tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || isImeCompositionKey(e.nativeEvent) || composing.current) return;
        e.preventDefault();
        close();
        bar.current?.focus();
      }}>
      {mode === "edit" ? (
        <>
          <input {...FILESYSTEM_TEXT_INPUT_PROPS} ref={input} value={draft} className="folderInput"
            aria-label={location + " folder path"} placeholder="/path or ~/folder" role="combobox"
            aria-autocomplete="list" aria-expanded={suggestions.length > 0}
            aria-controls={suggestions.length ? listId : undefined}
            aria-activedescendant={highlight >= 0 ? listId + "-" + highlight : undefined}
            aria-invalid={Boolean(error)} aria-busy={busy}
            onChange={(e) => change(e.currentTarget.value)}
            onCompositionStart={() => { composing.current = true; invalidate(); }}
            onCompositionEnd={(e) => { composing.current = false; change(e.currentTarget.value); }}
            onKeyDown={(e) => {
              if (classifyImeEnter(e.nativeEvent, composing.current) !== "none" ||
                  composing.current || isImeCompositionKey(e.nativeEvent)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                if (!busy) void open(suggestions[highlight] ?? e.currentTarget.value);
              } else if (e.key === "Tab" && !e.shiftKey && draft && !busy && (suggestions.length || !completionDone)) {
                e.preventDefault();
                if (suggestions.length) change(suggestions[Math.max(highlight, 0)]);
                else change(draft, true);
              } else if (suggestions.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                const step = e.key === "ArrowDown" ? 1 : -1;
                const index = (highlight < 0 && step < 0) ? suggestions.length - 1
                  : (highlight + step + suggestions.length) % suggestions.length;
                setHighlight(index);
                document.getElementById(listId + "-" + index)?.scrollIntoView({ block: "nearest" });
              }
            }}
          />
          <button type="button" title="Go to folder" disabled={busy || !draft} onClick={() => void open(draft)}>
            {busy ? <Icon name="refresh" size={14} className="iconSpin" /> : "↵"}
          </button>
          <button type="button" title="Cancel" onClick={close}><Icon name="close" size={14} /></button>
        </>
      ) : (
        <>
          <button type="button" title="Up one folder" disabled={!parent} onClick={() => parent && void open(parent.path)}>
            <Icon name="chevron-up" size={14} />
          </button>
          <button type="button" title={location + " home"} onClick={() => void open("~")}><Icon name="home" size={14} /></button>
          <div className="folderCrumbs" ref={crumbs} onClick={edit} title={target ? target + ":" + root : root}>
            {parts.map(({ name, path }, i) => (
              <React.Fragment key={path}>
                {i > 1 && <span aria-hidden="true">/</span>}
                <button type="button" title={path === root ? path + " · Go to folder (" + shortcut + ")" : path}
                  aria-label={path === root ? "Edit " + location.toLowerCase() + " path " + path : "Open " + path}
                  onClick={(e) => { e.stopPropagation(); if (path === root) edit(); else void open(path); }}>
                  <bdi>{name}</bdi>
                </button>
              </React.Fragment>
            ))}
            {!root && <button type="button">Go to folder…</button>}
          </div>
          <button type="button" title="Pinned and recent folders" aria-expanded={mode === "places"}
            onClick={() => mode === "places" ? close() : setMode("places")}>
            <Icon name="chevron-down" size={14} />
          </button>
        </>
      )}
      {error && <div className="folderPopup folderError" role="alert">{error}</div>}
      {suggestions.length > 0 && (
        <div className="folderPopup" role="listbox" id={listId} aria-label={location + " folders"}>
          {suggestions.map((path, i) => (
            <button type="button" role="option" key={path} id={listId + "-" + i}
              aria-selected={highlight === i} title={path} tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()} onClick={() => void open(path)}>
              <Icon name="folder" size={14} /><span dir="rtl"><bdi>{path}</bdi></span>
            </button>
          ))}
        </div>
      )}
      {mode === "places" && (
        <div className="folderPopup" role="group" aria-label={location + " locations"}>
          <button type="button" onClick={edit}>Go to folder… <kbd>{shortcut}</kbd></button>
          <button type="button" onClick={() => void open("/")}>Filesystem root <kbd>/</kbd></button>
          {projectFolder && projectFolder.path !== root && (
            <button type="button" title={projectFolder.path} onClick={() => void open(projectFolder.path)}>
              {projectFolder.label}
            </button>
          )}
          {terminalPath && <button type="button" title={terminalPath} onClick={() => void open(terminalPath)}>
            Reveal terminal directory
          </button>}
          <button type="button" disabled={!root || !places.enabled} onClick={() => places.toggle(root)}
            title={places.enabled ? root : "Waiting for SSH user identification"}>
            <Icon name="pin" size={13} />{pinned ? "Unpin current folder" : "Pin current folder"}
          </button>
          {places.pins.length > 0 && <div className="folderLabel">Pinned</div>}
          {places.pins.map((path) => (
            <div className="folderPin" key={path}>
              <button type="button" title={path} onClick={() => void open(path)}><span>{path}</span></button>
              <button type="button" title={"Unpin " + path} onClick={() => {
                // This button is about to disappear. Keep Escape scoped to the menu.
                bar.current?.focus({ preventScroll: true });
                places.toggle(path);
              }}><Icon name="close" size={13} /></button>
            </div>
          ))}
          {recent.length > 0 && <div className="folderLabel">Recent</div>}
          {recent.map((path) => (
            <button type="button" key={path} title={path} onClick={() => void open(path)}><span>{path}</span></button>
          ))}
        </div>
      )}
    </div>
  );
});
