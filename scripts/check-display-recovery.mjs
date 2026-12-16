// Exercise the real wake effect and SessionTerminal with a simulated window.
// The signed-app monitor test in docs/RELEASE_0.13.0.md covers actual GPU output.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = (name) => readFileSync(new URL("../" + name, import.meta.url), "utf8");

function compile(text, globals = {}) {
  const { outputText } = ts.transpileModule(text, { fileName: "test.tsx", compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const result = {};
  new Function("exports", ...Object.keys(globals), outputText)(result, ...Object.values(globals));
  return result;
}

const output = compile(source("src/utils/terminalOutput.ts"));
const input = compile(source("src/utils/terminalInput.ts"));

// Keep the window recovery callbacks intact. Only omit unrelated App state,
// menus and startup side effects when executing them in Node.
const app = ts.createSourceFile("App.tsx", source("src/App.tsx"), ts.ScriptTarget.Latest, true);
const statements = app.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === "App").body.statements;
const wakeCode = [...app.statements, ...statements].filter((s) => {
  if (ts.isVariableStatement(s)) {
    const name = s.declarationList.declarations[0].name.getText();
    return /^(DISPLAY_WAKE_|SESSION_HEALTHCHECK_|SLEEP_DETECTION_|OUTPUT_FRAME_)/.test(name) ||
      ["displayWakeRecoveryGeneration", "flushQueuedOutput", "cancelOutputFlush", "scheduleOutputFlush", "resumeQueuedOutput"].includes(name);
  }
  return ts.isExpressionStatement(s) && /"system-resumed"|activeIdRef\.current = activeId;/.test(s.getText());
}).map((s) => s.getText()).join("\n");

function clock() {
  let time = 10_000;
  let id = 0;
  const timers = new Map();
  const frames = new Map();
  const window = Object.assign(new EventTarget(), {
    setTimeout(fn, delay) { timers.set(++id, { fn, at: time + delay }); return id; },
    clearTimeout(key) { timers.delete(key); },
    setInterval() { return ++id; }, clearInterval() {},
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(key) { frames.delete(key); },
  });
  return {
    window, frames, Date: { now: () => time },
    document: Object.assign(new EventTarget(), { visibilityState: "visible", getElementById: () => null }),
    advance(ms) {
      const end = time + ms;
      while (timers.size) {
        const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (timer.at > end) break;
        time = timer.at;
        timers.delete(key);
        timer.fn();
      }
      time = end;
    },
    paint() {
      const pending = [...frames.values()];
      frames.clear();
      for (const fn of pending) fn(time);
    },
  };
}

function installWake(env, registry, secondaryId = null) {
  const events = new Map();
  const acknowledgements = [];
  const checks = [];
  const queue = new output.TerminalOutputQueue();
  const splitPane = secondaryId ? { secondaryId } : null;
  const subscribe = async () => () => {};
  const controls = compile(wakeCode + "\nexport { scheduleOutputFlush };", {
    ...env, ...output, registry, outputQueue: queue, outputFlushRef: { current: null },
    console: { warn() {} },
    useCallback: (fn) => fn, useEffect: (fn) => fn(), useLayoutEffect: (fn) => fn(),
    hydrated: true, activeId: "a", activeIdRef: { current: "a" }, splitPane, splitPaneRef: { current: splitPane },
    closingSessions: { current: new Map() }, exitedCleanupTimers: { current: new Map() },
    pushPendingData: () => assert.fail("unexpected unmounted terminal"),
    runSessionHealthCheckRef: { current: (reason) => checks.push(reason) },
    getCurrentWindow: () => ({ onFocusChanged: subscribe, onScaleChanged: subscribe, onResized: subscribe }),
    listen: async (name, fn) => { events.set(name, fn); return () => events.delete(name); },
    invoke: async (name, args) => { acknowledgements.push([name, args.generation]); },
  });
  return {
    acknowledgements, checks,
    wake: (generation) => events.get("system-resumed")({ payload: generation }),
    write(text, id = "a") { queue.push(id, text); controls.scheduleOutputFlush(); },
  };
}

// Stand in for DOM, canvas and hooks only. Run the component's real registry,
// context loss, deferred activation, initial output and repaint handlers.
function mountTerminal(env, registry, id, active) {
  const container = Object.assign(new EventTarget(), { clientWidth: 800, clientHeight: 500 });
  const refs = [];
  const effects = [];
  const layouts = [];
  let cursor = 0;
  const react = {
    memo: (fn) => fn,
    useRef(value) { return refs[cursor++] ??= { current: value }; },
    useEffect(fn) { effects.push(fn); },
    useLayoutEffect(fn) { layouts.push(fn); },
  };
  class Addon { dispose() {} fit() {} setOnBlockEvicted() {} }
  class CanvasAddon extends Addon {}
  class Terminal {
    cols = 80; rows = 24; options = {}; swaps = 0; refreshes = 0; output = "";
    open(element) { this.element = element; }
    loadAddon(addon) { if (addon instanceof CanvasAddon) this.swaps++; }
    write(text, parsed) { this.output += text; parsed?.(); }
    refresh() { this.refreshes++; }
    onData() {} attachCustomKeyEventHandler() {} registerLinkProvider() {}
  }
  const imports = {
    react: { ...react, default: react }, "react/jsx-runtime": { jsx: (_, props) => props },
    xterm: { Terminal }, "xterm-addon-canvas": { CanvasAddon },
    "xterm-addon-fit": { FitAddon: Addon }, "@xterm/addon-search": { SearchAddon: Addon },
    "./shellIntegration": { SessionShellIntegration: Addon }, "./utils/terminalOutput": output,
    "./utils/terminalInput": input,
    "./terminalLinks": { createTerminalUrlLinkProvider() {} }, "./apiBridge": {},
    "@tauri-apps/api/core": { invoke: async () => {} },
  };
  const { default: SessionTerminal } = compile(source("src/SessionTerminal.tsx"), {
    ...env, require: (name) => imports[name], ResizeObserver: class { observe() {} },
  });
  const pendingData = { current: new Map([[id, ["initial ", "output"]]]) };
  const render = (visible) => {
    cursor = 0;
    const node = SessionTerminal({ id, active: visible, registry, pendingData, uiTheme: "midnight" });
    node.ref.current = container;
    layouts.splice(0).forEach((fn) => fn());
  };
  render(active);
  effects.splice(0).forEach((fn) => fn());
  return { term: registry.current.get(id).term, container, activate: () => render(true) };
}

// Native unit tests cover scheduling and stale callbacks. Also check the
// wiring that can otherwise be accidentally removed while those tests pass.
test("native source connects both screen wake sources to the macOS recovery path", () => {
  const main = source("src-tauri/src/main.rs");
  const recovery = source("src-tauri/src/display_recovery.rs");
  const requires = (code, pattern, message) => assert.ok(pattern.test(code), message);
  requires(main, /display_recovery::start\(/, "install the display observer at startup");
  requires(main, /display_recovery::recover_if_pending\(/, "retry a deferred recovery on focus");
  requires(main, /pty::mark_renderer_unavailable\(\)[\s\S]*display_recovery::handle_main_web_content_terminated\(/,
    "retain terminal output across WebContent termination");
  requires(recovery, /install_workspace_observer\(observer_app\)/, "register native screen notifications");
  requires(recovery, /Some\(NSWorkspaceScreensDidWakeNotification\)/, "observe display-only wake");
  requires(recovery, /fn screens_did_wake\b[^}]*request_internal\([^;]*"nsworkspace-screens-wake"/,
    "a screen wake must schedule recovery independently of system resume");
  requires(recovery, /start_polling_fallback\(app\)/, "start the CoreGraphics fallback");
  requires(recovery, /CGDisplayIsAsleep\(CGMainDisplayID\(\)\)/, "sample main display power");
  requires(recovery, /if was_asleep && !asleep\s*\{[^}]*request_internal\(/, "recover a missed notification");
  requires(recovery, /view\.setHidden\(true\)[\s\S]*view\.setHidden\(false\)/, "retain the native hide/show repair");
  requires(recovery, /let shown = restore_visibility\([^;]*;[\s\S]*webview\.emit\("system-resumed"/,
    "restore visibility before asking the renderer to redraw");
});

test("monitor-only wake repaints without focus, timer gap, new PTY output or an animation frame", () => {
  const env = clock();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", true);
  const b = mountTerminal(env, registry, "b", false);
  const app = installWake(env, registry);
  assert.equal(a.term.output, "initial output", "no renderer-ready gate before xterm.write");
  const initial = a.term.refreshes;
  app.wake(41);
  app.wake(42);
  env.advance(3500);
  assert.deepEqual(app.acknowledgements, [
    ["acknowledge_display_recovery_event", 41], ["acknowledge_display_recovery_event", 42],
  ]);
  assert.equal(a.term.swaps, 2, "one replacement for the wake burst");
  assert.ok(a.term.refreshes > initial);
  assert.ok(app.checks.includes("sleep-resume"));
  assert.equal(b.term.swaps, 1, "hidden canvas stays deferred");
  b.activate();
  assert.equal(b.term.swaps, 2);
  assert.equal(b.term.output, "initial output");
  app.wake(43);
  env.advance(3500);
  assert.equal(a.term.swaps, 3, "a later physical wake can recover again");
});

test("context loss on a fresh canvas bypasses the routine wake cooldown", () => {
  const env = clock();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", true);
  installWake(env, registry).wake(1);
  env.advance(300);
  assert.equal(a.term.swaps, 2);
  a.container.dispatchEvent(new Event("contextlost"));
  env.advance(300);
  a.container.dispatchEvent(new Event("contextrestored"));
  env.advance(3000);
  assert.equal(a.term.swaps, 3, "late restore and wake probes must not swap again");
});

test("a lost pre-sleep animation frame cannot stall the terminal after wake", () => {
  const env = clock();
  const registry = { current: new Map() };
  const { term } = mountTerminal(env, registry, "a", true);
  const app = installWake(env, registry);
  app.write(" before");
  const late = [...env.frames.values()].at(-1);
  env.frames.clear();
  app.wake(1);
  env.advance(3500);
  assert.equal(term.output, "initial output before", "drain queued data without waiting for another keystroke");
  app.write(" after");
  late();
  assert.equal(term.output, "initial output before", "a stale callback cannot take over a new frame");
  env.paint();
  assert.equal(term.output, "initial output before after");
});

test("a hidden window keeps parsing output without animation frames", () => {
  const env = clock();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", true);
  const b = mountTerminal(env, registry, "b", false);
  const app = installWake(env, registry);
  const frames = env.frames.size;
  app.write(" question?");
  app.write(" background", "b");
  assert.equal(a.term.output, "initial output", "wait for a frame first");
  env.advance(250);
  assert.equal(a.term.output, "initial output question?");
  assert.equal(b.term.output, "initial output background");
  assert.equal(env.frames.size, frames, "drop the frame that the timer replaced");
  app.write(" visible again");
  env.paint();
  env.advance(1000);
  assert.equal(a.term.output, "initial output question? visible again", "never write twice");
});

test("repeated wake bursts keep split terminals attached and preserve queued output", () => {
  const env = clock();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", true);
  const b = mountTerminal(env, registry, "b", true);
  const app = installWake(env, registry, "b");
  let expected = "initial output";
  for (let cycle = 1; cycle <= 20; cycle++) {
    const data = "x".repeat(65535) + "🚀" + cycle;
    expected += data;
    app.write(data);
    app.write(data, "b");
    env.frames.clear();
    app.wake(cycle);
    env.advance(100);
    app.wake(cycle);
    env.advance(300);
    assert.equal(a.term.output.length, expected.length);
    assert.equal(b.term.output.length, expected.length);
    env.advance(3700);
    for (const [id, pane] of [["a", a], ["b", b]]) {
      assert.equal(registry.current.get(id).term, pane.term);
      assert.equal(pane.term.swaps, cycle + 1);
    }
  }
  assert.ok(a.term.output === expected && b.term.output === expected,
    "both panes must receive terminal text exactly once across wakes");
});
