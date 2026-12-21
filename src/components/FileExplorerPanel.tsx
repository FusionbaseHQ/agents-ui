import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import React from "react";
import { createPortal } from "react-dom";
import { shortenPathSmart } from "../pathDisplay";
import { modelPath } from "../fileViewer/model/types";
import { mediaKind } from "../fileViewer/media/types";
import { useClampedMenuPosition } from "../hooks/useClampedMenuPosition";
import { Icon } from "./Icon";
import { FolderBar, useFolderPlaces, type FolderBarHandle } from "./FolderBar";
import { localPlacesKey, sshPlacesKey, tabFileRoot } from "../utils/folders";
import type { ExplorerFileMode } from "../utils/workspaceFiles";
import {
  FILESYSTEM_TEXT_INPUT_PROPS,
  armImeSubmitSuppression,
  classifyImeEnter,
  consumeImeSubmitSuppression,
  isInvalidPosixBasename,
  isUnsupportedFilenameEncodingError,
} from "./filesystemInput";
import { ConfirmActionModal } from "./modals/ConfirmActionModal";
import { PathPickerModal } from "./modals/PathPickerModal";
import { showToast } from "../ui";
import { createDirectoryReader, DirectoryRequests, DirectoryRows, directorySubtrees, removedDirectories, type FsEntry } from "../utils/directoryUpdates";

// Bounded LRU cache for downloaded SSH files to avoid re-downloading during the same session
const MAX_SSH_FILE_CACHE_ENTRIES = 64;
const sshFileCache = new Map<string, string>();
const dragIconCache = new Map<"file" | "folder", string>();

const RESTORED_TREE_RESUME_MS = 120;
const readDirectory = createDirectoryReader(request => invoke("refresh_fs_entries", request));

type DirectoryListing = {
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string }>;
  truncated?: boolean;
};

type SshDownloadProgress = {
  transferId: string;
  phase: "transferring" | "retrying" | "finalizing";
  bytesTransferred: number;
  totalBytes: number | null;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
  attempt: number;
};

type SshDownloadResult = {
  localPath: string;
};

type TransferStatus = {
  type: "download" | "upload";
  fileName: string;
  phase: "choosing" | "active" | "success" | "error" | "cancelled";
  error?: string;
  current?: number;
  total?: number;
  transferId?: string;
  downloadPhase?: SshDownloadProgress["phase"];
  bytesTransferred?: number;
  totalBytes?: number | null;
  bytesPerSecond?: number | null;
  etaSeconds?: number | null;
  attempt?: number;
  cancelRequested?: boolean;
  cancelError?: string;
  localPath?: string;
};

type DownloadPickerState = {
  entry: FsEntry;
  initialDirectory: string | null;
};

type DirectoryState = {
  entries: FsEntry[];
  loading: boolean;
  error: string | null;
};

export type FileExplorerPersistedEntry = {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
};

export type FileExplorerPersistedDirState = {
  entries: FileExplorerPersistedEntry[];
  error: string | null;
};

export type FileExplorerPersistedState = {
  root: string;
  expandedDirs: string[];
  dirStateByPath: Record<string, FileExplorerPersistedDirState>;
  scrollTop: number;
};

type FileExplorerPersistedTreeSnapshot = Omit<FileExplorerPersistedState, "scrollTop">;

// Directory listings are immutable arrays. Checking their identity costs
// one comparison per open directory, independent of the number of files.
function sameTreeSnapshot(previous: FileExplorerPersistedState | null | undefined, next: FileExplorerPersistedState) {
  if (!previous || previous.root !== next.root || previous.scrollTop !== next.scrollTop ||
      previous.expandedDirs.length !== next.expandedDirs.length ||
      previous.expandedDirs.some((value, i) => value !== next.expandedDirs[i])) return false;
  const paths = Object.keys(next.dirStateByPath);
  return paths.length === Object.keys(previous.dirStateByPath).length && paths.every(path => {
    const a = previous.dirStateByPath[path];
    const b = next.dirStateByPath[path];
    return a?.entries === b.entries && a.error === b.error;
  });
}

type ScrollAnchor = {
  path: string;
  offsetTop: number;
};

type FileTypeBadgeKind =
  | "python"
  | "shell"
  | "json"
  | "yaml"
  | "toml"
  | "ts"
  | "js"
  | "markup"
  | "styles"
  | "markdown"
  | "sql"
  | "image"
  | "archive"
  | "config";

type FileTypeBadge = { label: string; kind: FileTypeBadgeKind };

function normalizePath(input: string): string {
  if (input.length === 0) return "";
  if (input === "/") return "/";
  return input.replace(/\/+$/, "");
}

function restoredTree(root: string, saved?: FileExplorerPersistedState | null) {
  if (!root || !saved?.root || normalizePath(saved.root) !== root) return null;
  const expanded = new Set([root]);
  for (const raw of saved.expandedDirs ?? []) {
    const path = normalizePath(raw);
    if (path) expanded.add(path);
  }
  const directories: Record<string, DirectoryState> = {};
  for (const [raw, value] of Object.entries(saved.dirStateByPath ?? {})) {
    const path = normalizePath(raw);
    if (path) directories[path] = {
      entries: Array.isArray(value.entries) ? value.entries : [], loading: false, error: value.error ?? null,
    };
  }
  const scroll = Number.isFinite(saved.scrollTop) ? Math.max(0, saved.scrollTop) : 0;
  return { expanded, directories, scroll };
}

/**
 * SSH roots arrive already resolved to an absolute path. Anything else ("~",
 * "~/code", a relative path) is *unresolved* and yields "" so the panel waits,
 * instead of silently listing a different directory ("~/code" used to become
 * "/code", and "~" the filesystem root).
 */
function normalizeSshRootPath(input: string): string {
  if (!input.startsWith("/")) return "";
  return normalizePath(input);
}

/** Short, row-sized reason for a failed directory load (full text in the tooltip). */
function directoryErrorLabel(message: string): string {
  const lower = message.toLowerCase();
  if (lower.startsWith("permission denied")) return "permission denied";
  if (lower.startsWith("no such directory")) return "folder not found";
  if (lower.startsWith("not a directory")) return "not a folder";
  if (lower.includes("entry safety limit")) return "too many entries to list";
  if (lower.includes("batchmode") || lower.includes("permission denied (")) return "SSH authentication failed";
  if (lower.includes("known_hosts") || lower.includes("host key")) return "SSH host key not trusted";
  if (lower.includes("ssh is busy")) return "SSH busy";
  if (lower.includes("safety deadline") || lower.includes("timed out")) return "timed out";
  if (lower.includes("incomplete response") || lower.includes("connection")) return "connection problem";
  return "failed to load";
}

function dirname(input: string): string {
  const path = normalizePath(input);
  const idx = path.lastIndexOf("/");
  if (idx < 0) return path;
  if (idx === 0) return "/";
  return path.slice(0, idx);
}

function basename(input: string): string {
  // Local app paths and SSH paths are POSIX. A backslash is a literal
  // filename character and must not be silently reinterpreted as a separator.
  const path = normalizePath(input);
  if (!path) return "";
  if (path === "/") return "/";
  const idx = path.lastIndexOf("/");
  if (idx < 0) return path;
  return path.slice(idx + 1);
}

function getFileTypeBadge(name: string): FileTypeBadge | null {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot + 1) : "";

  if (["py", "pyw"].includes(ext)) return { label: "PY", kind: "python" };
  if (["sh", "bash", "zsh", "fish", "ksh"].includes(ext)) return { label: "SH", kind: "shell" };
  if (["json", "jsonc", "json5"].includes(ext)) return { label: "{}", kind: "json" };
  if (["yaml", "yml"].includes(ext)) return { label: "YML", kind: "yaml" };
  if (["toml"].includes(ext)) return { label: "TOML", kind: "toml" };
  if (["ts", "tsx"].includes(ext)) return { label: "TS", kind: "ts" };
  if (["js", "jsx", "cjs", "mjs"].includes(ext)) return { label: "JS", kind: "js" };
  if (["html", "htm", "xml", "svg"].includes(ext)) return { label: "HTML", kind: "markup" };
  if (["css", "scss", "less"].includes(ext)) return { label: "CSS", kind: "styles" };
  if (["md", "mdx", "rst", "txt"].includes(ext)) return { label: "MD", kind: "markdown" };
  if (["sql"].includes(ext)) return { label: "SQL", kind: "sql" };
  if (ext === "xlsx") return { label: "XLS", kind: "markup" };
  if (modelPath(lower)) return { label: "3D", kind: "image" };
  const media = mediaKind(lower);
  if (media) return { label: media === "audio" ? "AUD" : "VID", kind: "image" };
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff"].includes(ext)) {
    return { label: "IMG", kind: "image" };
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tar.xz") || lower.endsWith(".tar.bz2")) {
    return { label: "ARC", kind: "archive" };
  }
  if (["zip", "7z", "rar", "tar", "gz", "xz", "bz2"].includes(ext)) {
    return { label: "ARC", kind: "archive" };
  }
  if (
    ["env", "ini", "cfg", "conf", "lock"].includes(ext) ||
    ["dockerfile", "makefile", "justfile", "procfile"].includes(lower)
  ) {
    return { label: "CFG", kind: "config" };
  }
  return null;
}

function joinPath(dir: string, name: string): string {
  const base = normalizePath(dir);
  if (base === "/") return `/${name}`;
  return `${base}/${name}`;
}

function ancestorDirsWithinRoot(path: string, root: string): string[] {
  const target = normalizePath(path);
  const base = normalizePath(root);
  if (!target || !base) return [];
  if (target !== base && !target.startsWith(base === "/" ? "/" : `${base}/`)) return [];

  const dirs: string[] = [];
  let cur = dirname(target);
  const seen = new Set<string>();
  while (cur && cur !== base && cur !== "." && !seen.has(cur)) {
    dirs.push(cur);
    seen.add(cur);
    cur = dirname(cur);
  }
  return [base, ...dirs.reverse()];
}

function findVisibleEntryIndex(items: DirectoryRows | null, path: string): number {
  const normalized = normalizePath(path);
  if (!normalized || !items) return -1;
  return items.indexOfEntry(entry => entry.path === normalized || normalizePath(entry.path) === normalized);
}

function clampScrollTop(value: number, el: HTMLElement): number {
  const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
  return Math.max(0, Math.min(value, maxScrollTop));
}

function parseFileUrlPath(data: string): string | null {
  if (!data.startsWith("file://")) return null;
  const rest = data.slice("file://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx < 0) return null;
  const rawPath = rest.slice(slashIdx);
  try {
    const decoded = decodeURIComponent(rawPath);
    if (/^\/[A-Za-z]:\//.test(decoded)) return decoded.slice(1);
    return decoded;
  } catch {
    if (/^\/[A-Za-z]:\//.test(rawPath)) return rawPath.slice(1);
    return rawPath;
  }
}

function relativePath(rootDir: string, absolutePath: string): string {
  const root = normalizePath(rootDir);
  const path = normalizePath(absolutePath);
  if (path === root) return "";
  if (root === "/" && path.startsWith("/")) return path.slice(1);
  if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  return path;
}

async function copyToClipboard(text: string): Promise<boolean> {
  const value = text ?? "";
  if (!value) return false;

  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // fall through
  }

  try {
    const el = document.createElement("textarea");
    el.value = value;
    el.setAttribute("readonly", "true");
    el.style.position = "fixed";
    el.style.left = "-9999px";
    el.style.top = "0";
    document.body.appendChild(el);
    el.focus();
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function formatBytes(value: number): string {
  const bytes = Math.max(0, value);
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let scaled = bytes / 1024;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(digits)} ${units[unit]}`;
}

function formatEta(value: number): string {
  const seconds = Math.max(0, Math.round(value));
  if (seconds < 1) return "<1s left";
  if (seconds < 60) return `${seconds}s left`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s left` : `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m left` : `${hours}h left`;
}

function createTransferId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `ssh-download-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// Low-frequency safety-net fallback poll for SSH (the dedicated backend
// ssh-fs-watcher thread pushes near-real-time `fs-changed` events).
const POLL_INTERVAL_MS = 15_000;
const POLL_MAX_PER_TICK = 5;
const MAX_GLOBAL_SSH_POLLS_IN_FLIGHT = 5;
const MUTATION_COOLDOWN_MS = 1_200;
// A poll tick (or hidden period) this many intervals late means the machine
// slept or the app idled long enough for the shared SSH connection to die.
const STALE_CONNECTION_GAP_FACTOR = 2;
const FILE_EXPLORER_ROW_HEIGHT = 28;

// A timed-out frontend Promise cannot cancel a Tauri command. Keep the permit
// until the native operation actually settles so a stalled connection cannot
// accumulate an unbounded number of abandoned SFTP commands.
let globalSshPollsInFlight = 0;

type FileRowProps = {
  entry: FsEntry;
  depth: number;
  rowHeight: number;
  isActive: boolean;
  isContextTarget: boolean;
  isExpanded: boolean;
  isDropTarget: boolean;
  isPreparing: boolean;
  onToggleDir: (path: string) => void;
  onSelectFile: (path: string, mode?: ExplorerFileMode) => void;
  onContextMenu: (x: number, y: number, entry: FsEntry) => void;
  onMouseDown: (e: React.MouseEvent, entry: FsEntry) => void;
  onMouseMove: (e: React.MouseEvent) => void;
  onMouseUp: () => void;
};

const FileRow = React.memo(function FileRow({
  entry,
  depth,
  rowHeight,
  isActive,
  isContextTarget,
  isExpanded,
  isDropTarget,
  isPreparing,
  onToggleDir,
  onSelectFile,
  onContextMenu,
  onMouseDown,
  onMouseMove,
  onMouseUp,
}: FileRowProps) {
  const indent = 12 + depth * 14;
  const fileTypeBadge = entry.isDir ? null : getFileTypeBadge(entry.name);
  let cn = "fileExplorerRow";
  if (isActive) cn += " fileExplorerRowActive";
  if (isContextTarget) cn += " fileExplorerRowContext";
  if (isDropTarget) cn += " fileExplorerRowDropTarget";
  if (isPreparing) cn += " fileExplorerRowPreparing";

  return (
    <button
      key={entry.path}
      type="button"
      className={cn}
      style={{ paddingLeft: indent, height: rowHeight }}
      data-fs-entry-path={entry.path}
      data-fs-entry-is-dir={entry.isDir ? "true" : "false"}
      onMouseDown={(e) => onMouseDown(e, entry)}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onClick={() => {
        if (entry.isDir) {
          onToggleDir(entry.path);
          return;
        }
        onSelectFile(entry.path);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY, entry);
      }}
      role="treeitem"
      aria-expanded={entry.isDir ? isExpanded : undefined}
      title={shortenPathSmart(entry.path, 200)}
    >
      {entry.isDir ? (
        <span className="fileExplorerDisclosure" aria-hidden="true">
          {isExpanded ? "▾" : "▸"}
        </span>
      ) : (
        <span className="fileExplorerDisclosure" aria-hidden="true">
          {" "}
        </span>
      )}
      <span className="fileExplorerIcon" aria-hidden="true">
        {entry.isDir ? (
          <Icon name="folder" size={14} />
        ) : fileTypeBadge ? (
          <span className={`fileExplorerTypeBadge fileExplorerTypeBadge-${fileTypeBadge.kind}`}>
            {fileTypeBadge.label}
          </span>
        ) : (
          <Icon name="file" size={14} />
        )}
      </span>
      <span className="fileExplorerName">{entry.name}</span>
    </button>
  );
});

export function FileExplorerPanel({
  isOpen,
  provider,
  sshTarget,
  sshConnectionState,
  projectFolder,
  temporary,
  terminalPath,
  sshRootError,
  onRetrySshRoot,
  onNavigateFolder,
  rootDir,
  persistedState,
  activeFilePath,
  onSelectFile,
  onOpenTerminalAtPath,
  onPinToCanvas,
  canvasTool,
  onPersistState,
  onClose,
  onPathRenamed,
  onPathDeleted,
  hasUnsavedChanges,
  onPrefetchEditor,
}: {
  isOpen: boolean;
  provider: "local" | "ssh";
  sshTarget?: string | null;
  sshConnectionState?: "connected" | "reconnecting" | "disconnected";
  temporary?: boolean;
  projectFolder?: { path: string; label: string } | null;
  terminalPath?: string | null;
  sshRootError?: string | null;
  onRetrySshRoot?: () => void;
  onNavigateFolder?: (tree: FileExplorerPersistedState) => void;
  rootDir: string;
  persistedState?: FileExplorerPersistedState | null;
  activeFilePath: string | null;
  onSelectFile: (path: string, mode?: ExplorerFileMode) => void;
  onPinToCanvas?: (folder: string, selectedPath?: string) => void;
  canvasTool?: { terminal?: string; insert: (path: string, action: "insert" | "cd" | "editor") => void };
  onOpenTerminalAtPath?: (path: string, provider: "local" | "ssh", sshTarget: string | null) => void;
  onPersistState?: (state: FileExplorerPersistedState) => void;
  onClose: () => void;
  onPathRenamed?: (fromPath: string, toPath: string) => void;
  onPathDeleted?: (path: string) => void;
  hasUnsavedChanges?: (path: string) => boolean;
  onPrefetchEditor?: () => void;
}) {
  const root = React.useMemo(
    () => (provider === "ssh" ? normalizeSshRootPath(rootDir) : normalizePath(rootDir)),
    [provider, rootDir],
  );
  const sshTargetValue = React.useMemo(() => (sshTarget ?? "").trim() || null, [sshTarget]);
  const savedTree = React.useMemo(() => restoredTree(root, persistedState), [root, persistedState]);
  // The restored listing and all foreground actions are available immediately.
  // Stepping through projects should not launch an SSH identity process, a
  // watcher and several polls for each intermediate project.
  const [resumingSsh, setResumingSsh] = React.useState(
    () => provider === "ssh" && !!savedTree?.directories[root] && !savedTree.directories[root].error,
  );
  React.useEffect(() => {
    if (!resumingSsh) return;
    const timer = window.setTimeout(() => setResumingSsh(false), RESTORED_TREE_RESUME_MS);
    return () => window.clearTimeout(timer);
  }, [resumingSsh]);

  const [sshEffectiveUser, setSshEffectiveUser] = React.useState<string | null>(null);
  const [sshEffectiveUserLoading, setSshEffectiveUserLoading] = React.useState(resumingSsh);
  React.useEffect(() => {
    if (resumingSsh) return;
    let cancelled = false;
    if (!isOpen || provider !== "ssh" || !sshTargetValue || (sshConnectionState && sshConnectionState !== "connected")) {
      setSshEffectiveUser(null);
      setSshEffectiveUserLoading(false);
      return;
    }
    setSshEffectiveUserLoading(true);
    void invoke<string>("ssh_effective_user", { target: sshTargetValue })
      .then((value) => {
        if (cancelled) return;
        const trimmed = value.trim();
        setSshEffectiveUser(trimmed || null);
      })
      .catch(() => {
        if (cancelled) return;
        setSshEffectiveUser(null);
      })
      .finally(() => {
        if (cancelled) return;
        setSshEffectiveUserLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, resumingSsh, provider, sshTargetValue, sshConnectionState]);
  const rootPathLabel = React.useMemo(() => {
    if (provider !== "ssh") return shortenPathSmart(rootDir, 46);
    const label = basename(root);
    if (label) return label;
    return shortenPathSmart(rootDir, 46);
  }, [provider, root, rootDir]);
  const rootPathTitle = React.useMemo(() => {
    if (provider !== "ssh") return shortenPathSmart(rootDir, 120);
    if (sshTargetValue) return `${sshTargetValue}:${root}`;
    return shortenPathSmart(rootDir, 120);
  }, [provider, root, rootDir, sshTargetValue]);
  const [expandedDirs, setExpandedDirs] = React.useState(() => savedTree?.expanded ?? new Set([root]));
  const [dirStateByPath, setDirStateByPath] = React.useState<Record<string, DirectoryState>>(
    () => savedTree?.directories ?? {},
  );
  const folderBarRef = React.useRef<FolderBarHandle>(null);
  const canNavigate = Boolean(onNavigateFolder && (provider === "local" || sshTargetValue));
  const placesKey = provider === "local" ? localPlacesKey
    : sshPlacesKey(sshTargetValue, sshEffectiveUserLoading ? null : sshEffectiveUser);
  const places = useFolderPlaces(
    canNavigate && !temporary ? placesKey : null,
    root && dirStateByPath[root] && !dirStateByPath[root].loading && !dirStateByPath[root].error ? root : null,
  );
  const panelRef = React.useRef<HTMLElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = React.useState(() => savedTree?.scroll ?? 0);
  const [listHeight, setListHeight] = React.useState(0);
  const listScrollSyncRafRef = React.useRef<number | null>(null);
  const lastRevealPathRef = React.useRef<string | null>(null);
  const pendingRevealPathRef = React.useRef<string | null>(null);
  const pendingScrollAnchorRef = React.useRef<ScrollAnchor | null>(null);
  const visibleItemsRef = React.useRef<DirectoryRows | null>(null);
  const persistedTreeSnapshotRef = React.useRef<FileExplorerPersistedTreeSnapshot | null>(null);

  const [contextMenu, setContextMenu] = React.useState<{ x: number; y: number; entry: FsEntry } | null>(null);
  const contextMenuRef = React.useRef<HTMLDivElement | null>(null);
  const contextMenuPos = useClampedMenuPosition(contextMenuRef, contextMenu);
  const contextMenuOpenPath = contextMenu?.entry.path ?? null;

  const [renameTarget, setRenameTarget] = React.useState<FsEntry | null>(null);
  const [renameValue, setRenameValue] = React.useState("");
  const [renameBusy, setRenameBusy] = React.useState(false);
  const [renameError, setRenameError] = React.useState<string | null>(null);
  const renameInputRef = React.useRef<HTMLInputElement | null>(null);
  const renameCompositionRef = React.useRef(false);
  const renameSubmitSuppressionRef = React.useRef(0);

  const [newFileDir, setNewFileDir] = React.useState<string | null>(null);
  const [newFileName, setNewFileName] = React.useState("");
  const [newFileBusy, setNewFileBusy] = React.useState(false);
  const [newFileError, setNewFileError] = React.useState<string | null>(null);
  const newFileInputRef = React.useRef<HTMLInputElement | null>(null);
  const newFileCompositionRef = React.useRef(false);
  const newFileSubmitSuppressionRef = React.useRef(0);

  const [newFolderDir, setNewFolderDir] = React.useState<string | null>(null);
  const [newFolderName, setNewFolderName] = React.useState("");
  const [newFolderBusy, setNewFolderBusy] = React.useState(false);
  const [newFolderError, setNewFolderError] = React.useState<string | null>(null);
  const newFolderInputRef = React.useRef<HTMLInputElement | null>(null);
  const newFolderCompositionRef = React.useRef(false);
  const newFolderSubmitSuppressionRef = React.useRef(0);

  const [deleteTarget, setDeleteTarget] = React.useState<FsEntry | null>(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  const [downloadBusy, setDownloadBusy] = React.useState(false);
  const [downloadPicker, setDownloadPicker] = React.useState<DownloadPickerState | null>(null);
  const [transferStatus, setTransferStatus] = React.useState<TransferStatus | null>(null);
  const downloadSingleFlightRef = React.useRef(false);
  const activeDownloadIdRef = React.useRef<string | null>(null);
  const downloadCancelRequestedRef = React.useRef(false);
  const downloadPickerRequestRef = React.useRef(0);
  const sshUploadInFlightRef = React.useRef(false);
  const sshDragDownloadInFlightRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const transferDismissTimerRef = React.useRef<number | null>(null);
  const [dragDropActive, setDragDropActive] = React.useState(false);
  const [dropTarget, setDropTarget] = React.useState<string | null>(null);
  const [dragPreparing, setDragPreparing] = React.useState<string | null>(null);

  // Track mouse state for native drag initiation
  const mouseDownRef = React.useRef<{
    attemptId: number;
    entry: FsEntry;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  const dragAttemptSeqRef = React.useRef(0);
  const dropRafRef = React.useRef<number | null>(null);
  const lastDropPosRef = React.useRef<{ x: number; y: number } | null>(null);

  const expandedDirsRef = React.useRef(expandedDirs);
  React.useLayoutEffect(() => {
    expandedDirsRef.current = expandedDirs;
  }, [expandedDirs]);

  const dirStateByPathRef = React.useRef(dirStateByPath);
  React.useLayoutEffect(() => {
    dirStateByPathRef.current = dirStateByPath;
  }, [dirStateByPath]);

  const scrollTopRef = React.useRef(scrollTop);
  React.useLayoutEffect(() => {
    scrollTopRef.current = scrollTop;
  }, [scrollTop]);

  const rootRef = React.useRef(root);
  const treeRevision = React.useRef(0);
  const [requests] = React.useState(() => new DirectoryRequests());
  const pollDirectoryRef = React.useRef<(path: string) => Promise<void>>(async () => {});
  React.useLayoutEffect(() => {
    // Plain folder navigation leaves the active editor tab alone. In particular
    // do not expand its old ancestors or issue another listing on the new root.
    if (!canNavigate) lastRevealPathRef.current = null;
    pendingRevealPathRef.current = null;
    pendingScrollAnchorRef.current = null;
  }, [root, canNavigate, provider, sshTargetValue]);

  const onPersistStateRef = React.useRef(onPersistState);
  React.useEffect(() => {
    onPersistStateRef.current = onPersistState;
  }, [onPersistState]);

  // --- Auto-refresh polling infrastructure (SSH only) ---
  const [refreshing, setRefreshing] = React.useState(false);
  const pollIntervalRef = React.useRef<number | null>(null);
  const lastPollTimeRef = React.useRef<Map<string, number>>(new Map());
  const mutationCooldownRef = React.useRef<Map<string, number>>(new Map());
  React.useLayoutEffect(() => {
    rootRef.current = root;
    lastPollTimeRef.current.clear();
    mutationCooldownRef.current.clear();
    return () => {
      treeRevision.current += 1;
      requests.clear();
    };
  }, [requests, root, provider, sshTargetValue]);

  const repoll = React.useCallback((path: string, revision: number) => {
    // Let React commit the latest base array before issuing a delta read.
    window.requestAnimationFrame(() => {
      if (mountedRef.current && treeRevision.current === revision && !requests.busy(path) &&
          (expandedDirsRef.current.has(path) || path === rootRef.current)) {
        void pollDirectoryRef.current(path);
      }
    });
  }, [requests]);

  const showTransferSuccess = React.useCallback(
    (type: "download" | "upload", fileName: string, total?: number) => {
      if (transferDismissTimerRef.current !== null) window.clearTimeout(transferDismissTimerRef.current);
      setTransferStatus({ type, fileName, phase: "success", total });
      transferDismissTimerRef.current = window.setTimeout(() => {
        transferDismissTimerRef.current = null;
        setTransferStatus((prev) => (prev?.phase === "success" ? null : prev));
      }, 3000);
    },
    [],
  );

  const showTransferError = React.useCallback(
    (type: "download" | "upload", fileName: string, error: string) => {
      if (transferDismissTimerRef.current !== null) window.clearTimeout(transferDismissTimerRef.current);
      setTransferStatus({ type, fileName, phase: "error", error });
    },
    [],
  );

  // This panel owns the only progress/cancel UI for its transfer. Do not leave
  // an unreachable native job behind when the workspace or renderer unmounts.
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      downloadPickerRequestRef.current += 1;
      const activeTransferId = activeDownloadIdRef.current;
      if (activeTransferId) {
        void invoke<boolean>("ssh_cancel_download", { transferId: activeTransferId }).catch(() => {});
      }
      if (transferDismissTimerRef.current !== null) window.clearTimeout(transferDismissTimerRef.current);
    };
  }, []);

  const buildPersistedTreeSnapshot = React.useCallback((): FileExplorerPersistedTreeSnapshot => {
    const currentRoot = rootRef.current;
    const expanded = Array.from(expandedDirsRef.current.values());
    const states = dirStateByPathRef.current;
    const persistedStates: Record<string, FileExplorerPersistedDirState> = {};
    for (const [path, state] of Object.entries(states)) {
      if (!state) continue;
      if (state.loading) continue;
      persistedStates[path] = {
        entries: state.entries as unknown as FileExplorerPersistedEntry[],
        error: state.error ?? null,
      };
    }
    const snapshot = {
      root: currentRoot,
      expandedDirs: expanded,
      dirStateByPath: persistedStates,
    };
    persistedTreeSnapshotRef.current = snapshot;
    return snapshot;
  }, []);

  const lastPersistedRef = React.useRef(persistedState);
  const persistStateNow = React.useCallback(() => {
    const persist = onPersistStateRef.current;
    if (!persist) return;
    try {
      const snapshot = persistedTreeSnapshotRef.current ?? buildPersistedTreeSnapshot();
      const next = { ...snapshot, scrollTop: scrollTopRef.current };
      if (sameTreeSnapshot(lastPersistedRef.current, next)) return;
      lastPersistedRef.current = next;
      persist(next);
    } catch {
      // Best-effort.
    }
  }, [buildPersistedTreeSnapshot]);

  const persistTimerRef = React.useRef<number | null>(null);
  const schedulePersist = React.useCallback((delay = 250) => {
    if (!onPersistStateRef.current) return;
    if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      persistStateNow();
    }, delay);
  }, [persistStateNow]);

  React.useEffect(() => {
    if (!isOpen) return;
    buildPersistedTreeSnapshot();
    schedulePersist(250);
  }, [buildPersistedTreeSnapshot, dirStateByPath, expandedDirs, isOpen, root, schedulePersist]);

  // Note: scrollTop is captured via scrollTopRef and persisted on unmount/close
  // and on tree changes, avoiding App re-renders + localStorage writes on every scroll.

  React.useLayoutEffect(() => {
    return () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
      persistStateNow();
    };
  }, [persistStateNow]);

  const watcherIdRef = React.useRef<string | null>(null);
  const dropDirectories = React.useCallback((roots: string[]) => {
    if (!roots.length) return;
    const removed = directorySubtrees(roots);
    requests.invalidateMatching(removed);
    const watcherId = watcherIdRef.current;
    if (watcherId) {
      for (const path of expandedDirsRef.current) {
        if (removed(path)) void invoke("unwatch_directory", { watcherId, path }).catch(() => {});
      }
    }
    setExpandedDirs(prev => {
      const remaining = new Set([...prev].filter(path => !removed(path)));
      return remaining.size === prev.size ? prev : remaining;
    });
    setDirStateByPath(prev => {
      const paths = Object.keys(prev).filter(removed);
      if (!paths.length) return prev;
      const next = { ...prev };
      for (const path of paths) delete next[path];
      return next;
    });
  }, [requests]);

  const loadDirectory = React.useCallback(
    async (path: string) => {
      const dirPath = normalizePath(path);
      if (!root || !dirPath || rootRef.current !== root) return;
      const requestTree = treeRevision.current;
      const request = requests.load(dirPath);
      if (provider === "ssh") lastPollTimeRef.current.set(dirPath, Date.now());
      setDirStateByPath((prev) => ({
        ...prev,
        [dirPath]: {
          entries: prev[dirPath]?.entries ?? [],
          loading: true,
          error: null,
        },
      }));
      try {
        if (provider === "ssh" && !sshTargetValue) {
          throw new Error("Missing SSH target.");
        }
        const base = dirStateByPathRef.current[dirPath]?.entries;
        const listing = await readDirectory(root, dirPath, provider === "ssh" ? sshTargetValue : null, base, false);
        if (!requests.current(request)) return;
        const { entries } = listing;
        if (base && entries !== base) dropDirectories(removedDirectories(base, listing));
        setDirStateByPath((prev) => ({
          ...prev,
          [dirPath]: { entries, loading: false, error: null },
        }));
      } catch (err) {
        if (!requests.current(request)) return;
        const message = err instanceof Error ? err.message : String(err);
        setDirStateByPath((prev) => ({
          ...prev,
          [dirPath]: { entries: prev[dirPath]?.entries ?? [], loading: false, error: message },
        }));
      } finally {
        if (requests.finish(request)) repoll(dirPath, requestTree);
      }
    },
    [provider, root, sshTargetValue, requests, repoll, dropDirectories],
  );

  /**
   * Silent background poll for a single directory.
   * - Does NOT set loading state (invisible to user)
   * - Compares with cached entries — skips update if unchanged
   * - Keeps cached data for transient errors, but surfaces unsupported names
   * - Cleans up expandedDirs/dirStateByPath for removed child directories
   */
  const pollDirectory = React.useCallback(
    async (dirPath: string): Promise<void> => {
      const path = normalizePath(dirPath);
      const isSshPoll = provider === "ssh";
      if (!root || rootRef.current !== root) return;
      const requestTree = treeRevision.current;
      if (isSshPoll && (!sshTargetValue || downloadBusy || downloadSingleFlightRef.current)) return;
      if (isSshPoll && !requests.busy(path) && globalSshPollsInFlight >= MAX_GLOBAL_SSH_POLLS_IN_FLIGHT) return;
      const request = requests.poll(path);
      if (!request) return;
      if (isSshPoll) globalSshPollsInFlight += 1;
      try {
        // Do not race the native invoke against a frontend timer. Losing that
        // race does not cancel the native SSH child and used to release the
        // per-path guard, allowing another poll to pile on every five seconds.
        // Background priority: polls never queue for, or take, the SSH slots
        // reserved for opening folders and files.
        const base = dirStateByPathRef.current[path]?.entries;
        const listing = await readDirectory(root, path, isSshPoll ? sshTargetValue : null, base, true);
        const { entries } = listing;

        if (!mountedRef.current || !requests.current(request)) return;
        // Guard: discard result if dir was collapsed/renamed/removed while polling
        if (!expandedDirsRef.current.has(path) && path !== rootRef.current) return;

        const oldState = dirStateByPathRef.current[path];
        // A foreground request or rename may have completed while we waited.
        if (oldState?.loading || oldState?.entries !== base) {
          request.again = true;
          return;
        }
        if (oldState && !oldState.error && oldState.entries === entries) return;

        if (base && entries !== base) dropDirectories(removedDirectories(base, listing));

        // Apply the updated entries
        setDirStateByPath((prev) => ({
          ...prev,
          [path]: { entries, loading: false, error: null },
        }));
      } catch (error) {
        if (!requests.current(request)) return;
        const message = error instanceof Error ? error.message : String(error);
        if (isUnsupportedFilenameEncodingError(message)) {
          setDirStateByPath((prev) => ({
            ...prev,
            [path]: {
              entries: prev[path]?.entries ?? [],
              loading: false,
              error: message,
            },
          }));
        }
        // Transient background failures keep cached data and retry later.
      } finally {
        if (isSshPoll) globalSshPollsInFlight = Math.max(0, globalSshPollsInFlight - 1);
        if (requests.finish(request)) repoll(path, requestTree);
      }
    },
    [downloadBusy, provider, root, sshTargetValue, requests, repoll, dropDirectories],
  );

  React.useLayoutEffect(() => { pollDirectoryRef.current = pollDirectory; }, [pollDirectory]);

  React.useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const syncDimensions = () => {
      listScrollSyncRafRef.current = null;
      const nextListHeight = el.clientHeight;
      const nextScrollTop = el.scrollTop;
      setListHeight((prev) => (prev === nextListHeight ? prev : nextListHeight));
      setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop));
    };
    const scheduleSyncDimensions = () => {
      if (listScrollSyncRafRef.current !== null) return;
      listScrollSyncRafRef.current = window.requestAnimationFrame(syncDimensions);
    };
    syncDimensions();
    el.addEventListener("scroll", scheduleSyncDimensions, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleSyncDimensions);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", scheduleSyncDimensions);
      ro?.disconnect();
      if (listScrollSyncRafRef.current !== null) {
        window.cancelAnimationFrame(listScrollSyncRafRef.current);
        listScrollSyncRafRef.current = null;
      }
    };
  }, []);

  // Re-sync scroll position when window regains visibility — the browser may
  // have internally reset el.scrollTop while the tab was hidden/minimized
  // without firing a scroll event, desynchronising the virtual-scroll state.
  React.useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const handler = () => {
      if (!document.hidden) {
        setScrollTop(el.scrollTop);
        setListHeight(el.clientHeight);
      }
    };
    document.addEventListener("visibilitychange", handler);
    window.addEventListener("focus", handler);
    return () => {
      document.removeEventListener("visibilitychange", handler);
      window.removeEventListener("focus", handler);
    };
  }, []);

  const restoredRef = React.useRef(false);
  React.useLayoutEffect(() => {
    restoredRef.current = false;
  }, [provider, root, sshTargetValue]);

  React.useLayoutEffect(() => {
    if (!isOpen) return;
    if (!root) return;
    if (restoredRef.current) return;
    setContextMenu(null);
    setRenameTarget(null);
    setDeleteTarget(null);
    setDragDropActive(false);
    setDropTarget(null);
    setDragPreparing(null);
    lastPersistedRef.current = persistedState;
    if (savedTree) {
      const { expanded, directories, scroll } = savedTree;
      setExpandedDirs(expanded);
      setDirStateByPath(directories);
      setScrollTop(scroll);
      if (listRef.current) listRef.current.scrollTop = scroll;
      for (const dir of expanded) {
        const state = directories[dir];
        if (!state || state.error) void loadDirectory(dir);
      }
      restoredRef.current = true;
      return;
    }

    setExpandedDirs(new Set([root]));
    setDirStateByPath({});
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
    void loadDirectory(root);
    restoredRef.current = true;
  }, [isOpen, loadDirectory, persistedState, root, savedTree, provider, sshTargetValue]);

  // --- Auto-refresh: polling orchestrator ---
  const pollExpandedDirs = React.useCallback(async () => {
    if (
      provider !== "ssh" ||
      !sshTargetValue ||
      downloadBusy ||
      downloadSingleFlightRef.current
    ) return;

    const expanded = Array.from(expandedDirsRef.current);
    if (expanded.length === 0) return;

    const now = Date.now();

    // Prune stale entries from lastPollTime
    for (const key of lastPollTimeRef.current.keys()) {
      if (!expandedDirsRef.current.has(key)) lastPollTimeRef.current.delete(key);
    }

    // Filter candidates: not in-flight, not in mutation cooldown
    const candidates = expanded.filter((dir) => {
      if (requests.busy(dir)) return false;
      // Starting the fallback timer also runs a poll. Skip fresh foreground
      // listings without suppressing watcher events or a manual refresh.
      const last = lastPollTimeRef.current.get(dir);
      if (last !== undefined && now >= last && now - last < 1000) return false;
      const mutatedAt = mutationCooldownRef.current.get(dir);
      if (mutatedAt && now - mutatedAt < MUTATION_COOLDOWN_MS) return false;
      return true;
    });

    // Sort by staleness (least recently polled first)
    candidates.sort((a, b) => {
      const aTime = lastPollTimeRef.current.get(a) ?? 0;
      const bTime = lastPollTimeRef.current.get(b) ?? 0;
      return aTime - bTime;
    });

    const availableSlots = Math.max(0, MAX_GLOBAL_SSH_POLLS_IN_FLIGHT - globalSshPollsInFlight);
    const batch = candidates.slice(0, Math.min(POLL_MAX_PER_TICK, availableSlots));
    for (const dir of batch) {
      lastPollTimeRef.current.set(dir, now);
    }

    await Promise.allSettled(batch.map((dir) => pollDirectory(dir)));
  }, [downloadBusy, provider, sshTargetValue, pollDirectory, requests]);

  // After sleep, a network change, or an SSH reconnect the shared SSH master
  // may be sitting on a dead TCP connection. Ask the backend to verify (and if
  // needed recycle) it, then retry folders that are showing an error and
  // refresh the rest, instead of waiting for keepalives to time out.
  const revalidateAndRefresh = React.useCallback(async () => {
    if (provider !== "ssh" || !sshTargetValue || !rootRef.current) return;
    try {
      await invoke("ssh_revalidate_connection", { target: sshTargetValue });
    } catch {
      // Best effort: the listings below report their own errors.
    }
    if (!mountedRef.current) return;
    const currentRoot = rootRef.current;
    for (const [path, state] of Object.entries(dirStateByPathRef.current)) {
      if (!state?.error || state.loading) continue;
      if (isUnsupportedFilenameEncodingError(state.error)) continue;
      if (path === currentRoot || expandedDirsRef.current.has(path)) void loadDirectory(path);
    }
    void pollExpandedDirs();
  }, [loadDirectory, pollExpandedDirs, provider, sshTargetValue]);

  const revalidateAndRefreshRef = React.useRef(revalidateAndRefresh);
  React.useEffect(() => {
    revalidateAndRefreshRef.current = revalidateAndRefresh;
  }, [revalidateAndRefresh]);

  // SSH session came back (reconnecting/disconnected -> connected).
  const previousConnectionStateRef = React.useRef(sshConnectionState);
  React.useEffect(() => {
    const previous = previousConnectionStateRef.current;
    previousConnectionStateRef.current = sshConnectionState;
    if (!isOpen || provider !== "ssh") return;
    if (sshConnectionState === "connected" && previous && previous !== "connected") {
      void revalidateAndRefreshRef.current();
    }
  }, [isOpen, provider, sshConnectionState]);

  // Network came back.
  React.useEffect(() => {
    if (!isOpen || provider !== "ssh") return;
    const handleOnline = () => void revalidateAndRefreshRef.current();
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [isOpen, provider]);

  // Own the polling interval in one effect. Sharing the ref between separate
  // timer and visibility effects allowed visibility restore to create a timer
  // that neither effect later owned, so it survived downloads and unmounts.
  React.useEffect(() => {
    if (resumingSsh || !isOpen || provider !== "ssh" || !root || downloadBusy) return;
    if (sshConnectionState === "reconnecting" || sshConnectionState === "disconnected") return;

    // A tick arriving much later than scheduled, or a return from a long
    // hidden period, means the machine slept or the app was idle: the shared
    // connection is suspect, so revalidate before polling.
    let lastTickAt = Date.now();
    let hiddenAt: number | null = document.hidden ? Date.now() : null;
    const tick = () => {
      const now = Date.now();
      const gap = now - lastTickAt;
      lastTickAt = now;
      if (gap > POLL_INTERVAL_MS * STALE_CONNECTION_GAP_FACTOR) {
        void revalidateAndRefreshRef.current();
      } else {
        void pollExpandedDirs();
      }
    };
    const stopPolling = () => {
      if (pollIntervalRef.current === null) return;
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    };
    const startPolling = () => {
      if (document.hidden || pollIntervalRef.current !== null) return;
      lastTickAt = Date.now();
      void pollExpandedDirs();
      pollIntervalRef.current = window.setInterval(tick, POLL_INTERVAL_MS);
    };
    const handleVisibilityChange = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        stopPolling();
        return;
      }
      const hiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      if (hiddenFor > POLL_INTERVAL_MS * STALE_CONNECTION_GAP_FACTOR) {
        void revalidateAndRefreshRef.current();
      }
      startPolling();
    };

    startPolling();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      stopPolling();
    };
  }, [downloadBusy, isOpen, provider, resumingSsh, root, sshConnectionState, pollExpandedDirs]);

  // --- Local filesystem watcher (OS-native, via notify crate) ---
  React.useEffect(() => {
    if (!isOpen || provider !== "local" || !root) return;

    const watcherId = `fw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const warm = !!dirStateByPathRef.current[root]?.entries ||
      lastPersistedRef.current?.root === root && !!lastPersistedRef.current.dirStateByPath[root];
    let unlisten: (() => void) | null = null;
    let stopped = false;
    let started = false;
    const stop = () => invoke("stop_fs_watcher", { watcherId }).catch(() => {});

    const setup = async () => {
      try {
        const detach = await listen<{ path: string; watcherId: string }>("fs-changed", (event) => {
          if (stopped || rootRef.current !== root || event.payload.watcherId !== watcherId) return;
          if (event.payload.path !== root && !expandedDirsRef.current.has(event.payload.path)) return;

          // Skip if directory is in brief post-UI-mutation cooldown
          const cooldownAt = mutationCooldownRef.current.get(event.payload.path);
          if (cooldownAt && Date.now() - cooldownAt < MUTATION_COOLDOWN_MS) return;

          void pollDirectoryRef.current(event.payload.path);
        });

        if (stopped) { detach(); return; }
        unlisten = detach;
        await invoke("start_fs_watcher", { watcherId, root });
        if (stopped) { void stop(); return; }
        started = true;
        watcherIdRef.current = watcherId;

        // A parked project's tree may have changed without a watcher. Check
        // the cached directories after subscribing, with bounded concurrency.
        const dirs = [...expandedDirsRef.current];
        let index = 0;
        const resume = async () => {
          while (!stopped && index < dirs.length) {
            const path = dirs[index++];
            if (!expandedDirsRef.current.has(path)) continue;
            if (path !== root) await invoke("watch_directory", { watcherId, path }).catch(() => {});
            if (warm && !stopped && expandedDirsRef.current.has(path) && !dirStateByPathRef.current[path]?.loading) {
              await pollDirectoryRef.current(path);
            }
          }
        };
        await Promise.all([resume(), resume()]);
      } catch (e) {
        unlisten?.();
        unlisten = null;
        if (!stopped) console.warn("[fs_watcher] Failed to start watcher", e);
      }
    };

    // Do not create and immediately tear down a native watcher for every
    // intermediate project visited while stepping quickly through tabs.
    const timer = warm ? window.setTimeout(setup, RESTORED_TREE_RESUME_MS) : undefined;
    if (!warm) void setup();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      watcherIdRef.current = null;
      unlisten?.();
      if (started) void stop();
    };
  }, [isOpen, provider, root]);

  // --- Dedicated background-thread SSH filesystem watcher ---
  const sshWatcherIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (resumingSsh || !isOpen || provider !== "ssh" || !sshTargetValue || !root || downloadBusy) return;
    if (sshConnectionState === "reconnecting" || sshConnectionState === "disconnected") return;

    let stopped = false;
    let activeWatcherId: string | null = null;
    let unlisten: (() => void) | null = null;

    const stopWatcher = () => {
      const idToStop = activeWatcherId;
      activeWatcherId = null;
      if (sshWatcherIdRef.current === idToStop) {
        sshWatcherIdRef.current = null;
      }
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
      if (idToStop) {
        invoke("stop_ssh_fs_watcher", { watcherId: idToStop }).catch(() => {});
      }
    };

    const startWatcher = async () => {
      if (stopped || document.hidden || activeWatcherId) return;
      const watcherId = `ssh-fw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      activeWatcherId = watcherId;
      sshWatcherIdRef.current = watcherId;

      try {
        const stopListening = await listen<{ path: string; watcherId: string }>("fs-changed", (event) => {
          if (event.payload.watcherId !== watcherId) return;
          const cooldownAt = mutationCooldownRef.current.get(event.payload.path);
          if (cooldownAt && Date.now() - cooldownAt < MUTATION_COOLDOWN_MS) return;
          void pollDirectoryRef.current(event.payload.path);
        });
        if (stopped || activeWatcherId !== watcherId) {
          stopListening();
          return;
        }
        unlisten = stopListening;

        const initialPaths = Array.from(expandedDirsRef.current);
        const startPaths = initialPaths.length > 0 ? initialPaths : [root];
        await invoke("start_ssh_fs_watcher", {
          watcherId,
          target: sshTargetValue,
          root,
          paths: startPaths,
        });
        if (stopped || activeWatcherId !== watcherId) {
          invoke("stop_ssh_fs_watcher", { watcherId }).catch(() => {});
          return;
        }
        const currentPaths = Array.from(expandedDirsRef.current);
        const latestPaths = currentPaths.length > 0 ? currentPaths : [root];
        if (
          latestPaths.length !== startPaths.length ||
          latestPaths.some((p, i) => p !== startPaths[i])
        ) {
          invoke("update_ssh_fs_watcher_paths", {
            watcherId,
            paths: latestPaths,
          }).catch(() => {});
        }
      } catch (e) {
        console.warn("[ssh_fs_watcher] Failed to start watcher:", e);
        if (activeWatcherId === watcherId) {
          stopWatcher();
        }
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stopWatcher();
      } else {
        void startWatcher();
      }
    };

    void startWatcher();
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      stopWatcher();
    };
  }, [downloadBusy, isOpen, provider, resumingSsh, root, sshConnectionState, sshTargetValue]);

  React.useEffect(() => {
    if (!isOpen || provider !== "ssh" || !root) return;
    const watcherId = sshWatcherIdRef.current;
    if (!watcherId) return;
    const paths = expandedDirs.has(root) ? Array.from(expandedDirs) : [root];
    invoke("update_ssh_fs_watcher_paths", {
      watcherId,
      paths: paths.length > 0 ? paths : [root],
    }).catch(() => {});
  }, [expandedDirs, isOpen, provider, root]);

  React.useEffect(() => {
    if (!contextMenu) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (contextMenuRef.current?.contains(target)) return;
      setContextMenu(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setContextMenu(null);
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [contextMenu]);

  React.useEffect(() => {
    renameCompositionRef.current = false;
    if (!renameTarget) return;
    window.setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 0);
  }, [renameTarget]);

  React.useEffect(() => {
    newFileCompositionRef.current = false;
    if (!newFileDir) return;
    window.setTimeout(() => {
      newFileInputRef.current?.focus();
    }, 0);
  }, [newFileDir]);

  React.useEffect(() => {
    newFolderCompositionRef.current = false;
    if (!newFolderDir) return;
    window.setTimeout(() => {
      newFolderInputRef.current?.focus();
    }, 0);
  }, [newFolderDir]);

  const closeRenameModal = React.useCallback(() => {
    if (renameBusy) return;
    renameCompositionRef.current = false;
    setRenameTarget(null);
    setRenameValue("");
    setRenameError(null);
  }, [renameBusy]);

  const closeNewFileModal = React.useCallback(() => {
    if (newFileBusy) return;
    newFileCompositionRef.current = false;
    setNewFileDir(null);
    setNewFileName("");
    setNewFileError(null);
  }, [newFileBusy]);

  const closeNewFolderModal = React.useCallback(() => {
    if (newFolderBusy) return;
    newFolderCompositionRef.current = false;
    setNewFolderDir(null);
    setNewFolderName("");
    setNewFolderError(null);
  }, [newFolderBusy]);

  const submitNewFolder = React.useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (newFolderCompositionRef.current || consumeImeSubmitSuppression(newFolderSubmitSuppressionRef)) return;
      if (!newFolderDir) return;

      const name = newFolderInputRef.current?.value ?? newFolderName;
      if (name.length === 0) {
        setNewFolderError("Folder name cannot be empty.");
        return;
      }
      if (name === "." || name === "..") {
        setNewFolderError("That name is not allowed.");
        return;
      }
      if (isInvalidPosixBasename(name)) {
        setNewFolderError("Name must not contain / or NUL.");
        return;
      }

      setNewFolderBusy(true);
      setNewFolderError(null);
      try {
        const folderPath = joinPath(newFolderDir, name);
        if (provider === "ssh") {
          if (!sshTargetValue) throw new Error("Missing SSH target.");
          await invoke("ssh_create_directory", { target: sshTargetValue, root, path: folderPath });
        } else {
          await invoke("create_directory", { root, path: folderPath });
        }
        mutationCooldownRef.current.set(newFolderDir, Date.now());
        void loadDirectory(newFolderDir);
        // Auto-expand the new folder
        const normalizedPath = normalizePath(folderPath);
        setExpandedDirs((prev) => {
          const next = new Set(prev);
          next.add(normalizedPath);
          return next;
        });
        if (provider === "local" && watcherIdRef.current) {
          invoke("watch_directory", { watcherId: watcherIdRef.current, path: normalizedPath }).catch(() => {});
        }
        closeNewFolderModal();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setNewFolderError(message);
      } finally {
        setNewFolderBusy(false);
      }
    },
    [closeNewFolderModal, loadDirectory, newFolderDir, newFolderName, provider, root, sshTargetValue],
  );

  const submitNewFile = React.useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (newFileCompositionRef.current || consumeImeSubmitSuppression(newFileSubmitSuppressionRef)) return;
      if (!newFileDir) return;

      const name = newFileInputRef.current?.value ?? newFileName;
      if (name.length === 0) {
        setNewFileError("File name cannot be empty.");
        return;
      }
      if (name === "." || name === "..") {
        setNewFileError("That name is not allowed.");
        return;
      }
      if (isInvalidPosixBasename(name)) {
        setNewFileError("Name must not contain / or NUL.");
        return;
      }

      setNewFileBusy(true);
      setNewFileError(null);
      try {
        const filePath = joinPath(newFileDir, name);
        if (provider === "ssh") {
          if (!sshTargetValue) throw new Error("Missing SSH target.");
          await invoke("ssh_create_file", { target: sshTargetValue, root, path: filePath });
        } else {
          await invoke("create_file", { root, path: filePath });
        }
        mutationCooldownRef.current.set(newFileDir, Date.now());
        void loadDirectory(newFileDir);
        closeNewFileModal();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setNewFileError(message);
      } finally {
        setNewFileBusy(false);
      }
    },
    [closeNewFileModal, loadDirectory, newFileDir, newFileName, provider, root, sshTargetValue],
  );

  const closeDeleteModal = React.useCallback(() => {
    if (deleteBusy) return;
    setDeleteTarget(null);
    setDeleteError(null);
  }, [deleteBusy]);

  const remapDirectoryPrefix = React.useCallback((fromPath: string, toPath: string) => {
    const from = normalizePath(fromPath);
    const to = normalizePath(toPath);
    if (!from || !to || from === to) return;

    const moved = directorySubtrees([from]);
    const replace = (path: string) => to + path.slice(from.length);
    const interrupted = requests.invalidateMatching(moved);
    const watcherId = watcherIdRef.current;
    const reload: string[] = [];
    for (const path of expandedDirsRef.current) {
      if (!moved(path)) continue;
      const state = dirStateByPathRef.current[path];
      if (!state || state.loading || state.error || interrupted.has(path)) reload.push(replace(path));
      if (watcherId) {
        void invoke("unwatch_directory", { watcherId, path })
          .then(() => invoke("watch_directory", { watcherId, path: replace(path) }))
          .catch(() => {});
      }
    }

    setExpandedDirs(prev => new Set([...prev].map(path => moved(path) ? replace(path) : path)));
    setDirStateByPath(prev => {
      const next: Record<string, DirectoryState> = {};
      for (const [key, state] of Object.entries(prev)) {
        const renamed = moved(key);
        if (!renamed && key !== dirname(from)) {
          next[key] = state;
          continue;
        }
        // Never carry an in-flight flag to a new path. A late reply for the
        // old path was invalidated above and can no longer clear that flag.
        if (renamed && state.loading) continue;
        const entries = state.entries.map(entry => {
          const path = normalizePath(entry.path);
          if (path === from) return { ...entry, path: to, name: basename(to) };
          return moved(path) ? { ...entry, path: replace(path) } : entry;
        });
        next[renamed ? replace(key) : key] = { ...state, entries };
      }
      return next;
    });
    for (const path of reload) void loadDirectory(path);
  }, [loadDirectory, requests]);

  const [filter, setFilter] = React.useState("");
  const visibleItems = React.useMemo(
    () => new DirectoryRows(isOpen, root, expandedDirs, dirStateByPath, filter),
    [dirStateByPath, expandedDirs, isOpen, root, filter],
  );

  React.useLayoutEffect(() => {
    visibleItemsRef.current = visibleItems;
  }, [visibleItems]);

  React.useLayoutEffect(() => {
    const anchor = pendingScrollAnchorRef.current;
    const el = listRef.current;
    if (!anchor || !el) return;

    const index = findVisibleEntryIndex(visibleItems, anchor.path);
    if (index < 0) {
      pendingScrollAnchorRef.current = null;
      return;
    }

    const nextTop = clampScrollTop(index * FILE_EXPLORER_ROW_HEIGHT - anchor.offsetTop, el);
    pendingScrollAnchorRef.current = null;
    if (Math.abs(el.scrollTop - nextTop) >= 0.5) {
      el.scrollTop = nextTop;
    }
    setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
  }, [visibleItems]);

  React.useEffect(() => {
    if (!isOpen || !activeFilePath || !root) {
      lastRevealPathRef.current = null;
      pendingRevealPathRef.current = null;
      return;
    }
    const active = normalizePath(activeFilePath);
    if (!active) {
      lastRevealPathRef.current = null;
      pendingRevealPathRef.current = null;
      return;
    }
    if (lastRevealPathRef.current === active) return;
    const ancestors = ancestorDirsWithinRoot(active, root);
    if (ancestors.length === 0) {
      lastRevealPathRef.current = null;
      pendingRevealPathRef.current = null;
      return;
    }

    lastRevealPathRef.current = active;
    pendingRevealPathRef.current = active;
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const dir of ancestors) {
        if (next.has(dir)) continue;
        next.add(dir);
        changed = true;
      }
      return changed ? next : prev;
    });
    if (provider === "local" && watcherIdRef.current) {
      for (const dir of ancestors) {
        if (dir === root) continue;
        invoke("watch_directory", { watcherId: watcherIdRef.current, path: dir }).catch(() => {});
      }
    }
    void (async () => {
      for (const dir of ancestors) {
        const state = dirStateByPathRef.current[dir];
        if (!state || state.error) await loadDirectory(dir);
      }
    })();
  }, [activeFilePath, isOpen, loadDirectory, provider, root]);

  React.useEffect(() => {
    const pendingReveal = pendingRevealPathRef.current;
    if (!pendingReveal || !activeFilePath || !listRef.current) return;
    const active = normalizePath(activeFilePath);
    if (active !== pendingReveal) {
      pendingRevealPathRef.current = null;
      return;
    }

    const index = findVisibleEntryIndex(visibleItems, active);
    if (index < 0) return;

    const el = listRef.current;
    const top = index * FILE_EXPLORER_ROW_HEIGHT;
    const bottom = top + FILE_EXPLORER_ROW_HEIGHT;
    const visibleTop = el.scrollTop;
    const visibleBottom = visibleTop + el.clientHeight;
    if (top >= visibleTop && bottom <= visibleBottom) {
      pendingRevealPathRef.current = null;
      return;
    }

    const nextTop = clampScrollTop(
      top - Math.max(0, Math.floor((el.clientHeight - FILE_EXPLORER_ROW_HEIGHT) / 2)),
      el,
    );
    pendingRevealPathRef.current = null;
    el.scrollTop = nextTop;
    setScrollTop(nextTop);
  }, [activeFilePath, visibleItems]);

  const toggleDir = React.useCallback(
    (dirPath: string) => {
      const path = normalizePath(dirPath);
      const el = listRef.current;
      const index = findVisibleEntryIndex(visibleItemsRef.current, path);
      if (el && index >= 0) {
        pendingScrollAnchorRef.current = {
          path,
          offsetTop: index * FILE_EXPLORER_ROW_HEIGHT - el.scrollTop,
        };
      }
      pendingRevealPathRef.current = null;

      const expanding = !expandedDirsRef.current.has(path);
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        if (next.has(path)) {
          next.delete(path);
          return next;
        }
        next.add(path);
        return next;
      });
      // Watch/unwatch for local filesystem watcher
      if (provider === "local" && watcherIdRef.current) {
        if (expanding) {
          invoke("watch_directory", { watcherId: watcherIdRef.current, path }).catch(() => {});
        } else {
          invoke("unwatch_directory", { watcherId: watcherIdRef.current, path }).catch(() => {});
        }
      }
      const state = dirStateByPathRef.current[path];
      if (!state || state.error) void loadDirectory(path);
    },
    [loadDirectory, provider],
  );

  const refreshRoot = React.useCallback(async () => {
    setRefreshing(true);
    const expanded = Array.from(expandedDirsRef.current);
    await Promise.allSettled(expanded.map((dir) => pollDirectory(dir)));
    setRefreshing(false);
  }, [pollDirectory]);

  const submitRename = React.useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (renameCompositionRef.current || consumeImeSubmitSuppression(renameSubmitSuppressionRef)) return;
      const entry = renameTarget;
      if (!entry) return;

      const name = renameInputRef.current?.value ?? renameValue;
      if (name.length === 0) {
        setRenameError("Name cannot be empty.");
        return;
      }
      if (name === "." || name === "..") {
        setRenameError("That name is not allowed.");
        return;
      }
      if (isInvalidPosixBasename(name)) {
        setRenameError("Name must not contain / or NUL.");
        return;
      }

      setRenameBusy(true);
      setRenameError(null);
      try {
        if (provider === "ssh" && !sshTargetValue) {
          throw new Error("Missing SSH target.");
        }
        const fromPath = entry.path;
        const toPath =
          provider === "ssh"
            ? await invoke<string>("ssh_rename_fs_entry", { target: sshTargetValue, root, path: fromPath, newName: name })
            : await invoke<string>("rename_fs_entry", { root, path: fromPath, newName: name });
        if (entry.isDir) remapDirectoryPrefix(fromPath, toPath);
        mutationCooldownRef.current.set(dirname(fromPath), Date.now());
        void loadDirectory(dirname(fromPath));
        onPathRenamed?.(fromPath, toPath);
        closeRenameModal();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setRenameError(message);
      } finally {
        setRenameBusy(false);
      }
    },
    [closeRenameModal, loadDirectory, onPathRenamed, provider, remapDirectoryPrefix, renameTarget, renameValue, root, sshTargetValue],
  );

  const confirmDelete = React.useCallback(async () => {
    const target = deleteTarget;
    if (!target) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      if (hasUnsavedChanges?.(target.path)) {
        throw new Error("Save or discard unsaved changes in the editor or Canvas before deleting this item.");
      }
      if (provider === "ssh" && !sshTargetValue) {
        throw new Error("Missing SSH target.");
      }
      await (provider === "ssh"
        ? invoke("ssh_delete_fs_entry", { target: sshTargetValue, root, path: target.path })
        : invoke("delete_fs_entry", { root, path: target.path }));
      if (target.isDir) dropDirectories([normalizePath(target.path)]);
      mutationCooldownRef.current.set(dirname(target.path), Date.now());
      void loadDirectory(dirname(target.path));
      onPathDeleted?.(target.path);
      closeDeleteModal();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setDeleteError(message);
    } finally {
      setDeleteBusy(false);
    }
  }, [closeDeleteModal, deleteTarget, hasUnsavedChanges, loadDirectory, onPathDeleted, provider, dropDirectories, root, sshTargetValue]);

  const loadLocalDirectoryForPicker = React.useCallback(
    (path: string | null) => invoke<DirectoryListing>("list_directories", { path }),
    [],
  );

  const closeDownloadPicker = React.useCallback(() => {
    downloadPickerRequestRef.current += 1;
    setDownloadPicker(null);
    if (activeDownloadIdRef.current === null) {
      downloadSingleFlightRef.current = false;
      setDownloadBusy(false);
      setTransferStatus((prev) =>
        prev?.type === "download" && prev.phase === "choosing" ? null : prev,
      );
    }
  }, []);

  const startDownload = React.useCallback(
    async (entry: FsEntry, localDirectory: string, suggestedName: string) => {
      if (!sshTargetValue || !downloadSingleFlightRef.current || activeDownloadIdRef.current !== null) return;

      const transferId = createTransferId();
      const expectedBytes =
        !entry.isDir && Number.isFinite(entry.size) && entry.size >= 0
          ? Math.trunc(entry.size)
          : null;
      const onProgress = new Channel<SshDownloadProgress>();

      activeDownloadIdRef.current = transferId;
      downloadCancelRequestedRef.current = false;
      setDownloadPicker(null);
      if (transferDismissTimerRef.current !== null) {
        window.clearTimeout(transferDismissTimerRef.current);
        transferDismissTimerRef.current = null;
      }
      setTransferStatus({
        type: "download",
        fileName: suggestedName,
        phase: "active",
        transferId,
        downloadPhase: "transferring",
        bytesTransferred: 0,
        totalBytes: expectedBytes,
        bytesPerSecond: null,
        etaSeconds: null,
        attempt: 1,
      });

      onProgress.onmessage = (event) => {
        if (!mountedRef.current || event.transferId !== transferId) return;
        if (activeDownloadIdRef.current !== transferId) return;

        const nextAttempt = Math.max(1, Math.trunc(finiteNonNegative(event.attempt) ?? 1));
        const reportedBytes = finiteNonNegative(event.bytesTransferred) ?? 0;
        const reportedTotal = finiteNonNegative(event.totalBytes);
        const reportedRate = finiteNonNegative(event.bytesPerSecond);
        const reportedEta = finiteNonNegative(event.etaSeconds);

        setTransferStatus((prev) => {
          if (prev?.type !== "download" || prev.transferId !== transferId || prev.phase !== "active") {
            return prev;
          }
          const previousAttempt = prev.attempt ?? 1;
          // Progress is monotonic within one attempt. A retry may restart from
          // a fresh staging destination and legitimately return to zero.
          const bytesTransferred =
            nextAttempt === previousAttempt
              ? Math.max(prev.bytesTransferred ?? 0, reportedBytes)
              : reportedBytes;
          return {
            ...prev,
            downloadPhase: event.phase,
            bytesTransferred,
            // Null is meaningful: the backend clears a stale size hint when
            // observed bytes exceed it, so percentage and ETA must disappear.
            totalBytes: reportedTotal,
            bytesPerSecond: reportedRate,
            etaSeconds: reportedEta,
            attempt: nextAttempt,
          };
        });
      };

      try {
        const result = await invoke<SshDownloadResult>("ssh_download_file_with_progress", {
          target: sshTargetValue,
          root,
          remotePath: entry.path,
          transferId,
          localDirectory,
          suggestedName,
          isDirectory: entry.isDir,
          expectedBytes,
          onProgress,
        });
        if (!mountedRef.current || activeDownloadIdRef.current !== transferId) return;

        setTransferStatus((prev) =>
          prev?.type === "download" && prev.transferId === transferId
            ? {
                ...prev,
                phase: "success",
                cancelRequested: false,
                cancelError: undefined,
                error: undefined,
                localPath: result.localPath,
                fileName: basename(result.localPath),
              }
            : prev,
        );
        if (transferDismissTimerRef.current !== null) {
          window.clearTimeout(transferDismissTimerRef.current);
        }
        transferDismissTimerRef.current = window.setTimeout(() => {
          transferDismissTimerRef.current = null;
          setTransferStatus((prev) =>
            prev?.type === "download" && prev.transferId === transferId && prev.phase === "success"
              ? null
              : prev,
          );
        }, 3000);
      } catch (err) {
        if (!mountedRef.current || activeDownloadIdRef.current !== transferId) return;
        const cancelled = downloadCancelRequestedRef.current;
        const message = err instanceof Error ? err.message : String(err);
        if (!cancelled) console.error("Download failed:", message);
        setTransferStatus((prev) =>
          prev?.type === "download" && prev.transferId === transferId
            ? {
                ...prev,
                phase: cancelled ? "cancelled" : "error",
                error: cancelled ? undefined : message,
                cancelRequested: false,
                cancelError: undefined,
                bytesPerSecond: null,
                etaSeconds: null,
              }
            : prev,
        );
        if (cancelled) {
          if (transferDismissTimerRef.current !== null) {
            window.clearTimeout(transferDismissTimerRef.current);
          }
          transferDismissTimerRef.current = window.setTimeout(() => {
            transferDismissTimerRef.current = null;
            setTransferStatus((prev) =>
              prev?.type === "download" && prev.transferId === transferId && prev.phase === "cancelled"
                ? null
                : prev,
            );
          }, 3000);
        }
      } finally {
        onProgress.onmessage = () => {};
        if (activeDownloadIdRef.current === transferId) {
          activeDownloadIdRef.current = null;
          downloadCancelRequestedRef.current = false;
          downloadSingleFlightRef.current = false;
          if (mountedRef.current) setDownloadBusy(false);
        }
      }
    },
    [root, sshTargetValue],
  );

  const handleDownload = React.useCallback(async (entry: FsEntry) => {
    setContextMenu(null);
    if (
      !sshTargetValue ||
      downloadSingleFlightRef.current ||
      sshUploadInFlightRef.current ||
      sshDragDownloadInFlightRef.current
    ) return;

    downloadSingleFlightRef.current = true;
    setDownloadBusy(true);
    if (transferDismissTimerRef.current !== null) {
      window.clearTimeout(transferDismissTimerRef.current);
      transferDismissTimerRef.current = null;
    }
    setTransferStatus({ type: "download", fileName: entry.name, phase: "choosing" });

    const requestId = downloadPickerRequestRef.current + 1;
    downloadPickerRequestRef.current = requestId;
    const initialDirectory = await invoke<string>("default_download_directory")
      .then((value) => value || null)
      .catch(() => null);

    if (!mountedRef.current || downloadPickerRequestRef.current !== requestId) return;
    setDownloadPicker({ entry, initialDirectory });
  }, [sshTargetValue]);

  const cancelDownload = React.useCallback(async () => {
    const transferId = activeDownloadIdRef.current;
    if (!transferId || downloadCancelRequestedRef.current) return;

    downloadCancelRequestedRef.current = true;
    setTransferStatus((prev) =>
      prev?.type === "download" && prev.transferId === transferId && prev.phase === "active"
        ? { ...prev, cancelRequested: true, cancelError: undefined }
        : prev,
    );
    try {
      const accepted = await invoke<boolean>("ssh_cancel_download", { transferId });
      if (!accepted && mountedRef.current && activeDownloadIdRef.current === transferId) {
        // Commit won the backend's cancel-vs-publish race. Keep reporting the
        // real final result instead of later misclassifying a commit error as
        // a successful cancellation.
        downloadCancelRequestedRef.current = false;
        setTransferStatus((prev) =>
          prev?.type === "download" && prev.transferId === transferId && prev.phase === "active"
            ? {
                ...prev,
                cancelRequested: false,
                cancelError: "Download is already finalizing and can no longer be cancelled.",
              }
            : prev,
        );
      }
    } catch (err) {
      if (!mountedRef.current || activeDownloadIdRef.current !== transferId) return;
      downloadCancelRequestedRef.current = false;
      const message = err instanceof Error ? err.message : String(err);
      setTransferStatus((prev) =>
        prev?.type === "download" && prev.transferId === transferId && prev.phase === "active"
          ? { ...prev, cancelRequested: false, cancelError: message }
          : prev,
      );
    }
  }, []);

  const getDragIcon = React.useCallback((kind: "file" | "folder"): string => {
    const cached = dragIconCache.get(kind);
    if (cached) return cached;

    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "data:image/png;base64,";

    const roundRect = (x: number, y: number, w: number, h: number, r: number) => {
      const radius = Math.max(0, Math.min(r, w / 2, h / 2));
      ctx.beginPath();
      ctx.moveTo(x + radius, y);
      ctx.arcTo(x + w, y, x + w, y + h, radius);
      ctx.arcTo(x + w, y + h, x, y + h, radius);
      ctx.arcTo(x, y + h, x, y, radius);
      ctx.arcTo(x, y, x + w, y, radius);
      ctx.closePath();
    };

    ctx.clearRect(0, 0, size, size);
    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 4;
    ctx.fillStyle = "rgba(18, 18, 20, 0.94)";
    roundRect(6, 6, size - 12, size - 12, 14);
    ctx.fill();

    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    ctx.fillStyle = "rgba(220, 224, 232, 0.95)";
    if (kind === "folder") {
      roundRect(16, 20, 22, 10, 4);
      ctx.fill();
      roundRect(14, 26, 36, 24, 6);
      ctx.fill();
      ctx.fillStyle = "rgba(95, 175, 255, 0.35)";
      roundRect(14, 26, 36, 10, 6);
      ctx.fill();
    } else {
      roundRect(20, 16, 24, 32, 6);
      ctx.fill();
      ctx.fillStyle = "rgba(18, 18, 20, 0.5)";
      ctx.beginPath();
      ctx.moveTo(40, 16);
      ctx.lineTo(44, 20);
      ctx.lineTo(44, 30);
      ctx.lineTo(34, 30);
      ctx.closePath();
      ctx.fill();
    }

    const dataUrl = canvas.toDataURL("image/png");
    dragIconCache.set(kind, dataUrl);
    return dataUrl;
  }, []);

  const resolveDropDestination = React.useCallback(
    (logicalX: number, logicalY: number): string | null => {
      if (!panelRef.current) return null;
      const el = document.elementFromPoint(logicalX, logicalY);
      if (!el || !(el instanceof Element)) return null;
      if (!panelRef.current.contains(el)) return null;

      const row = el.closest("[data-fs-entry-path]") as HTMLElement | null;
      if (!row) return root;
      const entryPath = row.dataset.fsEntryPath;
      if (!entryPath) return root;
      const isDir = row.dataset.fsEntryIsDir === "true";
      return isDir ? entryPath : dirname(entryPath);
    },
    [root],
  );

  const transferDroppedPaths = React.useCallback(
    async (paths: string[], destinationDir: string) => {
      const destDir = normalizePath(destinationDir);
      if (!destDir) return;

      if (provider === "ssh" && !sshTargetValue) return;
      const isSsh = provider === "ssh" && !!sshTargetValue;
      if (
        isSsh &&
        (downloadSingleFlightRef.current ||
          sshUploadInFlightRef.current ||
          sshDragDownloadInFlightRef.current)
      ) return;
      if (isSsh) sshUploadInFlightRef.current = true;

      try {
        setExpandedDirs((prev) => {
          if (prev.has(destDir)) return prev;
          const next = new Set(prev);
          next.add(destDir);
          return next;
        });

        const total = paths.length;
        let completed = 0;
        let lastError: string | null = null;
        let lastName = "";

        for (const sourcePathRaw of paths) {
          const raw = sourcePathRaw;
          const sourcePath = parseFileUrlPath(raw) ?? raw;
          if (!sourcePath) continue;

          const name = basename(sourcePath);
          if (!name || name === "/") continue;
          const destPath = joinPath(destDir, name);
          lastName = name;

          if (normalizePath(sourcePath) === normalizePath(destPath)) continue;
          if (normalizePath(destPath).startsWith(`${normalizePath(sourcePath)}/`)) continue;

          if (isSsh) {
            setTransferStatus({
              type: "upload",
              fileName: name,
              phase: "active",
              current: completed + 1,
              total,
            });
          }

          try {
            if (isSsh) {
              await invoke("ssh_upload_file", {
                target: sshTargetValue,
                root,
                localPath: sourcePath,
                remotePath: destPath,
              });
            } else if (provider === "local") {
              await invoke("copy_fs_entry", {
                root,
                sourcePath,
                destPath,
              });
            }
            completed++;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error("File transfer failed:", message);
            lastError = message;
          }
        }

        if (isSsh) {
          if (lastError) {
            showTransferError("upload", lastName, lastError);
          } else {
            showTransferSuccess("upload", lastName, total);
          }
        }

        void loadDirectory(destDir);
      } finally {
        if (isSsh) sshUploadInFlightRef.current = false;
      }
    },
    [loadDirectory, provider, root, sshTargetValue, showTransferSuccess, showTransferError],
  );

  // Initiate native drag to Finder/Desktop
  const initiateNativeDrag = React.useCallback(async (entry: FsEntry, attemptId: number) => {
    let ownsSshDragSlot = false;
    try {
      if (mouseDownRef.current?.attemptId !== attemptId) return;
      let localPath: string;

      if (provider === "local") {
        // Local file - use path directly
        localPath = entry.path;
      } else {
        // SSH file - need to download first
        // Check cache first
        const cacheKey = `${sshTargetValue}:${entry.path}`;
        const cached = sshFileCache.get(cacheKey);
        if (cached) {
          // Refresh LRU order
          sshFileCache.delete(cacheKey);
          sshFileCache.set(cacheKey, cached);
          localPath = cached;
        } else {
          if (
            downloadSingleFlightRef.current ||
            sshUploadInFlightRef.current ||
            sshDragDownloadInFlightRef.current
          ) return;
          sshDragDownloadInFlightRef.current = true;
          ownsSshDragSlot = true;
          // Download to temp
          setDragPreparing(entry.path);
          if (!sshTargetValue) return;
          localPath = await invoke<string>("ssh_download_to_temp", {
            target: sshTargetValue,
            root,
            remotePath: entry.path,
          });
          // Cache for future drags (LRU bounded)
          sshFileCache.set(cacheKey, localPath);
          if (sshFileCache.size > MAX_SSH_FILE_CACHE_ENTRIES) {
            const oldestKey = sshFileCache.keys().next().value;
            if (oldestKey !== undefined) sshFileCache.delete(oldestKey);
          }
          setDragPreparing(null);
        }
      }

      if (mouseDownRef.current?.attemptId !== attemptId) return;
      // Clear drag tracking before handing off to OS drag.
      mouseDownRef.current = null;
      await startDrag({
        item: [localPath],
        icon: getDragIcon(entry.isDir ? "folder" : "file"),
        mode: "copy",
      });
    } catch (err) {
      console.error("Native drag failed:", err);
    } finally {
      if (ownsSshDragSlot) {
        sshDragDownloadInFlightRef.current = false;
        setDragPreparing((current) => (current === entry.path ? null : current));
      }
    }
  }, [getDragIcon, provider, sshTargetValue, root]);

  // Handle mouse events for native drag detection
  const handleMouseDown = React.useCallback((e: React.MouseEvent, entry: FsEntry) => {
    // Only track left mouse button
    if (e.button !== 0) return;
    dragAttemptSeqRef.current += 1;
    mouseDownRef.current = {
      attemptId: dragAttemptSeqRef.current,
      entry,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
    };
  }, []);

  const handleMouseMove = React.useCallback((e: React.MouseEvent) => {
    const state = mouseDownRef.current;
    if (!state || state.moved) return;

    // Check if mouse has moved enough to consider it a drag (5px threshold)
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    const distance = Math.sqrt(dx * dx + dy * dy);

    if (distance > 5) {
      state.moved = true;
      // Initiate native drag
      void initiateNativeDrag(state.entry, state.attemptId);
    }
  }, [initiateNativeDrag]);

  const handleMouseUp = React.useCallback(() => {
    mouseDownRef.current = null;
  }, []);

  const handleContextMenuOpen = React.useCallback((x: number, y: number, entry: FsEntry) => {
    setContextMenu({ x, y, entry });
  }, []);

  // Global mouse up listener to handle mouse release outside the component
  React.useEffect(() => {
    const handleGlobalMouseUp = () => {
      mouseDownRef.current = null;
    };
    window.addEventListener("mouseup", handleGlobalMouseUp);
    return () => window.removeEventListener("mouseup", handleGlobalMouseUp);
  }, []);

  React.useEffect(() => {
    if (!isOpen) return;

    let unlistenWebview: (() => void) | null = null;
    let unlistenWindow: (() => void) | null = null;
    let cancelled = false;
    let lastDropSignature = "";
    let lastDropAt = 0;

    const setDropTargetFromPhysical = (pos: { x: number; y: number }) => {
      lastDropPosRef.current = pos;
      if (dropRafRef.current !== null) return;
      dropRafRef.current = window.requestAnimationFrame(() => {
        dropRafRef.current = null;
        const nextPos = lastDropPosRef.current;
        if (!nextPos) return;
        // Tauri reports drag/drop position as PhysicalPosition, but on some platforms/configs
        // it may already be in logical coordinates. Try both for resilience.
        const scale = window.devicePixelRatio || 1;
        const logicalX = nextPos.x / scale;
        const logicalY = nextPos.y / scale;
        const resolved =
          resolveDropDestination(logicalX, logicalY) ?? resolveDropDestination(nextPos.x, nextPos.y);
        setDropTarget(resolved);
      });
    };

    const setup = async () => {
      const handleEvent = (event: { payload: any }) => {
        if (cancelled) return;
        const payload = event.payload;

        if (payload.type === "enter") {
          setDragDropActive(true);
          setDropTargetFromPhysical({ x: payload.position.x, y: payload.position.y });
          return;
        }
        if (payload.type === "over") {
          setDropTargetFromPhysical({ x: payload.position.x, y: payload.position.y });
          return;
        }
        if (payload.type === "leave") {
          setDragDropActive(false);
          setDropTarget(null);
          return;
        }
        if (payload.type === "drop") {
          const signature = `${payload.paths?.join("\n") ?? ""}@${payload.position.x},${payload.position.y}`;
          const now = Date.now();
          if (signature === lastDropSignature && now - lastDropAt < 200) return;
          lastDropSignature = signature;
          lastDropAt = now;

          setDragDropActive(false);
          setDropTarget(null);

          const scale = window.devicePixelRatio || 1;
          const logicalX = payload.position.x / scale;
          const logicalY = payload.position.y / scale;
          const destDir =
            resolveDropDestination(logicalX, logicalY) ??
            resolveDropDestination(payload.position.x, payload.position.y);
          if (!destDir) return;
          if (!payload.paths || payload.paths.length === 0) return;
          void transferDroppedPaths(payload.paths, destDir);
        }
      };

      try {
        const stopWebview = await getCurrentWebview().onDragDropEvent(handleEvent);
        if (cancelled) {
          stopWebview();
          return;
        }
        unlistenWebview = stopWebview;
      } catch (err) {
        console.error("Failed to register drag-drop listener (webview):", err);
      }

      if (cancelled) return;

      try {
        const stopWindow = await getCurrentWindow().onDragDropEvent(handleEvent);
        if (cancelled) {
          stopWindow();
          return;
        }
        unlistenWindow = stopWindow;
      } catch (err) {
        console.error("Failed to register drag-drop listener (window):", err);
      }
    };

    void setup();
    return () => {
      cancelled = true;
      if (dropRafRef.current !== null) {
        window.cancelAnimationFrame(dropRafRef.current);
        dropRafRef.current = null;
      }
      unlistenWebview?.();
      unlistenWindow?.();
    };
  }, [isOpen, resolveDropDestination, transferDroppedPaths]);

  const displayedBytes = finiteNonNegative(transferStatus?.bytesTransferred);
  const displayedTotalBytes = finiteNonNegative(transferStatus?.totalBytes);
  const displayedRate = finiteNonNegative(transferStatus?.bytesPerSecond);
  const displayedEta = finiteNonNegative(transferStatus?.etaSeconds);
  const downloadPercent =
    transferStatus?.type === "download" &&
    transferStatus.phase === "active" &&
    displayedBytes !== null &&
    displayedTotalBytes !== null &&
    displayedTotalBytes > 0
      ? Math.max(0, Math.min(100, (displayedBytes / displayedTotalBytes) * 100))
      : null;
  const downloadProgressDetails =
    transferStatus?.type === "download" && transferStatus.phase === "active"
      ? [
          displayedBytes !== null
            ? displayedTotalBytes !== null && displayedTotalBytes > 0
              ? `${formatBytes(displayedBytes)} / ${formatBytes(displayedTotalBytes)}`
              : formatBytes(displayedBytes)
            : null,
          displayedRate !== null && displayedRate > 0 ? `${formatBytes(displayedRate)}/s` : null,
          displayedEta !== null && displayedRate !== null && displayedRate > 0 ? formatEta(displayedEta) : null,
        ]
          .filter((value): value is string => Boolean(value))
          .join(" · ")
      : "";

  if (!isOpen) return null;

  return (
    <aside className="fileExplorerPanel" aria-label="Files" ref={panelRef}
      data-folder-navigation={canNavigate ? "true" : undefined}
      tabIndex={canNavigate ? -1 : undefined}
      onKeyDown={(e) => {
        if (!canNavigate || !(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey ||
            e.key.toLowerCase() !== "g" || e.nativeEvent.isComposing ||
            (e.target as HTMLElement).closest(".modal, [role=dialog]")) return;
        e.preventDefault();
        e.stopPropagation();
        setContextMenu(null);
        folderBarRef.current?.edit();
      }}>
      <div className="fileExplorerHeader">
        <div className="fileExplorerTitle">
          {canvasTool ? <input {...FILESYSTEM_TEXT_INPUT_PROPS} className="input canvasFileFilter" value={filter}
            placeholder="Filter expanded files…" aria-label="Filter expanded files" onChange={(e) => {
              setFilter(e.target.value);
              if (listRef.current) listRef.current.scrollTop = 0;
            }} /> : <span>Files</span>}
          {!canNavigate && !canvasTool && <span className="fileExplorerPath" title={rootPathTitle}>
            {rootPathLabel}
          </span>}
          {provider === "ssh" && (
            <span
              className="fileExplorerSshUser"
              title={
                sshEffectiveUser
                  ? `Listing files as ${sshEffectiveUser} on ${sshTargetValue ?? "ssh"}`
                  : `Listing user unavailable for ${sshTargetValue ?? "ssh"}`
              }
            >
              {sshEffectiveUserLoading ? "as …" : `as ${sshEffectiveUser ?? "?"}`}
            </span>
          )}
        </div>
        <div className="fileExplorerActions">
          {onPinToCanvas && !canvasTool && <button type="button" className="btnSmall btnIcon" title="Pin Folder to Canvas"
            disabled={!root} onClick={() => onPinToCanvas(root)}><Icon name="layers" /></button>}
          <button
            type="button"
            className="btnSmall btnIcon"
            onClick={refreshRoot}
            title="Refresh"
            disabled={refreshing || !root}
          >
            <Icon name="refresh" className={refreshing ? "iconSpin" : undefined} />
          </button>
          {!canvasTool && <button type="button" className="btnSmall btnIcon" onClick={onClose} title="Close">
            <Icon name="close" />
          </button>}
        </div>
      </div>

      {canNavigate && (
        <FolderBar ref={folderBarRef} root={root} target={provider === "ssh" ? sshTargetValue : null}
          projectFolder={projectFolder} terminalPath={terminalPath} places={places}
          onNavigate={(path, entries) => {
            if (provider === "ssh") lastPollTimeRef.current.set(path, Date.now());
            const state = { entries, error: null, loading: false };
            if (path === root) {
              requests.invalidate(path);
              setDirStateByPath((prev) => ({ ...prev, [path]: state }));
              return;
            }
            // Reuse the validated listing on the initial paint of the new root.
            setExpandedDirs(new Set([path]));
            setDirStateByPath({ [path]: state });
            lastRevealPathRef.current = activeFilePath;
            onNavigateFolder?.({ root: path, expandedDirs: [path], scrollTop: 0, dirStateByPath: { [path]: state } });
          }}
        />
      )}
      <div
        className={[
          "fileExplorerList",
          dragDropActive && dropTarget === root ? "fileExplorerListDropTarget" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        role="tree"
        ref={listRef}
        onMouseEnter={onPrefetchEditor}
      >
        {!root && sshRootError ? (
          <div className="fileExplorerRow fileExplorerMeta fileExplorerRootError" role="alert">
            <span className="fileExplorerRootErrorText" title={sshRootError}>Could not open remote files: {sshRootError}</span>
            <button type="button" className="btnSmall" onClick={onRetrySshRoot}>Retry</button>
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="empty">No files.</div>
        ) : (
          (() => {
            const rowHeight = FILE_EXPLORER_ROW_HEIGHT;
            const overscan = 12;
            const total = visibleItems.length;
            // Reserve the entire scroll extent immediately. Mount rows
            // once, at their measured range in the pre-paint layout pass.
            const startIndex = Math.min(total, Math.max(0, Math.floor(scrollTop / rowHeight) - overscan));
            const endIndex = listHeight
              ? Math.min(total, Math.ceil((scrollTop + listHeight) / rowHeight) + overscan)
              : startIndex;
            const topSpace = startIndex * rowHeight;
            const bottomSpace = Math.max(0, (total - endIndex) * rowHeight);
            const activeNorm = activeFilePath ? normalizePath(activeFilePath) : null;
            const contextNorm = contextMenuOpenPath ? normalizePath(contextMenuOpenPath) : null;

            return (
              <div style={{ paddingTop: topSpace, paddingBottom: bottomSpace }}>
                {visibleItems.slice(startIndex, endIndex).map((item) => {
                  if (item.type === "loading") {
                    return (
                      <div
                        key={`loading:${item.path}`}
                        className="fileExplorerRow fileExplorerMeta"
                        style={{ paddingLeft: 12 + item.depth * 14, height: rowHeight }}
                      >
                        loading…
                      </div>
                    );
                  }
                  if (item.type === "status") {
                    return (
                      <div
                        key={`status:${item.path}`}
                        className="fileExplorerRow fileExplorerMeta"
                        style={{ paddingLeft: 12 + item.depth * 14, height: rowHeight }}
                      >
                        {item.message}
                      </div>
                    );
                  }
                  if (item.type === "error") {
                    const unsupportedEncoding = isUnsupportedFilenameEncodingError(item.message);
                    const errorPath = item.path;
                    return (
                      <div
                        key={`error:${item.path}`}
                        className="fileExplorerRow fileExplorerMeta fileExplorerError"
                        style={{ paddingLeft: 12 + item.depth * 14, height: rowHeight }}
                        title={item.message}
                        role={unsupportedEncoding ? "alert" : undefined}
                        aria-live={unsupportedEncoding ? "assertive" : undefined}
                        aria-label={
                          unsupportedEncoding
                            ? `Invalid UTF-8 filename: ${item.message}`
                            : `Failed to load: ${item.message}`
                        }
                      >
                        <span className="fileExplorerName">
                          {unsupportedEncoding ? "invalid UTF-8 filename" : directoryErrorLabel(item.message)}
                        </span>
                        {unsupportedEncoding ? null : (
                          <button
                            type="button"
                            className="fileExplorerRetry"
                            onClick={(event) => {
                              event.stopPropagation();
                              void loadDirectory(errorPath);
                            }}
                          >
                            retry
                          </button>
                        )}
                      </div>
                    );
                  }

                  const entry = item.entry;
                  return (
                    <FileRow
                      key={entry.path}
                      entry={entry}
                      depth={item.depth}
                      rowHeight={rowHeight}
                      isActive={Boolean(activeNorm && activeNorm === entry.path)}
                      isContextTarget={Boolean(contextNorm && contextNorm === entry.path)}
                      isExpanded={entry.isDir && expandedDirs.has(entry.path)}
                      isDropTarget={dropTarget === entry.path}
                      isPreparing={dragPreparing === entry.path}
                      onToggleDir={toggleDir}
                      onSelectFile={onSelectFile}
                      onContextMenu={handleContextMenuOpen}
                      onMouseDown={handleMouseDown}
                      onMouseMove={handleMouseMove}
                      onMouseUp={handleMouseUp}
                    />
                  );
                })}
              </div>
            );
          })()
        )}
      </div>

      {createPortal(<>
      {contextMenu && (
        <div
          className="fileContextMenu"
          ref={contextMenuRef}
          role="menu"
          aria-label={`Actions for ${contextMenu.entry.name}`}
          style={{ top: contextMenuPos.top, left: contextMenuPos.left }}
        >
          {onPinToCanvas && (
            <button type="button" className="sidebarActionMenuItem" role="menuitem" onClick={() => {
              const { path, isDir } = contextMenu.entry;
              // Keep the explorer's scope for a model whose buffers or maps
              // live in a sibling folder. A pinned sub-tree keeps its own root.
              const fileRoot = modelPath(path) && root !== "/" ? tabFileRoot(path, root, dirname(path)) : dirname(path);
              onPinToCanvas(isDir ? path : fileRoot, isDir ? undefined : path);
              setContextMenu(null);
            }}>{contextMenu.entry.isDir ? "Pin Folder to Canvas" : "Open in Canvas"}</button>
          )}
          {canvasTool?.terminal && <>
            <div className="canvasMenuCaption">{canvasTool.terminal}</div>
            {(["insert", "cd", "editor"] as const).map((action) => (
              <button type="button" className="sidebarActionMenuItem" role="menuitem" key={action} onClick={() => {
                const { path, isDir } = contextMenu.entry;
                canvasTool.insert(action === "cd" && !isDir ? dirname(path) : path, action);
                setContextMenu(null);
              }}>{action === "insert" ? "Insert Path" : action === "cd" ? "cd into folder" : "Open in terminal editor"}</button>
            ))}
            <div className="fileContextMenuSep" />
          </>}
          {onOpenTerminalAtPath && <button
            type="button"
            className="sidebarActionMenuItem"
            role="menuitem"
            disabled={provider === "ssh" && !sshTargetValue}
            onClick={() => {
              if (!onOpenTerminalAtPath) return;
              const folder = contextMenu.entry.isDir ? contextMenu.entry.path : dirname(contextMenu.entry.path);
              onOpenTerminalAtPath(folder, provider, sshTargetValue);
              setContextMenu(null);
            }}
          >
            Open terminal here
          </button>}
          {canNavigate && contextMenu.entry.isDir && (
            <>
              <button type="button" role="menuitem" className="sidebarActionMenuItem" onClick={() => {
                folderBarRef.current?.open(contextMenu.entry.path);
                setContextMenu(null);
              }}>Open as file tree root</button>
              <button type="button" role="menuitem" className="sidebarActionMenuItem"
                disabled={!places.enabled} onClick={() => {
                  places.toggle(contextMenu.entry.path);
                  setContextMenu(null);
                }}>{places.pins.includes(contextMenu.entry.path) ? "Unpin folder" : "Pin folder"}</button>
            </>
          )}
          {!contextMenu.entry.isDir ? (
            <>
              <button
                type="button"
                className="sidebarActionMenuItem"
                role="menuitem"
                onClick={() => {
                  onSelectFile(contextMenu.entry.path, modelPath(contextMenu.entry.path) ? "model"
                    : mediaKind(contextMenu.entry.path) ? "media" : "auto");
                  setContextMenu(null);
                }}
              >
                {modelPath(contextMenu.entry.path) ? "Open in 3D Viewport"
                  : mediaKind(contextMenu.entry.path) ? "Open in Media Player" : "Open"}
              </button>
              <button
                type="button"
                className="sidebarActionMenuItem"
                role="menuitem"
                onClick={() => {
                  onSelectFile(contextMenu.entry.path, "text");
                  setContextMenu(null);
                }}
              >
                Open as text
              </button>
              <button
                type="button"
                className="sidebarActionMenuItem"
                role="menuitem"
                onClick={() => {
                  onSelectFile(contextMenu.entry.path, "bytes");
                  setContextMenu(null);
                }}
              >
                Open bytes
              </button>
            </>
          ) : null}
          <div className="fileContextMenuSep" role="separator" />
          <button
            type="button"
            className="sidebarActionMenuItem"
            role="menuitem"
            onClick={() => {
              const rel = relativePath(root, contextMenu.entry.path);
              void copyToClipboard(rel);
              setContextMenu(null);
            }}
          >
            Copy relative path
          </button>
          <button
            type="button"
            className="sidebarActionMenuItem"
            role="menuitem"
            onClick={() => {
              void copyToClipboard(contextMenu.entry.path);
              setContextMenu(null);
            }}
          >
            Copy full path
          </button>
          {provider === "local" ? (
            <>
              <button
                type="button"
                className="sidebarActionMenuItem"
                role="menuitem"
                onClick={() => {
                  const folder = contextMenu.entry.isDir ? contextMenu.entry.path : dirname(contextMenu.entry.path);
                  void invoke("open_path_in_file_manager", { path: folder }).catch((err) => {
                    showToast({
                      tone: "error",
                      message: `Failed to open in file manager: ${String(err)}`,
                    });
                  });
                  setContextMenu(null);
                }}
              >
                Open folder in Finder
              </button>
              <button
                type="button"
                className="sidebarActionMenuItem"
                role="menuitem"
                onClick={() => {
                  const folder = contextMenu.entry.isDir ? contextMenu.entry.path : dirname(contextMenu.entry.path);
                  void invoke("open_path_in_vscode", { path: folder }).catch((err) => {
                    showToast({
                      tone: "error",
                      message: `Failed to open in VS Code: ${String(err)}`,
                    });
                  });
                  setContextMenu(null);
                }}
              >
                Open folder in VS Code
              </button>
              <div className="fileContextMenuSep" role="separator" />
            </>
          ) : (
            <>
              <button
                type="button"
                className="sidebarActionMenuItem"
                role="menuitem"
                disabled={downloadBusy}
                onClick={() => void handleDownload(contextMenu.entry)}
              >
                <Icon name="download" size={14} />
                Download{contextMenu.entry.isDir ? " folder" : ""}…
              </button>
              <div className="fileContextMenuSep" role="separator" />
            </>
          )}
          <button
            type="button"
            className="sidebarActionMenuItem"
            role="menuitem"
            onClick={() => {
              const targetDir = contextMenu.entry.isDir ? contextMenu.entry.path : dirname(contextMenu.entry.path);
              newFileCompositionRef.current = false;
              setNewFileDir(targetDir);
              setNewFileName("");
              setNewFileError(null);
              setContextMenu(null);
            }}
          >
            New file…
          </button>
          <button
            type="button"
            className="sidebarActionMenuItem"
            role="menuitem"
            onClick={() => {
              const targetDir = contextMenu.entry.isDir ? contextMenu.entry.path : dirname(contextMenu.entry.path);
              newFolderCompositionRef.current = false;
              setNewFolderDir(targetDir);
              setNewFolderName("");
              setNewFolderError(null);
              setContextMenu(null);
            }}
          >
            New folder…
          </button>
          <button
            type="button"
            className="sidebarActionMenuItem"
            role="menuitem"
            onClick={() => {
              renameCompositionRef.current = false;
              setRenameTarget(contextMenu.entry);
              setRenameValue(contextMenu.entry.name);
              setRenameError(null);
              setContextMenu(null);
            }}
          >
            Rename…
          </button>
          <button
            type="button"
            className="sidebarActionMenuItem fileContextMenuItemDanger"
            role="menuitem"
            onClick={() => {
              setDeleteTarget(contextMenu.entry);
              setDeleteError(null);
              setContextMenu(null);
            }}
          >
            Delete…
          </button>
        </div>
      )}

      {renameTarget && (
        <div
          className="modalBackdrop modalBackdropTop"
          onClick={() => {
            closeRenameModal();
          }}
        >
          <div
            className="modal"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="modalTitle">Rename</h3>
            {renameError && (
              <div className="pathPickerError" role="alert">
                {renameError}
              </div>
            )}
            <form onSubmit={(e) => void submitRename(e)}>
              <div className="formRow">
                <div className="label">New name</div>
                <input
                  {...FILESYSTEM_TEXT_INPUT_PROPS}
                  className="input"
                  ref={renameInputRef}
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onCompositionStart={() => {
                    renameCompositionRef.current = true;
                  }}
                  onCompositionEnd={(event) => {
                    renameCompositionRef.current = false;
                    setRenameValue(event.currentTarget.value);
                  }}
                  onKeyDown={(event) => {
                    const disposition = classifyImeEnter(event.nativeEvent, renameCompositionRef.current);
                    if (disposition === "none") return;
                    armImeSubmitSuppression(renameSubmitSuppressionRef);
                    if (disposition === "trailing-enter") event.preventDefault();
                    event.stopPropagation();
                  }}
                  placeholder={renameTarget.name}
                  aria-label="New name"
                  disabled={renameBusy}
                />
                <div className="hint" style={{ marginTop: 6 }}>
                  {relativePath(root, renameTarget.path)}
                </div>
              </div>
              <div className="modalActions">
                <button type="button" className="btn" onClick={closeRenameModal} disabled={renameBusy}>
                  Cancel
                </button>
                <button type="submit" className="btn" disabled={renameBusy}>
                  {renameBusy ? "Renaming…" : "Rename"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {newFileDir && (
        <div
          className="modalBackdrop modalBackdropTop"
          onClick={() => {
            closeNewFileModal();
          }}
        >
          <div
            className="modal"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="modalTitle">New file</h3>
            {newFileError && (
              <div className="pathPickerError" role="alert">
                {newFileError}
              </div>
            )}
            <form onSubmit={(e) => void submitNewFile(e)}>
              <div className="formRow">
                <input
                  {...FILESYSTEM_TEXT_INPUT_PROPS}
                  className="input"
                  ref={newFileInputRef}
                  value={newFileName}
                  onChange={(e) => setNewFileName(e.target.value)}
                  onCompositionStart={() => {
                    newFileCompositionRef.current = true;
                  }}
                  onCompositionEnd={(event) => {
                    newFileCompositionRef.current = false;
                    setNewFileName(event.currentTarget.value);
                  }}
                  onKeyDown={(event) => {
                    const disposition = classifyImeEnter(event.nativeEvent, newFileCompositionRef.current);
                    if (disposition === "none") return;
                    armImeSubmitSuppression(newFileSubmitSuppressionRef);
                    if (disposition === "trailing-enter") event.preventDefault();
                    event.stopPropagation();
                  }}
                  placeholder="example.txt"
                  aria-label="New file name"
                  disabled={newFileBusy}
                />
              </div>
              <div className="modalActions">
                <button type="button" className="btn" onClick={closeNewFileModal} disabled={newFileBusy}>
                  Cancel
                </button>
                <button type="submit" className="btn" disabled={newFileBusy}>
                  {newFileBusy ? "Creating…" : "Create"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {newFolderDir && (
        <div
          className="modalBackdrop modalBackdropTop"
          onClick={() => {
            closeNewFolderModal();
          }}
        >
          <div
            className="modal"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="modalTitle">New folder</h3>
            {newFolderError && (
              <div className="pathPickerError" role="alert">
                {newFolderError}
              </div>
            )}
            <form onSubmit={(e) => void submitNewFolder(e)}>
              <div className="formRow">
                <input
                  {...FILESYSTEM_TEXT_INPUT_PROPS}
                  className="input"
                  ref={newFolderInputRef}
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onCompositionStart={() => {
                    newFolderCompositionRef.current = true;
                  }}
                  onCompositionEnd={(event) => {
                    newFolderCompositionRef.current = false;
                    setNewFolderName(event.currentTarget.value);
                  }}
                  onKeyDown={(event) => {
                    const disposition = classifyImeEnter(event.nativeEvent, newFolderCompositionRef.current);
                    if (disposition === "none") return;
                    armImeSubmitSuppression(newFolderSubmitSuppressionRef);
                    if (disposition === "trailing-enter") event.preventDefault();
                    event.stopPropagation();
                  }}
                  placeholder="my-folder"
                  aria-label="New folder name"
                  disabled={newFolderBusy}
                />
              </div>
              <div className="modalActions">
                <button type="button" className="btn" onClick={closeNewFolderModal} disabled={newFolderBusy}>
                  Cancel
                </button>
                <button type="submit" className="btn" disabled={newFolderBusy}>
                  {newFolderBusy ? "Creating…" : "Create"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {downloadPicker && (
        <PathPickerModal
          initialPath={downloadPicker.initialDirectory}
          placeholder={downloadPicker.initialDirectory ?? "Select a local folder"}
          title={`Download ${downloadPicker.entry.isDir ? "folder" : "file"}`}
          selectLabel="Download here"
          suggestedName={downloadPicker.entry.name}
          nameLabel="Save as"
          loadDirectory={loadLocalDirectoryForPicker}
          onClose={closeDownloadPicker}
          onSelect={(localDirectory, suggestedName) => {
            const entry = downloadPicker.entry;
            void startDownload(entry, localDirectory, suggestedName ?? entry.name);
          }}
        />
      )}

      <ConfirmActionModal
        isOpen={Boolean(deleteTarget)}
        title="Delete"
        message={
          deleteTarget ? (
            <>
              <div>
                Delete {deleteTarget.isDir ? "folder" : "file"}{" "}
                <span style={{ fontFamily: "ui-monospace, monospace" }}>{deleteTarget.name}</span>?
              </div>
              <div className="hint" style={{ marginTop: 6 }}>
                {relativePath(root, deleteTarget.path)}
              </div>
              {deleteError ? (
                <div className="pathPickerError" role="alert" style={{ marginTop: 8 }}>
                  {deleteError}
                </div>
              ) : null}
            </>
          ) : null
        }
        confirmLabel="Delete"
        confirmDanger
        busy={deleteBusy}
        onClose={closeDeleteModal}
        onConfirm={() => void confirmDelete()}
      />

      </>, document.body)}

      {transferStatus && (
        <div
          className="fileExplorerTransfer"
          role={transferStatus.phase === "active" ? undefined : "status"}
          aria-live={transferStatus.phase === "active" ? "off" : "polite"}
        >
          {transferStatus.phase === "choosing" && (
            <>
              <div className="fileExplorerTransferBar" />
              <span className="fileExplorerTransferText">
                ↓ Preparing destination picker for {transferStatus.fileName}…
              </span>
              <button type="button" className="fileExplorerTransferCancel" onClick={closeDownloadPicker}>
                Cancel
              </button>
            </>
          )}
          {transferStatus.phase === "active" && (
            <>
              <div
                className={`fileExplorerTransferBar ${downloadPercent !== null ? "fileExplorerTransferBarDeterminate" : ""}`}
                style={downloadPercent !== null ? { width: `${downloadPercent}%` } : undefined}
                role="progressbar"
                aria-label={`${transferStatus.type === "download" ? "Download" : "Upload"} progress`}
                aria-valuemin={downloadPercent !== null ? 0 : undefined}
                aria-valuemax={downloadPercent !== null ? 100 : undefined}
                aria-valuenow={downloadPercent !== null ? Math.round(downloadPercent) : undefined}
              />
              <span className="fileExplorerTransferText fileExplorerTransferTextStacked">
                <span>
                  {transferStatus.type === "download" ? "\u2193" : "\u2191"}{" "}
                  {transferStatus.type === "download"
                    ? transferStatus.cancelRequested
                      ? "Cancelling"
                      : transferStatus.downloadPhase === "finalizing"
                        ? "Finalizing"
                        : transferStatus.downloadPhase === "retrying"
                          ? `Retrying (attempt ${transferStatus.attempt ?? 1})`
                          : "Downloading"
                    : transferStatus.current != null && transferStatus.total != null && transferStatus.total > 1
                      ? `${transferStatus.current}/${transferStatus.total}: Uploading`
                      : "Uploading"}{" "}
                  {transferStatus.fileName}…
                  {downloadPercent !== null ? ` ${Math.floor(downloadPercent)}%` : ""}
                </span>
                {transferStatus.type === "download" && (downloadProgressDetails || transferStatus.cancelError) ? (
                  <span
                    className={transferStatus.cancelError ? "fileExplorerTransferMeta fileExplorerTransferError" : "fileExplorerTransferMeta"}
                    role={transferStatus.cancelError ? "alert" : undefined}
                  >
                    {transferStatus.cancelError ?? downloadProgressDetails}
                  </span>
                ) : null}
              </span>
              {transferStatus.type === "download" && (
                <button
                  type="button"
                  className="fileExplorerTransferCancel"
                  disabled={transferStatus.cancelRequested}
                  onClick={() => void cancelDownload()}
                >
                  {transferStatus.cancelRequested ? "Cancelling…" : "Cancel"}
                </button>
              )}
            </>
          )}
          {transferStatus.phase === "success" && (
            <span
              className="fileExplorerTransferText fileExplorerTransferSuccess"
              title={transferStatus.type === "download" ? transferStatus.localPath : undefined}
            >
              {transferStatus.type === "download" ? "\u2193" : "\u2191"}{" "}
              {transferStatus.total != null && transferStatus.total > 1
                ? `${transferStatus.type === "download" ? "Downloaded" : "Uploaded"} ${transferStatus.total} files`
                : `${transferStatus.type === "download" ? "Downloaded" : "Uploaded"} ${transferStatus.fileName}`}
            </span>
          )}
          {transferStatus.phase === "error" && (
            <>
              <span className="fileExplorerTransferText fileExplorerTransferError">
                {transferStatus.type === "download" ? "Download" : "Upload"} failed: {transferStatus.error}
              </span>
              <button
                type="button"
                className="fileExplorerTransferDismiss"
                onClick={() => setTransferStatus(null)}
                aria-label="Dismiss"
              >
                <Icon name="close" size={12} />
              </button>
            </>
          )}
          {transferStatus.phase === "cancelled" && (
            <>
              <span className="fileExplorerTransferText">↓ Download cancelled: {transferStatus.fileName}</span>
              <button
                type="button"
                className="fileExplorerTransferDismiss"
                onClick={() => setTransferStatus(null)}
                aria-label="Dismiss"
              >
                <Icon name="close" size={12} />
              </button>
            </>
          )}
        </div>
      )}
    </aside>
  );
}
