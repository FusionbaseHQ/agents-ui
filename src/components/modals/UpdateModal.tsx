import React from "react";
import { Modal } from "../../ui";

export type UpdateCheckState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "upToDate"; latestVersion: string; releaseUrl: string }
  | { status: "updateAvailable"; latestVersion: string; releaseUrl: string }
  | { status: "error"; message: string };

type UpdateModalProps = {
  isOpen: boolean;
  appName: string;
  currentVersion: string | null;
  updateSourceLabel: string | null;
  checkUrl: string | null;
  fallbackReleaseUrl: string | null;
  state: UpdateCheckState;
  onClose: () => void;
  onCheck: () => void;
  onOpenRelease: (url: string) => void;
};

export function UpdateModal({
  isOpen,
  appName,
  currentVersion,
  updateSourceLabel,
  checkUrl,
  fallbackReleaseUrl,
  state,
  onClose,
  onCheck,
  onOpenRelease,
}: UpdateModalProps) {
  if (!isOpen) return null;

  const isChecking = state.status === "checking";
  const releaseUrlFromState =
    state.status === "upToDate" || state.status === "updateAvailable" ? state.releaseUrl : null;
  const releaseUrl = releaseUrlFromState ?? fallbackReleaseUrl;

  return (
    <Modal
      title="Updates"
      className="updatesModal"
      onClose={onClose}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          {releaseUrl ? (
            <button
              type="button"
              className={state.status === "updateAvailable" ? "btn btnPrimary" : "btn"}
              onClick={() => onOpenRelease(releaseUrl)}
            >
              Open release
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onCheck} disabled={isChecking}>
            {isChecking ? "Checking…" : "Check now"}
          </button>
        </>
      }
    >
      <strong>{appName} {currentVersion && ("v" + currentVersion)}</strong>
      <div role="status" className={state.status === "error" ? "hint hintError" : "hint"}>
        {state.status === "idle" && "Check GitHub Releases for a newer version."}
        {state.status === "checking" && "Checking GitHub Releases…"}
        {state.status === "upToDate" && "You’re up to date."}
        {state.status === "updateAvailable" && (state.latestVersion + " is available. Open the release in your browser to download the installer.")}
        {state.status === "error" && state.message}
      </div>
      {updateSourceLabel && (
        <details className="hint">
          <summary>GitHub Releases · {updateSourceLabel}</summary>
          {checkUrl && <div>Checks <code>{checkUrl}</code></div>}
          {releaseUrl && <div>Opens <code>{releaseUrl}</code></div>}
        </details>
      )}
    </Modal>
  );
}
