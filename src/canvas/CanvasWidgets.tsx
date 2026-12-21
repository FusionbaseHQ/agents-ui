import React, { useState } from "react";
import { createPortal } from "react-dom";
import { PanelErrorBoundary } from "../ErrorBoundary";
import { FileExplorerPanel } from "../components/FileExplorerPanel";
import { Icon } from "../components/Icon";
import { ConfirmActionModal } from "../components/modals/ConfirmActionModal";
import type { CodeEditorPanelHandle } from "../components/CodeEditorPanel";
import type { TerminalPaneSession } from "../components/TerminalPane";
import type { TerminalRegistry } from "../SessionTerminal";
import { shellEscapeDroppedPath } from "../terminalFileDrop";
import { showToast } from "../ui";
import { BrowserWidget } from "./BrowserWidget";
import { CanvasWindow, type WindowBinding } from "./CanvasWindow";
import { NoteWidget } from "./NoteWidget";
import { companion } from "./clusters";
import { draftKeyFor } from "./fileEvents";
import type { CanvasProps, useProjectCanvas } from "./useProjectCanvas";
import { isPanel, widgets, type PanelType, type WidgetSettings } from "./widgetRegistry";

type Props = Pick<CanvasProps, "openBrowserTab"> & {
  world: ReturnType<typeof useProjectCanvas>;
  registry: React.MutableRefObject<TerminalRegistry>;
  sessions: TerminalPaneSession[];
  files?: CanvasProps["canvasFiles"];
};

export type WidgetProps = Pick<Props, "files" | "openBrowserTab"> & {
  binding: WindowBinding;
  viewKey: string;
  close: () => void;
  patch: (settings: WidgetSettings) => void;
  terminal?: { name: string; paste: (text: string) => void };
};

function TreeWidget({ binding, files, patch, terminal }: WidgetProps) {
  const { rootPath, sshTarget, selectedPath } = binding.item;
  if (!files || !rootPath || sshTarget !== files.sshTarget) {
    return <div className="canvasWidgetHint">Select the original {sshTarget || "local"} workspace to browse this folder.</div>;
  }
  return <FileExplorerPanel isOpen provider={sshTarget ? "ssh" : "local"} sshTarget={sshTarget}
    sshConnectionState={files.connection} rootDir={rootPath} activeFilePath={files.activeFile ?? selectedPath ?? null}
    onSelectFile={(path, mode) => { patch({ selectedPath: path }); files.open(rootPath, path, mode); }}
    onPinToCanvas={files.pin} onPathRenamed={files.rename} onPathDeleted={files.remove}
    hasUnsavedChanges={files.hasUnsavedChanges}
    onClose={binding.minimize} canvasTool={{
      terminal: terminal?.name,
      insert: (path, action) => {
        const escaped = shellEscapeDroppedPath(path);
        terminal?.paste(action === "cd" ? "cd " + escaped : action === "editor" ? '${EDITOR:-vi} ' + escaped : escaped + " ");
      },
    }} />;
}

const FilePanel = React.lazy(() => import("../components/CodeEditorPanel"));
const ignoreActivePath = () => {};

function FileWidget({ binding, files, viewKey, close }: WidgetProps) {
  const { itemId, filePath, fileMode, rootPath, sshTarget } = binding.item;
  const draftKey = draftKeyFor(viewKey, itemId);
  const request = React.useMemo(() => filePath ? { path: filePath, mode: fileMode, nonce: 1 } : null,
    [filePath, fileMode]);
  const editors = files?.editors;
  const register = React.useCallback((panel: CodeEditorPanelHandle | null) => {
    if (panel) editors?.set(itemId, panel);
    else editors?.delete(itemId);
  }, [editors, itemId]);
  if (!files || !filePath || !rootPath || sshTarget !== files.sshTarget) {
    return <div className="canvasWidgetHint">Select the original {sshTarget || "local"} workspace to open this file.</div>;
  }
  const draft = files.drafts.get(draftKey);
  return <React.Suspense fallback={<div className="empty">Opening file…</div>}>
    <FilePanel canvasFile ref={register} provider={sshTarget ? "ssh" : "local"} sshTarget={sshTarget}
      editorTheme={files.theme} rootDir={rootPath} openFileRequest={draft ? null : request}
      persistedState={draft ?? null} fsEvent={files.fsEvent} onActiveFilePathChange={ignoreActivePath} onCloseEditor={close}
      onPersistState={(state) => {
        // Preserve edits across view/project switches in memory only. Saved
        // layouts reference files by path and never serialize file contents.
        if (state.tabs.some((tab) => tab.dirty)) files.drafts.set(draftKey, state);
        else files.drafts.delete(draftKey);
      }} />
  </React.Suspense>;
}

const panels: Record<PanelType, React.ComponentType<WidgetProps>> = {
  "file-tree": TreeWidget, file: FileWidget, browser: BrowserWidget, note: NoteWidget,
};

export function CanvasWidgets({ world, sessions, registry, files, openBrowserTab }: Props) {
  const [deleting, setDeleting] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; text: string } | null>(null);
  const target = world.live.find((i) => i.itemId === deleting);
  function paste(id: string, text: string, confirmed = false) {
    const linked = world.live.find((i) => i.itemId === id);
    const sessionId = world.byKey.get(id)?.sessionId;
    const session = sessions.find((row) => row.id === sessionId);
    const term = session && registry.current.get(session.id)?.term;
    if (!linked || !term || !session || session.exited || session.closing || term.options.disableStdin ||
        (session.connectionState && session.connectionState !== "connected")) {
      showToast({ tone: "warning", message: "Reconnect the linked terminal before sending text." });
      return;
    }
    if (!text || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
      showToast({ tone: "warning", message: "Remove control characters before pasting." });
      return;
    }
    // Plain shells may interpret line breaks as commands even without Enter.
    if (!confirmed && /[\r\n]/.test(text) && !term.modes.bracketedPasteMode) {
      setPending({ id, text });
      return;
    }
    world.activate(linked, true);
    term.paste(text);
    requestAnimationFrame(() => { if (term.element?.isConnected) term.focus(); });
  }
  return <>
    {world.live.filter(isPanel).map((item) => {
      const binding = world.bindings.get(item.itemId)!;
      const Panel = panels[item.type];
      const label = widgets[item.type].title(item);
      const linked = companion(world.live, item.itemId, "terminal");
      const name = linked && world.byKey.get(linked.itemId)?.label;
      const terminal = linked && name ? { name, paste: (text: string) => paste(linked.itemId, text) } : undefined;
      const close = () => world.toolbar?.close(item);
      function requestClose() {
        if (item.type === "file" && files?.editors.get(item.itemId)?.closeActiveTab()) return;
        if (item.content || (item.type === "file" && files?.drafts.has(draftKeyFor(world.key, item.itemId)))) setDeleting(item.itemId);
        else close();
      }
      return <CanvasWindow key={item.itemId} world={binding} label={label} active={binding.shown}
        hidden={!binding.shown} onFocusViewer={binding.focus}
        title={<><Icon name={widgets[item.type].icon} /><span className="canvasTerminalName"
          title={item.filePath ?? item.rootPath ?? item.url ?? label}>{label}</span></>}
        controls={<button type="button" className="iconBtn canvasCloseWidget" title="Close window" aria-label="Close window"
          onClick={requestClose}><Icon name="close" /></button>}>
        <div className={`canvasWidget canvasWidget-${item.type}`}>
          <PanelErrorBoundary label={label}>
            <Panel binding={binding} viewKey={world.key} close={close} patch={(settings) => world.patch(item, settings)}
              terminal={terminal} files={files} openBrowserTab={openBrowserTab} />
          </PanelErrorBoundary>
        </div>
      </CanvasWindow>;
    })}
    {pending && createPortal(<ConfirmActionModal isOpen title="Paste multiple lines?"
      message={`${world.byKey.get(pending.id)?.label ?? "The terminal"} may run these lines immediately because bracketed paste is off.`}
      confirmLabel="Paste" onClose={() => setPending(null)}
      onConfirm={() => { paste(pending.id, pending.text, true); setPending(null); }} />, document.body)}
    {target && createPortal(<ConfirmActionModal isOpen title={target.type === "file" ? "Discard unsaved edits?" : "Delete note?"}
      message={target.type === "file" ? "Closing this file will discard the edits held in this canvas. Switch back to its workspace to save them." :
        "This removes the note from this canvas. Linked windows will stay in place."}
      confirmDanger confirmLabel={target.type === "file" ? "Discard edits" : "Delete note"} onClose={() => setDeleting(null)}
      onConfirm={() => { world.toolbar?.close(target); setDeleting(null); }} />, document.body)}
  </>;
}
