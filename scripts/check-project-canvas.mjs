#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: 'export * from "./sidebar"; export * from "./clusters"; export * from "./widgetRegistry"; export * from "./terminalSizing"; export * from "./projectCanvas"; export * from "./canvasStorage"; export * from "./windowGeometry"; export * from "./fileEvents";',
    resolveDir: fileURLToPath(new URL("../src/canvas/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", tsconfigRaw: {},
});
const {
  addItem, changeRect, companion, descendants, link, nearestDock, visibility, repairLinks, previewUrl,
  terminalFontSize, projectRect, projectChrome, defaultCanvas, targetKey, isShown, reconcile, tile, raise, editView, removeTarget,
  fitAll, zoomAt, offScreen, dragRect, dragDisplay, resizeEdges,
  parseCanvas, cacheCanvas, dropCanvasCache, loadCanvas, openPanel, sidebarWindows, setVisibility, activeCanvasFile,
  canvasViewKey, draftKeyFor, hasUnsavedEditors, updateEditorPaths, updateCanvasPaths, visitCanvasFiles, withinPath,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const laptop = { width: 760, height: 480 };
const external = { width: 3840, height: 2160 };
const shell = { type: "terminal", targetId: "stable", sessionId: "pty1", label: "Logs" };
const mac = { type: "vnc-display", targetId: "mac", sessionId: "rfb", aspect: 16 / 9 };
const resources = [shell, { ...mac, displayIndex: 0 }, { ...mac, displayIndex: 1 }];
const initial = defaultCanvas().canvases[0];

test("off-screen recovery uses the painted edges at fractional zoom and only changes the camera", () => {
  const frame = { x: 1001, y: 501, width: 650, height: 340 };
  const camera = { zoom: 0.5, panX: 259, panY: 0 };
  // The unrounded left edge is 759.5, but the window starts at 760px.
  assert.equal(offScreen(camera, laptop, frame), true);
  assert.equal(offScreen({ ...camera, panX: 258 }, laptop, frame), false);
  assert.equal(offScreen({ ...camera, panX: -826.2 }, laptop, frame), true);
  assert.equal(offScreen({ ...camera, panX: -825.2 }, laptop, frame), false);
  const frames = [frame, { ...frame, x: -3400, y: 1500 }];
  const before = structuredClone(frames);
  const next = fitAll(laptop, frames);
  assert.ok(frames.every(item => !offScreen(next, laptop, item)));
  assert.deepEqual(frames, before);
});

test("world geometry survives monitor changes, progressive startup and replacement runtime IDs", () => {
  const view = tile(initial, resources, external);
  view.items[0].x = -4912;
  view.items[2].y = 3418;
  const snapshot = structuredClone(view);
  for (const size of [laptop, { width: 240, height: 128 }, external]) {
    assert.equal(reconcile(view, [], size), view);
    assert.equal(reconcile(view, [shell], size), view);
    assert.equal(reconcile(view, resources.map((r) => ({ ...r, sessionId: r.sessionId + "-new" })), size), view);
    const camera = fitAll(size, view.items);
    for (const item of view.items) {
      assert.equal(offScreen(camera, size, item), false);
      assert.ok(item.x * camera.zoom + camera.panX >= 19.99);
      assert.ok((item.x + item.width) * camera.zoom + camera.panX <= size.width - 19.99);
      assert.ok(item.y * camera.zoom + camera.panY >= 19.99);
      assert.ok((item.y + item.height) * camera.zoom + camera.panY <= size.height - 19.99);
    }
  }
  assert.deepEqual(view, snapshot);
});

test("zoom stays under the cursor and world resize keeps the opposite edge fixed", () => {
  const camera = { panX: -394.75, panY: 620, zoom: 0.6 };
  const zoomed = zoomAt(camera, 1.77, 322, 108);
  assert.ok(Math.abs((322 - zoomed.panX) / zoomed.zoom - (322 - camera.panX) / camera.zoom) < 1e-8);
  assert.ok(Math.abs((108 - zoomed.panY) / zoomed.zoom - (108 - camera.panY) / camera.zoom) < 1e-8);
  const start = { x: -3800, y: 2230, width: 642, height: 399 };
  assert.deepEqual(dragRect(null, start, "move", -350, 375), { ...start, x: -4150, y: 2605 });
  for (const edge of resizeEdges) {
    for (const rect of [dragRect(null, start, edge, 900, -380), dragDisplay(null, start, edge, 900, -380, 16 / 9)]) {
      assert.ok(rect.width >= 320);
      assert.equal(edge.includes("w") ? rect.x + rect.width : rect.x,
        edge.includes("w") ? start.x + start.width : start.x);
      assert.equal(edge.includes("n") ? rect.y + rect.height : rect.y,
        edge.includes("n") ? start.y + start.height : start.y);
    }
    const display = dragDisplay(null, start, edge, -80, 52, 16 / 9);
    assert.ok(Math.abs((display.width - 2) / (display.height - projectChrome) - 16 / 9) < 0.01);
  }
});

test("new resources use the current camera, hidden slots survive tiling and displays can return", () => {
  const original = tile(initial, resources.slice(0, 2), laptop);
  original.camera = { zoom: 0.8, panX: 4000, panY: -1200 };
  original.items[0].minimized = true;
  original.items[1].visible = false;
  const next = reconcile(original, resources, laptop);
  assert.equal(next.items.length, 3);
  assert.ok(!offScreen(next.camera, laptop, next.items[2]));
  assert.equal(next.items[2].itemId, targetKey(resources[2]));
  assert.equal(reconcile(next, resources.slice(0, 2), laptop), next);
  assert.equal(reconcile(next, resources, laptop), next);
  const arranged = tile(next, resources, laptop);
  assert.equal(arranged.items.filter(isShown).length, 1);
  assert.deepEqual(arranged.items.filter((i) => !isShown(i)), original.items);
  const restored = raise(arranged, targetKey(shell));
  assert.equal(restored.items.filter(isShown).length, 2);
  assert.equal(tile(restored, resources, laptop, true).items.filter(isShown).length, 3);
});

test("canvas edits stay independent and closing an entire machine removes every display", () => {
  const view = tile(initial, resources, laptop);
  const state = { ...defaultCanvas(), canvases: [view, { ...view, id: "debug" }] };
  const updated = editView(state, "debug", (c) => raise(c, targetKey(resources[2])));
  assert.equal(updated.canvases[0], view);
  assert.ok(updated.canvases[1].items[2].zIndex > view.items[0].zIndex);
  const closed = removeTarget(updated, mac.targetId);
  for (const c of closed.canvases) assert.deepEqual(c.items.map((i) => i.targetId), [shell.targetId]);
});

test("storage uses the latest valid snapshot per project and tolerates corrupt or later data", () => {
  const storage = new Map();
  globalThis.localStorage = { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key) };
  const debug = { ...tile(initial, resources, external), id: "debug", name: "Debug", camera: { panX: -230, panY: 44, zoom: 0.9 } };
  const state = { ...defaultCanvas(), enabled: true, canvases: [initial, debug], activeCanvasId: "debug", updatedAt: 20 };
  cacheCanvas("p", state);
  assert.equal(loadCanvas("other", null), undefined);
  const loaded = loadCanvas("p", { ...state, updatedAt: 10 });
  assert.equal(loaded.activeCanvasId, "debug");
  assert.deepEqual(loaded.canvases, state.canvases);
  assert.ok(!JSON.stringify(loaded).includes("sessionId"));
  assert.equal(loadCanvas("p", { ...state, updatedAt: 40 }).updatedAt, 40);
  assert.equal(parseCanvas({ ...state, schemaVersion: 3 }), undefined);
  const broken = structuredClone(state);
  broken.canvases[1].items.push(null, { ...debug.items[2], x: Infinity }, debug.items[1]);
  broken.canvases[1].camera.zoom = 0;
  assert.equal(parseCanvas(broken).canvases[1].items.length, 3);
  assert.equal(parseCanvas(broken).canvases[1].camera.zoom, 1);
  dropCanvasCache("p");
  assert.equal(storage.size, 0);
  globalThis.localStorage.getItem = () => "{";
  assert.deepEqual(loadCanvas("p", state).canvases, state.canvases);
});

test("Scale adapts to a readable grid while Reflow keeps a fixed font and honors offsets", () => {
  assert.equal(terminalFontSize(420, 230, 1, "scale", 0), 15);
  assert.ok(terminalFontSize(610, 340, 1, "scale", 0) > 15);
  for (const width of [930, 1200, 1536, 1920]) {
    const font = terminalFontSize(width, width * 0.55, 1, "scale", 0);
    const columns = width / (font * 0.6);
    assert.ok(columns > 84 && columns < 100);
    assert.equal(terminalFontSize(width, 600, 1, "reflow", 0), 15);
    assert.equal(terminalFontSize(width, 600, 1, "reflow", 2), 17);
    const enlarged = terminalFontSize(width * 2, width * 1.1, 2, "scale", 0);
    assert.ok(Math.abs(enlarged - 2 * font) <= 1);
  }
});

test("native projection keeps integer screen pixels and dragging never changes the fitted width", () => {
  for (const zoom of [0.35, 0.68, 1, 1.2, 1.85]) {
    const world = { x: -113, y: 233, width: 649, height: 407 };
    const screen = projectRect(world, zoom);
    const moved = projectRect({ ...world, x: -105, y: 196 }, zoom);
    assert.equal(moved.width, screen.width);
    assert.equal(moved.height, screen.height);
    for (const value of Object.values(screen)) assert.ok(Number.isInteger(value));
  }
});

test("Auto-Tile starts at 100%, retains text preferences and restores deliberate overview zoom", () => {
  const eight = Array.from({ length: 8 }, (_, i) => ({ ...shell, targetId: String(i) }));
  const view = tile(initial, eight, laptop);
  assert.equal(view.camera.zoom, 1);
  assert.equal(view.items[1].y - view.items[0].y - view.items[0].height, 16);
  view.items[1].terminalMode = "reflow";
  view.items[1].fontOffset = 3;
  const camera = fitAll(laptop, view.items);
  assert.ok(camera.zoom < 0.5);
  const state = { ...defaultCanvas(), canvases: [{ ...view, camera }] };
  const saved = parseCanvas(JSON.parse(JSON.stringify(state))).canvases[0];
  assert.deepEqual(saved.camera, camera);
  const tiled = tile(saved, eight, external);
  assert.equal(tiled.camera.zoom, 1);
  assert.equal(tiled.items[1].terminalMode, "reflow");
  assert.equal(tiled.items[1].fontOffset, 3);
  delete state.canvases[0].camera.overview;
  const legacy = parseCanvas(state).canvases[0];
  assert.equal(legacy.camera.zoom, 1);
  assert.deepEqual(legacy.items, view.items);
});

const parentId = targetKey(shell);
const noteId = "note:plan";
const treeId = "file-tree:src";
const browserId = "browser:web";

function workspace() {
  let view = tile(initial, resources, external);
  view = addItem(view, { type: "note", targetId: "plan" }, { x: -40, y: 1200 }, { content: "# Project\n- [x] save layout" });
  view = addItem(view, { type: "file-tree", targetId: "src" }, undefined, { rootPath: "/work/src" });
  view = addItem(view, { type: "browser", targetId: "web" }, undefined, { url: "http://localhost:3000/", viewport: "mobile" });
  for (const [child, parent] of [[noteId, parentId], [treeId, noteId], [browserId, parentId],
    [targetKey(resources[1]), treeId], [targetKey(resources[2]), parentId]]) view = link(view, child, parent);
  return view;
}

test("migrates v1, round-trips widget settings, and preserves links across tile and restart", () => {
  const view = tile(initial, resources, external);
  view.items[0].fontOffset = 2;
  const legacy = { ...defaultCanvas(), schemaVersion: 1, canvases: [view], splits: { mac: 2 } };
  const migrated = parseCanvas(JSON.parse(JSON.stringify(legacy)));
  assert.equal(migrated.schemaVersion, 2);
  assert.deepEqual(migrated.canvases, legacy.canvases);
  assert.deepEqual(migrated.splits, { mac: 2 });
  const rig = workspace();
  rig.items[3].linkMeta.dockedSide = "right";
  const restored = parseCanvas(JSON.parse(JSON.stringify({ ...migrated, canvases: [rig] }))).canvases[0];
  const next = tile(restored, [...resources, ...restored.items.slice(3)], laptop);
  for (const field of ["parentId", "content", "rootPath", "url", "viewport", "linkMeta"]) {
    assert.deepEqual(next.items.map((i) => i[field]), rig.items.map((i) => i[field]));
  }
  assert.equal(companion(next.items, treeId, "terminal").itemId, parentId);
  assert.equal(companion(next.items, parentId, "browser").itemId, browserId);
});

test("six windows move exactly together, child offsets and resize stay independent", () => {
  const rig = workspace();
  const move = (item, together) => changeRect(rig, item.itemId, { ...item, x: item.x - 31, y: item.y + 117 }, together);
  for (const [item, together] of [[rig.items[0], true], [rig.items[0], false], [rig.items[3], true]]) {
    const next = move(item, together);
    const group = together ? descendants(rig.items, item.itemId) : new Set([item.itemId]);
    for (const [index, before] of rig.items.entries()) {
      const after = next.items[index];
      if (!group.has(before.itemId)) assert.equal(after, before);
      else assert.deepEqual(after, { ...before, x: before.x - 31, y: before.y + 117 });
    }
  }
  rig.items[3].linkMeta.followMove = false;
  const moved = move(rig.items[0], true);
  assert.equal(moved.items[4], rig.items[4]);
  const resized = changeRect(rig, parentId, { ...rig.items[0], x: -100, width: 900 }, false);
  assert.deepEqual(resized.items.slice(1), rig.items.slice(1));
});

test("minimize cascades even through older links, preserving individually hidden children", () => {
  const rig = workspace();
  rig.items[0].minimized = true;
  rig.items[5].linkMeta.cascadeHide = false;
  rig.items[2].visible = false;
  assert.equal(visibility(rig.items).size, 0);
  const next = raise(rig, parentId);
  assert.equal(visibility(next.items).size, 5);
  assert.equal(next.items[2].visible, false);
  assert.equal(visibility(raise(rig, treeId).items).size, 5);
});

test("Hide linked, nested collapse and individual hides survive save and selective reveal", () => {
  let rig = setVisibility(workspace(), treeId, "toggle-linked");
  rig = setVisibility(rig, browserId, "hide");
  rig = setVisibility(rig, parentId, "toggle-linked");
  const saved = parseCanvas(JSON.parse(JSON.stringify({ ...defaultCanvas(), canvases: [rig] })));
  const collapsed = saved.canvases[0];
  assert.deepEqual([...visibility(collapsed.items)], [parentId]);
  const opened = setVisibility(collapsed, parentId, "toggle-linked");
  assert.deepEqual(visibility(opened.items), new Set([parentId, noteId, treeId, targetKey(resources[2])]));
  const hidden = setVisibility(opened, parentId, "hide");
  assert.equal(visibility(hidden.items).size, 0);
  const restored = raise(hidden, targetKey(resources[1]));
  assert.deepEqual(visibility(restored.items), new Set(rig.items.map(i => i.itemId).filter(id => id !== browserId)));
});

test("quit checks hidden editors while saved live tabs override their previous drafts", () => {
  const clean = { workspaceSnapshot: () => ({ tabs: [{ dirty: false }] }) };
  const dirty = { tabs: [{ dirty: true, path: "/test/file" }] };
  const view = canvasViewKey("alpha", "primary");
  const workspaces = { alpha: { codeEditorPersistedState: dirty } };
  const drafts = new Map([[draftKeyFor(view, "file:1"), dirty]]);
  const editors = new Map([["file:1", clean]]);
  const check = () => hasUnsavedEditors(workspaces, "alpha", clean, drafts, editors, view);
  assert.equal(check(), false);
  assert.equal(hasUnsavedEditors(workspaces, "alpha", null, drafts, editors, view), true);
  workspaces.beta = { codeEditorPersistedState: dirty };
  assert.equal(check(), true);
  delete workspaces.beta;
  const copy = draftKeyFor(canvasViewKey("alpha", "duplicate"), "file:1");
  drafts.set(copy, dirty);
  assert.equal(check(), true);
  drafts.delete(copy);
  assert.equal(check(), false);
  editors.clear();
  assert.equal(check(), true);
  drafts.clear();
  editors.set("file:2", { workspaceSnapshot: () => dirty });
  assert.equal(check(), true);
});

test("folder rename preserves linked windows, independent hidden layouts and SSH isolation", () => {
  const rootPath = "/test/ my folder ";
  const filePath = rootPath + "/foo.ts";
  let view = openPanel(initial, "one", "file", { rootPath, filePath });
  view = openPanel(view, "two", "file-tree", { rootPath, selectedPath: filePath });
  view = openPanel(view, "three", "file", { rootPath, filePath, sshTarget: "remote" });
  view = openPanel(view, "four", "file", { rootPath: "/test", filePath: rootPath + "extra/foo.ts" });
  view = link(view, view.items[1].itemId, view.items[0].itemId);
  const source = { ...defaultCanvas(), canvases: [view, { ...view, id: "other", name: "Other" }] };
  const rename = { type: "rename", from: rootPath, to: "/test/new", nonce: 7 };
  assert.equal(updateCanvasPaths(source, "other-host", rename), source);
  const result = updateCanvasPaths(source, undefined, rename);
  const keys = new Set();
  visitCanvasFiles("A", result, key => keys.add(key));
  visitCanvasFiles("B", result, key => keys.add(key));
  assert.equal(keys.size, 12);
  for (const { items } of result.canvases) {
    assert.equal(items[0].filePath, "/test/new/foo.ts");
    assert.equal(items[0].rootPath, "/test/new");
    assert.equal(items[1].selectedPath, items[0].filePath);
    assert.equal(items[1].rootPath, "/test/new");
    assert.equal(items[1].parentId, items[0].itemId);
    assert.equal(items[2], view.items[2]);
    assert.equal(items[3], view.items[3]);
  }
  assert.equal(source.canvases[0].items[0].filePath, filePath);
  const removed = updateCanvasPaths(result, undefined, { type: "delete", path: "/test/new/foo.ts", nonce: 8 });
  for (const { items } of removed.canvases) {
    assert.equal(items.length, 3);
    assert.equal(items[0].parentId, undefined);
    assert.equal(items[0].selectedPath, undefined);
  }
});

test("dormant editors keep unsaved text and the conflict check across path changes", () => {
  const path = "/work/abc/a.ts";
  assert.ok(withinPath(path, "/work/abc"));
  assert.ok(!withinPath(path, "/work/a"));
  const draft = { activePath: path, tabs: [
    { path, fileRoot: "/work/abc", dirty: true, content: "unsaved", loadedMtimeMs: 99 },
    { path: "browser://7", viewerKind: "browser", url: "http://localhost:3000" },
  ] };
  const next = updateEditorPaths(draft, { type: "rename", from: "/work/abc", to: "/new" });
  assert.equal(next.activePath, "/new/a.ts");
  assert.deepEqual(next.tabs[0], { ...draft.tabs[0], path: "/new/a.ts", fileRoot: "/new" });
  assert.equal(next.tabs[1], draft.tabs[1]);
  assert.equal(updateEditorPaths(next, { type: "delete", path: "/work/abc" }), next);
  const rest = updateEditorPaths(next, { type: "delete", path: "/new" });
  assert.equal(rest.activePath, "browser://7");
});

test("a model window keeps its chosen viewer and workspace boundary on restore", () => {
  const settings = { rootPath: "/work", filePath: "/work/models/rover.glb", fileMode: "model" };
  const view = openPanel(tile(initial, [shell], laptop), "robot", "file", settings);
  const state = parseCanvas({ ...defaultCanvas(), canvases: [view] });
  const model = state.canvases[0].items.find(item => item.type === "file");
  assert.equal(model.filePath, settings.filePath);
  assert.equal(model.fileMode, "model");
  assert.equal(model.rootPath, "/work");
});

test("opening a file reveals a single editable item and late displays keep it in front", () => {
  const settings = { rootPath: "/work", filePath: "/work/src/app.ts", fileMode: "text" };
  const first = openPanel(tile(initial, [shell], laptop), "abc", "file", settings);
  const file = first.items[1];
  const hidden = setVisibility(first, file.itemId, "hide");
  const reopened = openPanel(hidden, "def", "file", settings);
  assert.equal(reopened.items.length, 2);
  assert.ok(visibility(reopened.items).has(file.itemId));
  const view = reconcile(reopened, resources, external);
  const state = parseCanvas({ ...defaultCanvas(), canvases: [view] });
  const loaded = state.canvases[0].items.find(i => i.itemId === file.itemId);
  for (const [k,v] of Object.entries(settings)) assert.equal(loaded[k], v);
  assert.equal(loaded.content, undefined);
  assert.equal(activeCanvasFile(state), settings.filePath);
  assert.equal(activeCanvasFile(state, "other-host"), null);
  const sessions = [{ id: "pty1", persistId: "stable", name: "Logs" },
    { id: "rfb", persistId: "mac", name: "Mac", displayCount: 2 }];
  const sidebar = sidebarWindows(state, sessions);
  assert.equal(sidebar.front, file.itemId);
  assert.deepEqual(sidebar.rows.map(row => row.label), ["app.ts", "Mac — Display 1", "Mac — Display 2"]);
  assert.equal(sidebar.sessionRows.get("pty1").id, parentId);
  sessions[1].displayCount = 1;
  const single = sidebarWindows(state, sessions);
  assert.deepEqual(single.rows.map(row => row.id), [file.itemId]);
  assert.equal(single.sessionRows.get("rfb").id, targetKey(resources[1]));
  state.canvases.push({ ...hidden, id: "other" });
  state.activeCanvasId = "other";
  assert.equal(sidebarWindows(state, sessions).rows[0].shown, false);
  assert.equal(activeCanvasFile(state), null);
});

test("cycles are rejected on link, corrupted links repaired and parent removal is lossless", () => {
  const rig = workspace();
  assert.equal(link(rig, parentId, treeId), rig);
  assert.equal(link(rig, treeId, treeId), rig);
  const updated = removeTarget({ ...defaultCanvas(), canvases: [rig] }, shell.targetId).canvases[0];
  assert.equal(updated.items.length, 5);
  const note = updated.items.find((i) => i.itemId === noteId);
  assert.equal(note.parentId, undefined);
  assert.equal(note.content, rig.items[3].content);
  assert.equal(note.x, -40);
  assert.equal(updated.items.find((i) => i.itemId === treeId).parentId, noteId);
  rig.items[0].parentId = treeId;
  rig.items[5].parentId = "gone";
  const repaired = repairLinks(rig.items);
  assert.equal(visibility(repaired).size, 6);
  assert.equal(repaired[5].parentId, undefined);
  assert.equal(repaired.filter((item) => item.parentId).length, 4);
});

test("browser inputs accept web addresses and reject other schemes and inline credentials", () => {
  assert.equal(previewUrl("localhost:8123/test"), "http://localhost:8123/test");
  assert.equal(previewUrl("http://[::1]:8080"), "http://[::1]:8080/");
  for (const value of ["data:text/plain,foo", "file:///test", "javascript:void(0)", "http://a:b@localhost/"]) {
    assert.equal(previewUrl(value), undefined);
  }
});

test("Shift docking snaps at screen-space distance, excludes descendants, and remembers the chosen side", () => {
  const rig = workspace();
  const parent = rig.items[0];
  const rect = { x: parent.x + parent.width + 46, y: parent.y, width: 400, height: 300 };
  assert.equal(nearestDock([parent], noteId, rect, 1), undefined);
  const dock = nearestDock([parent], noteId, rect, 0.5);
  assert.equal(dock.parentId, parentId);
  assert.equal(dock.side, "right");
  assert.equal(dock.rect.x, parent.x + parent.width + 16);
  const moved = changeRect(rig, noteId, dock.rect, true);
  const next = link(moved, noteId, parentId, dock.side);
  assert.equal(next.items[3].linkMeta.dockedSide, "right");
  assert.equal(nearestDock(next.items, parentId, parent, 1), undefined);
  assert.equal(changeRect(next, noteId, rect, false).items[3].linkMeta.dockedSide, undefined);
});
