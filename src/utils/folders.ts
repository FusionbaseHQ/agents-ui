import { invoke } from "@tauri-apps/api/core";
import type { FileExplorerPersistedEntry } from "../components/FileExplorerPanel";

// Both providers use literal POSIX paths. Mirror normalize_posix_path on SSH.
// In particular, whitespace and backslashes are legal parts of a filename.
export function absoluteFolder(path: string): string {
  if (!path.startsWith("/") || path.includes("\0")) throw new Error("Enter an absolute path.");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return "/" + parts.join("/");
}

export function folderRequest(input: string, root: string): string {
  if (!input || input.includes("\0")) throw new Error("Enter a folder path.");
  if (input === "~" || input.startsWith("~/")) return input.replace(/^~\/+/, "~/");
  if (input.startsWith("~")) throw new Error("Use ~ for your home or enter an absolute path.");
  if (input.startsWith("/")) return absoluteFolder(input);
  if (!root) throw new Error("Use ~ or an absolute path while connecting.");
  return absoluteFolder(root + "/" + input);
}

// Do not walk the ancestors to validate a path. A user may be allowed to
// traverse a parent directory but not list its contents.
export async function listSshFolder(target: string, request: string, background: boolean, current: () => boolean) {
  const path = request.startsWith("/") ? absoluteFolder(request)
    : absoluteFolder(await invoke<string>("ssh_default_root", { target, path: request }));
  if (!current()) return null;
  const entries = await invoke<FileExplorerPersistedEntry[]>("ssh_list_fs_entries", {
    target, root: path, path, background,
  });
  return current() ? { path, entries } : null;
}

type FolderListing = { path: string; entries: FileExplorerPersistedEntry[] };

export async function openFolder(target: string | null, request: string, current: () => boolean) {
  if (target !== null) return listSshFolder(target, request, false, current);
  const listing = await invoke<FolderListing>("open_local_folder", { path: request });
  return current() ? listing : null;
}

export async function folderNames(target: string | null, parent: string, current: () => boolean) {
  if (target !== null) {
    const listing = await listSshFolder(target, parent, true, current);
    return listing?.entries.filter((entry) => entry.isDir).map((entry) => entry.name) ?? [];
  }
  // Use the bounded folder picker for completion. Avoid stat-ing every file
  // in large directories or on network volumes while the user is typing.
  const listing = await invoke<{ entries: { name: string }[] }>("list_directories", { path: parent });
  return current() ? listing.entries.map((entry) => entry.name) : [];
}

export function folderCompletion(input: string, root: string) {
  const value = input === "~" ? "~/" : input;
  const slash = value.lastIndexOf("/");
  const prefix = value.slice(0, slash + 1);
  return { parent: folderRequest(prefix || ".", root), prefix, partial: value.slice(slash + 1) };
}

export function matchingFolders(names: string[], prefix: string, partial: string): string[] {
  return names.filter((name) => name.startsWith(partial) && (!name.startsWith(".") || partial.startsWith(".")))
    .slice(0, 10).map((name) => prefix + name + "/");
}

export function folderCrumbs(root: string) {
  if (!root) return [];
  let path = "";
  return [{ name: "/", path: "/" }, ...root.split("/").filter(Boolean).map((name) => {
    path += "/" + name;
    return { name, path };
  })];
}

export type FolderPlaces = { pins: string[]; recent: string[] };

export const localPlacesKey = "agents-ui-local-places-v1";

export function sshPlacesKey(target: string | null, user: string | null): string | null {
  return target && user ? "agents-ui-ssh-places-v1:" + JSON.stringify([target, user]) : null;
}

export function parsePlaces(raw: string | null): FolderPlaces {
  function paths(list: unknown): string[] {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.filter((path): path is string =>
      typeof path === "string" && path.startsWith("/") && !path.includes("\0") && absoluteFolder(path) === path))];
  }
  try {
    const saved = JSON.parse(raw || "{}");
    return { pins: paths(saved.pins), recent: paths(saved.recent).slice(0, 6) };
  } catch {
    return { pins: [], recent: [] };
  }
}

export function visitFolder(places: FolderPlaces, path: string): FolderPlaces {
  // The current location is hidden from the menu, leaving five past locations.
  return { ...places, recent: [...new Set([path, ...places.recent])].slice(0, 6) };
}

// Never broaden a file operation to "/" simply because the user navigated
// elsewhere. The backend still checks the path against this tab's original root.
export function tabFileRoot(path: string, saved: unknown, current: string): string {
  if (typeof saved === "string" && saved.startsWith("/") && !saved.includes("\0") &&
      path.startsWith("/") && !path.includes("\0") && absoluteFolder(saved) === saved &&
      absoluteFolder(path).startsWith(saved === "/" ? "/" : saved + "/")) return saved;
  return current;
}
