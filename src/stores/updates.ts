// Updates domain store (App.tsx decomposition, tranche 2): app info (name,
// version, homepage) and the GitHub-release update check. Same module-store
// pattern as stores/shells.ts.
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { UpdateCheckState } from "../components/modals/UpdateModal";

export type AppInfo = { name: string; version: string; homepage?: string | null };

/** The app's GitHub repo. bundle.homepage overrides it when set (e.g. forks). */
const DEFAULT_REPO = { owner: "FusionbaseHQ", repo: "agents-ui" };

type UpdatesState = {
  appInfo: AppInfo | null;
  updateCheckState: UpdateCheckState;
};

let state: UpdatesState = {
  appInfo: null,
  updateCheckState: { status: "idle" },
};

const listeners = new Set<() => void>();

function setState(partial: Partial<UpdatesState>) {
  state = { ...state, ...partial };
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): UpdatesState {
  return state;
}

/** React subscription to the updates domain. */
export function useUpdatesStore(): UpdatesState {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function parseGithubRepo(value: string | null | undefined): { owner: string; repo: string } | null {
  const raw = value?.trim();
  if (!raw) return null;
  let parts = raw.replace(/\/$/, "").split("/");
  if (raw.includes("://")) {
    try {
      const url = new URL(raw);
      if (url.origin !== "https://github.com" || url.username || url.password) return null;
      parts = url.pathname.slice(1).split("/", 2);
    } catch {
      return null;
    }
  }
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  const repo = name.replace(/\.git$/i, "");
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(owner) || !/^[a-z0-9_.-]+$/i.test(repo) || /^\.+$/.test(repo)) return null;
  return { owner, repo };
}

export function updateSource(homepage: AppInfo["homepage"]) {
  const { owner, repo } = parseGithubRepo(homepage) ?? DEFAULT_REPO;
  const label = owner + "/" + repo;
  return {
    label,
    apiUrl: "https://api.github.com/repos/" + label + "/releases/latest",
    releaseUrl: "https://github.com/" + label + "/releases/latest",
  };
}

// The public channel only offers stable tags. Internal -build.N and release
// candidates must never trigger an upgrade to an unverified version string.
function parseVersion(input: string) {
  const match = input.trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9a-z-]+(?:\.[0-9a-z-]+)*)?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i);
  if (!match) return null;
  const parts = match.slice(1, 4).map(Number);
  return parts.every(Number.isSafeInteger) ? { parts, prerelease: Boolean(match[4]) } : null;
}

let infoRequest: Promise<AppInfo | null> | null = null;
let releaseRequest: Promise<UpdateCheckState> | null = null;

export async function fetchAppInfo(): Promise<AppInfo | null> {
  if (state.appInfo) return state.appInfo;
  if (!infoRequest) {
    infoRequest = invoke<AppInfo>("get_app_info")
      .then(info => {
        setState({ appInfo: info });
        return info;
      })
      .catch(() => null)
      .finally(() => { infoRequest = null; });
  }
  return infoRequest;
}

async function fetchRelease(): Promise<UpdateCheckState> {
  const info = await fetchAppInfo();
  if (!info) return { status: "error", message: "Unable to read the installed version." };
  const { apiUrl, releaseUrl } = updateSource(info.homepage);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(apiUrl, {
      signal: controller.signal,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!response.ok) {
      return { status: "error", message: "GitHub returned HTTP " + response.status + ". Try again later." };
    }
    const data = await response.json();
    const tag = typeof data?.tag_name === "string" ? data.tag_name.trim() : "";
    const latest = parseVersion(tag);
    const current = parseVersion(info.version);
    if (!latest || latest.prerelease || data.draft || data.prerelease || !current) {
      return { status: "error", message: "Could not compare versions. Open the release page to check manually." };
    }
    const i = latest.parts.findIndex((value, index) => value !== current.parts[index]);
    const newer = i < 0 ? current.prerelease : latest.parts[i] > current.parts[i];
    return { status: newer ? "updateAvailable" : "upToDate", latestVersion: tag, releaseUrl };
  } catch {
    return { status: "error", message: controller.signal.aborted
      ? "The update check timed out. Try again later."
      : "Could not check GitHub Releases. Check your connection and try again." };
  } finally {
    clearTimeout(timeout);
  }
}

// A manual check can join the delayed startup check without starting a second
// request or letting a slow response overwrite a more recent result.
function queryLatestRelease() {
  if (!releaseRequest) releaseRequest = fetchRelease().finally(() => { releaseRequest = null; });
  return releaseRequest;
}

/** Explicit check (Updates dialog / ⌘K): shows progress and surfaces errors. */
export async function checkForUpdates(): Promise<void> {
  setState({ updateCheckState: { status: "checking" } });
  setState({ updateCheckState: await queryLatestRelease() });
}

/**
 * Background check (startup + periodic): commits only definitive results —
 * errors (offline, rate limit) neither surface nor clobber existing state,
 * and no transient "checking" state flashes through the UI.
 */
export async function checkForUpdatesSilently(): Promise<UpdateCheckState> {
  const result = await queryLatestRelease();
  if (result.status === "updateAvailable" || result.status === "upToDate") {
    setState({ updateCheckState: result });
  }
  return result;
}
