// Run the actual inline projection hook against a controlled DOM clock.
// The separate AppKit test covers presentation and the real Metal driver.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const { code } = transformSync(readFileSync(new URL("../src/canvas/nativeCanvas.ts", import.meta.url), "utf8"),
  { loader: "ts", format: "cjs", tsconfigRaw: {} });

const workspace = {};
const geometry = transformSync(readFileSync(new URL("../src/utils/workspaceGeometry.ts", import.meta.url), "utf8"),
  { loader: "ts", format: "cjs", tsconfigRaw: {} });
class Rect {
  constructor(x, y, width, height) {
    Object.assign(this, { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height });
  }
}
new Function("module", "DOMRect", "innerWidth", "innerHeight", geometry.code)(workspace, Rect, 1000, 700);

test("workspace width changes switch toolbar density and disconnect replaced bars", () => {
  const module = {}, targets = new Map();
  class Observer {
    constructor(notify) { this.notify = notify; }
    observe(target) { this.target = target; targets.set(target, width => this.notify([{ contentRect: { width } }])); }
    disconnect() { targets.delete(this.target); }
  }
  new Function("module", "ResizeObserver", geometry.code)(module, Observer);
  const ref = module.exports.widthBreakpoints({ "data-compact": 230, "data-icons": 160 });
  const bar = () => ({
    flags: new Set(),
    toggleAttribute(key, set) { if (set) this.flags.add(key); else this.flags.delete(key); },
  });
  const first = bar(), next = bar();
  ref(first);
  targets.get(first)(160);
  assert.deepEqual([...first.flags], ["data-compact", "data-icons"]);
  targets.get(first)(160.5);
  assert.deepEqual([...first.flags], ["data-compact"]);
  ref(next);
  assert.equal(targets.has(first), false);
  targets.get(next)(110);
  targets.get(next)(250);
  assert.equal(next.flags.size, 0);
  ref(null);
  assert.equal(targets.size, 0);
});

test("native layers stop at the sidebar, workspace scrollbar and viewport edges", () => {
  const { visibleWorkspaceRect } = workspace.exports;
  const row = { offsetHeight: 610, clientHeight: 602, offsetWidth: 760, clientWidth: 760,
    getBoundingClientRect: () => new Rect(240.5, 38, 760, 610) };
  assert.deepEqual(visibleWorkspaceRect(new Rect(60, 30, 600, 650), row), new Rect(240.5, 38, 419.5, 602));
  assert.deepEqual(visibleWorkspaceRect(new Rect(799, 71, 320, 365), row), new Rect(799, 71, 201, 365));
  assert.equal(visibleWorkspaceRect(new Rect(-26, 40, 260, 100), row).width, 0);
  const pane = new Rect(270.5, 71, 520, 530);
  assert.equal(visibleWorkspaceRect(pane, row), pane);
});

test("keyboard actions follow nested focus, removal and window reactivation without scanning the transcript", () => {
  const { code } = transformSync(readFileSync(new URL("../src/utils/workspaceFocus.ts", import.meta.url), "utf8"),
    { loader: "ts", format: "cjs", tsconfigRaw: {} });
  class Element {
    constructor(name, parentElement = null) { Object.assign(this, { name, parentElement }); }
    closest(list) {
      return list.split(",").includes("." + this.name) ? this : this.parentElement?.closest(list);
    }
    contains(el) { return !!el && (el === this || this.contains(el.parentElement)); }
    setAttribute(key) { this[key] = true; }
    removeAttribute(key) { delete this[key]; }
  }
  class CSSStyleRule {
    constructor(selectorText) { this.selectorText = selectorText; }
  }
  let observed, notify;
  const listeners = new Map();
  const events = {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
  };
  const row = new Element("timelineRow");
  const hover = new Element("workbench-hover-container");
  const actions = new Element("hover-row-with-copy", hover);
  const rules = [
    new CSSStyleRule(".workbench-hover-container:not(:focus-within).locked .workbench-hover-pointer:after"),
    new CSSStyleRule(".monaco-hover .hover-row-with-copy:focus-within .hover-copy-button"),
    new CSSStyleRule(".unrelated:focus-within"),
  ];
  const document = { ...events, activeElement: new Element("button", row),
    styleSheets: [{ get cssRules() { throw Error("not readable"); } }, { cssRules: rules }],
  };
  const module = {};
  const globals = {
    document, window: events, Element, CSSStyleRule, navigator: { vendor: "Google Inc." },
    MutationObserver: class {
      constructor(callback) { notify = callback; }
      observe(target) { observed = target; }
      disconnect() { observed = undefined; }
    },
  };
  new Function("module", ...Object.keys(globals), code)(module, ...Object.values(globals));
  const { trackWorkspaceFocus, scopeEditorFocusStyles } = module.exports;
  const marked = () => [row, hover, actions].filter(el => el["data-workspace-focus"]);
  const cleanup = trackWorkspaceFocus();
  assert.deepEqual(marked(), [row]);
  function focus(target) {
    document.activeElement = target;
    listeners.get("focusin")({ target });
  }
  focus(new Element("copy", actions));
  assert.deepEqual(marked(), [hover, actions]);
  assert.equal(observed, hover);
  listeners.get("blur")();
  assert.deepEqual(marked(), []);
  listeners.get("focus")();
  assert.deepEqual(marked(), [hover, actions]);
  document.activeElement = null;
  notify();
  assert.deepEqual(marked(), []);
  focus(new Element("textarea"));
  assert.equal(observed, undefined);
  focus(row);
  cleanup();
  assert.deepEqual(marked(), []);
  assert.equal(listeners.size, 0);

  scopeEditorFocusStyles();
  assert.ok(rules.every(rule => rule.selectorText.includes(":focus-within")));
  globals.navigator.vendor = "Apple Computer, Inc.";
  scopeEditorFocusStyles();
  assert.equal(rules[0].selectorText, ".workbench-hover-container:not([data-workspace-focus]).locked .workbench-hover-pointer:after");
  assert.equal(rules[1].selectorText, ".monaco-hover .hover-row-with-copy[data-workspace-focus] .hover-copy-button");
  assert.equal(rules[2].selectorText, ".unrelated:focus-within");
});

test("background tab churn preserves the active drawable and only its current revision can fail", async () => {
  const calls = [], events = [], frames = new Map(), hooks = [];
  const observed = new Set();
  let mutation, failure, resize, index = 0, ticket = 0, measured = 0, scans = 0;
  const pending = [];
  const react = {
    useRef(value) { return hooks[index++] ??= { current: value }; },
    useMemo(fn) { return fn(); },
    useLayoutEffect(fn, deps) {
      const i = index++, last = hooks[i];
      if (last && deps.every((v, j) => Object.is(v, last.deps[j]))) return;
      last?.cleanup?.();
      hooks[i] = { cleanup: fn(), deps };
    },
  };
  class Element extends EventTarget {
    style = {};
    dataset = {};
    isConnected = true;
    constructor(name) {
      super();
      this.classList = { contains: cls => cls === name };
    }
    getBoundingClientRect() { return { left: 10, top: 5, width: 800, height: 480, right: 810, bottom: 485 }; }
    closest(selector) { return this.matches(selector) ? this : null; }
    matches(selector) { return selector.split(/,\s*/).some(sel => this.classList.contains(sel.slice(1))); }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }
  const screen = new Element("xterm-screen"), frame = new Element("terminalContainer");
  const surface = new Element("terminalSurface");
  const viewport = new Element("terminalPane"), stage = new Element("canvasInline");
  frame.dataset.sessionId = "main";
  frame.querySelector = s => s.includes(".xterm-screen") ? screen : null;
  screen.closest = s => s === "[data-session-id]" ? frame : s === ".terminalSurface" ? surface : null;
  screen.addEventListener("canvas-present", e => events.push(e.detail));
  stage.closest = s => s === ".terminalPane" ? viewport : null;
  stage.querySelectorAll = () => { measured++; return [frame]; };
  const doc = Object.assign(new Element(), { body: new Element(), elementFromPoint: () => null });
  doc.querySelectorAll = () => { scans++; return []; };
  const globals = {
    Element, innerWidth: 1000, innerHeight: 700, document: doc,
    navigator: { userAgent: "Macintosh" }, getComputedStyle: () => ({ visibility: "visible" }),
    window: Object.assign(new EventTarget(), { __TAURI_INTERNALS__: {}, setTimeout: () => ++ticket }),
    requestAnimationFrame(fn) { frames.set(++ticket, fn); return ticket; },
    cancelAnimationFrame(id) { frames.delete(id); },
    ResizeObserver: class {
      constructor(fn) { resize = fn; }
      observe(el) { observed.add(el); }
      unobserve(el) { observed.delete(el); }
      disconnect() { observed.clear(); }
    },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(el) { if (el === doc.body) mutation = this.fn; }
      takeRecords() { return pending.splice(0); }
      disconnect() {}
    },
  };
  const layers = {};
  new Function("module", ...Object.keys(globals), geometry.code)(layers, ...Object.values(globals));
  const imports = {
    react, "./windowGeometry": {}, "../utils/workspaceGeometry": layers.exports,
    "@tauri-apps/api/core": { async invoke(name, { model, revision }) {
      assert.equal(name, "native_canvas");
      calls.push({ revision, live: model?.live, surfaces: model?.surfaces.length });
      return model?.surfaces.map(s => s.item) ?? null;
    } },
    "@tauri-apps/api/event": { async listen(name, callback) {
      assert.equal(name, "native-canvas-failed");
      failure = callback;
      return () => {};
    } },
  };
  const module = {};
  new Function("module", "require", ...Object.keys(globals), code)(module, name => imports[name], ...Object.values(globals));
  const world = { viewportRef: { current: stage }, stageRef: { current: stage } };
  const subscription = () => ({ dispose() {} });
  const term = {
    hasSelection: () => false, buffer: { active: { baseY: 0, viewportY: 0 } },
    onSelectionChange: subscription, onScroll: subscription, cols: 80, rows: 24,
    options: { theme: { foreground: "#cccccc", background: "#080808" } },
  };
  const registry = { current: new Map([["main", { term }]]) };
  function render(count, exited = false) {
    index = 0;
    const background = Array.from({ length: count }, (_, n) => ({ id: String(n) }));
    module.exports.useNativeCanvas(world, [{ id: "main", exited }, ...background], registry, "dark", "main", null);
  }
  async function paint() {
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(); }
    await Promise.resolve();
  }
  render(0);
  await paint();
  assert.deepEqual(events, [true]);
  const initial = measured;
  const hidden = new Element("terminalHidden"), slot = new Element("canvasInline");
  const layer = new Element("xterm");
  layer.querySelector = slot.querySelector = s => s.includes(".xterm-screen") ? new Element("xterm-screen") : null;
  slot.firstElementChild = hidden;
  for (const count of [4, 8, 24, 47, 21, 0]) {
    render(count);
    mutation([
      { type: "childList", target: stage, addedNodes: [slot], removedNodes: [slot] },
      { type: "childList", target: hidden, addedNodes: [layer], removedNodes: [] },
    ]);
    await paint();
  }
  assert.equal(measured, initial);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].live, ["main"]);
  // The old grid still fits the exterior box while the new split header
  // steals 26 pixels. Only resume after the grid fits the content again.
  assert.ok(observed.has(surface));
  surface.getBoundingClientRect = () => ({ ...frame.getBoundingClientRect(), top: 31, height: 454 });
  resize([{ target: surface }]);
  await paint();
  assert.equal(calls.at(-1).surfaces, 0);
  screen.getBoundingClientRect = surface.getBoundingClientRect;
  resize([{ target: screen }]);
  await paint();
  assert.equal(calls.at(-1).surfaces, 1);
  assert.deepEqual(events.splice(0, 2), [true, false]);
  // Canvas Find sits outside the zoomed stage. Only its target needs
  // xterm's search decorations, even with no matches or active selection.
  for (const [id, surfaces] of [["main", 0], ["second", 1]]) {
    viewport.dataset.searchSession = id;
    resize([{ target: viewport }]);
    await paint();
    assert.equal(calls.at(-1).surfaces, surfaces);
  }
  delete viewport.dataset.searchSession;
  assert.deepEqual(events.splice(0, 2), [true, false]);
  const panel = new Element("slidePanel");
  let left = 789;
  panel.getBoundingClientRect = () => ({ left, top: 5, width: 990 - left, height: 480, right: 990, bottom: 485 });
  mutation([{ type: "childList", target: doc.body, addedNodes: [panel], removedNodes: [] }]);
  await paint();
  assert.ok(observed.has(panel));
  assert.equal(calls.at(-1).surfaces, 0);
  for (const [edge, surfaces] of [[830, 1], [800, 0]]) {
    left = edge;
    resize([{ target: panel }]);
    await paint();
    assert.equal(calls.at(-1).surfaces, surfaces);
  }
  panel.isConnected = false;
  mutation([{ type: "childList", target: doc.body, addedNodes: [], removedNodes: [panel] }]);
  await paint();
  assert.ok(!observed.has(panel));
  assert.equal(calls.at(-1).surfaces, 1);
  assert.deepEqual(events.splice(0, 4), [true, false, true, false]);
  // A freshly committed menu is already in the DOM before the observer
  // callback. Read pending records before placing the Metal layer.
  let browserUpdates = 0;
  const browser = layers.exports.observeWorkspaceLayers((_, changed) => { if (changed) browserUpdates++; });
  const menu = new Element("wsMenu");
  menu.getClientRects = () => [menu.getBoundingClientRect()];
  const parent = new Element("dialogHost");
  parent.firstElementChild = menu;
  parent.querySelectorAll = s => menu.matches(s) ? [menu] : [];
  pending.push({ type: "childList", target: doc.body, addedNodes: [parent], removedNodes: [] });
  resize([{ target: viewport }]);
  await paint();
  assert.equal(calls.at(-1).surfaces, 0);
  assert.equal(browserUpdates, 1, "an immediate tab switch still informs the browser about the menu");
  assert.equal(browser.covers(new Rect(801, 80, 120, 400)), true);
  assert.equal(browser.covers(new Rect(845, 80, 120, 400)), false);
  menu.classList.contains = () => false;
  mutation([{ type: "attributes", attributeName: "class", target: menu }]);
  await paint();
  assert.equal(browserUpdates, 2);
  assert.equal(browser.covers(new Rect(801, 80, 120, 400)), false);
  browser.disconnect();
  assert.equal(calls.at(-1).surfaces, 1);
  assert.deepEqual(events.splice(0, 2), [true, false]);
  assert.equal(scans, 1);
  render(0, true);
  await paint();
  assert.deepEqual(events, [true, false]);
  assert.equal(calls.at(-1).surfaces, 0);
  render(0);
  await paint();
  failure({ payload: calls[0].revision });
  assert.deepEqual(events, [true, false, true]);
  failure({ payload: calls.at(-1).revision });
  assert.deepEqual(events, [true, false, true, false]);
  assert.equal(calls.at(-1).surfaces, undefined);
  for (const entry of hooks) entry?.cleanup?.();
});
