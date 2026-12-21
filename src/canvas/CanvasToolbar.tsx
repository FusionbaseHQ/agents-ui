import React, { useCallback, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { Menu, Modal, type MenuEntry } from "../ui";
import { isPanel, widgets, widgetTypes } from "./widgetRegistry";
import { origin, type CanvasView } from "./projectCanvas";
import type { useProjectCanvas } from "./useProjectCanvas";

type Props = NonNullable<ReturnType<typeof useProjectCanvas>["toolbar"]>;
type Edit = "New Canvas" | "Rename Canvas" | "Duplicate Canvas" | "Delete Canvas";

export function CanvasToolbar({ canvas, view, update, arrange, showAll, zoom, fit, zoomRef, windows, toggle, maximized, add, context, setContext, filesAvailable, bindings, close }: Props) {
  const [menu, setMenu] = useState<{ kind: "views" | "windows" | "add"; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => { setMenu(null); setContext(null); }, [setContext]);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [name, setName] = useState("");
  const open = (kind: NonNullable<typeof menu>["kind"]) => (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ kind, x: rect.left, y: rect.bottom + 5 });
  };
  function begin(action: Edit) {
    setName(action === "Rename Canvas" ? view.name : action === "Duplicate Canvas" ? view.name + " copy" : "");
    setEdit(action);
  }
  const duplicate = canvas.canvases.some((v) => (edit !== "Rename Canvas" || v !== view) &&
    v.name.toLowerCase() === name.trim().toLowerCase());
  const deleting = edit === "Delete Canvas";
  function submit() {
    if (deleting) {
      if (canvas.canvases.length < 2) return;
      update((state) => {
        const canvases = state.canvases.filter((v) => v.id !== view.id);
        return { ...state, canvases, activeCanvasId: canvases[0].id };
      });
    } else {
      if (!name.trim() || duplicate) return;
      if (edit === "Rename Canvas") {
        update((state) => ({ ...state, canvases: state.canvases.map((v) => v.id === view.id ? { ...v, name: name.trim() } : v) }));
      } else {
        const id = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const next: CanvasView = edit === "Duplicate Canvas"
          ? { ...view, id, name: name.trim(), camera: { ...view.camera }, items: view.items.map((i) => ({ ...i })) }
          : { id, name: name.trim(), camera: origin, items: [] };
        update((state) => ({ ...state, activeCanvasId: id, canvases: [...state.canvases, next] }));
      }
    }
    setEdit(null);
  }
  const visible = windows.filter((w) => w.shown);
  const outside = visible.filter((w) => w.outside).length;
  const binding = context?.itemId ? bindings.get(context.itemId) : undefined;
  const items: MenuEntry[] = binding ? [
    { type: "label", label: "Window actions" },
    ...(binding.focusCluster ? [{ label: "Focus Cluster", onSelect: binding.focusCluster }] : []),
    ...(binding.toggleLinked ? [{ label: binding.item.linkedHidden ? "Show linked" : "Hide linked", onSelect: binding.toggleLinked }] : []),
    { label: "Hide window", onSelect: () => toggle(binding.item) },
    ...(binding.item.parentId ? [{ label: "Unlink", onSelect: () => binding.link() }] : []),
    ...(isPanel(binding.item) && binding.item.type !== "file" && !binding.item.content ? [{ label: "Close window", onSelect: () => close(binding.item) }] : []),
    { type: "separator" },
    { type: "label", label: "Link to…" },
    ...windows.filter((w) => w.shown && binding.canLink(w.item.itemId)).map(({ item, resource }) => ({
      label: resource.label, icon: <Icon name={widgets[item.type].icon} />,
      active: item.itemId === binding.item.parentId, onSelect: () => binding.link(item.itemId),
    })),
  ] : menu?.kind === "views" ? [
    { type: "label", label: "Project canvases" },
    ...canvas.canvases.map((v) => ({
      label: v.name, active: v === view, hint: v === view ? "✓" : undefined,
      onSelect: () => update((s) => ({ ...s, activeCanvasId: v.id })),
    })),
    { type: "separator" },
    { label: "New Canvas", icon: <Icon name="plus" />, onSelect: () => begin("New Canvas") },
    { label: "Rename Canvas", onSelect: () => begin("Rename Canvas") },
    { label: "Duplicate Canvas", onSelect: () => begin("Duplicate Canvas") },
    { label: "Delete Canvas", danger: true, disabled: canvas.canvases.length === 1, onSelect: () => begin("Delete Canvas") },
  ] : menu?.kind === "windows" ? [
    { type: "label", label: "Visible on this canvas" },
    ...windows.map(({ item, resource, outside, shown }) => ({
      icon: <Icon name={widgets[item.type].icon} size={16} />,
      label: resource.label,
      hint: shown ? outside ? "Off screen · ✓" : "✓" : item.minimized ? "Minimized" : item.visible ? "With parent" : "Hidden",
      onSelect: () => toggle(item),
    })),
    { type: "separator" },
    { label: "Show all windows", disabled: visible.length === windows.length, onSelect: showAll },
    { label: "Tile visible windows", disabled: !visible.length, onSelect: () => arrange(false) },
    { label: "Show all and reset layout", disabled: !windows.length, onSelect: () => arrange(true) },
  ] : [
    ...widgetTypes.map((type) => ({
      label: widgets[type].label, icon: <Icon name={widgets[type].icon} />,
      disabled: (type === "file-tree" || type === "file") && !filesAvailable,
      onSelect: () => add(type, context?.point),
    })),
    { type: "separator" },
    { label: "New Canvas", icon: <Icon name="layers" />, onSelect: () => begin("New Canvas") },
  ];
  return (
    <div className="canvasToolbar" role="group" aria-label="Project canvas">
      <button className="canvasName" onClick={open("views")} aria-haspopup="menu" aria-expanded={menu?.kind === "views"}
        aria-label={view.name} title="Switch or manage canvases">
        <Icon name="layers" size={16} /><span>{view.name}</span><Icon name="chevron-down" size={12} />
      </button>
      <button title="Add a window or canvas" aria-label="Add to canvas" onClick={open("add")} aria-haspopup="menu" aria-expanded={menu?.kind === "add"}>
        <Icon name="plus" size={17} />
      </button>
      <button title={`Show or hide windows · ${visible.length} of ${windows.length} visible`} aria-haspopup="menu" onClick={open("windows")} aria-label="Windows" aria-expanded={menu?.kind === "windows"}>
        <Icon name="eye" size={17} /><span className="canvasOptional">Windows</span>
        <span className="canvasWindowCount">{visible.length}/{windows.length}</span>
      </button>
      <div className="canvasSpacer" />
      <button className="canvasTile" title="Auto-Tile visible windows at 100%" aria-label="Auto-Tile" disabled={!visible.length} onClick={() => arrange(false)}>
        <Icon name="panel" size={16} /><span className="canvasOptional">Auto-Tile</span>
      </button>
      <div className="canvasZoom">
        <button aria-label="Zoom out" title="Zoom out" disabled={!!maximized} onClick={() => zoom(1 / 1.2)}>−</button>
        <button title="Reset zoom to 100%" aria-label="Reset zoom" ref={zoomRef} disabled={!!maximized} onClick={() => zoom(0)}>
          {maximized ? "100%" : Math.round(view.camera.zoom * 100) + "%"}
        </button>
        <button aria-label="Zoom in" title="Zoom in" disabled={!!maximized} onClick={() => zoom(1.2)}>+</button>
      </div>
      <button title="Fit All Windows · Drag or scroll the background to pan · Cmd/Ctrl + scroll to zoom"
        aria-label="Fit All Windows" disabled={!visible.length} onClick={fit}>
        <Icon name="maximize" size={16} /><span className="canvasOptional">Fit All</span>
        {outside > 0 && !maximized && <span className="canvasOutside" title={`${outside} off screen`}>{outside}</span>}
      </button>
      {(context || menu) && <Menu label={menu?.kind === "windows" ? "Windows" : "Canvas actions"}
        items={items} anchor={context?.anchor ?? menu!} onClose={closeMenu} minWidth={216} />}
      {edit && createPortal(
        <Modal title={edit} onClose={() => setEdit(null)} className="canvasDialog" actions={<>
          <button type="button" className="btn" onClick={() => setEdit(null)}>Cancel</button>
          <button type="submit" form="canvasEdit" className={deleting ? "btn btnDanger" : "btn btnPrimary"}
            disabled={!deleting && (!name.trim() || duplicate)}>{deleting ? "Delete" : edit === "Rename Canvas" ? "Save" : "Create"}</button>
        </>}>
          <form id="canvasEdit" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            {deleting ? <p>Delete “{view.name}”? Its notes, file windows and unsaved edits will be removed. Sessions will keep running.</p> : (
              <label className="field">Canvas name
                <input className="input" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)}
                  onFocus={(e) => e.target.select()} placeholder="Debug Layout" />
                {duplicate && <span role="alert">This project already has a canvas with that name.</span>}
              </label>
            )}
          </form>
        </Modal>, document.body)}
    </div>
  );
}
