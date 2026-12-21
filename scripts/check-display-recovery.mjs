// Exercise the real wake effect and SessionTerminal with a simulated window.
// The signed-app monitor test in docs/RELEASE_0.14.0.md covers actual GPU output.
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

// Exercise the fallback timer deterministically here. The delivery suite
// runs the real MessageChannel with animation frames and timers suspended.
const output = compile(source("src/utils/terminalOutput.ts"), { MessageChannel: undefined });
const input = compile(source("src/utils/terminalInput.ts"));

// Keep the window recovery callbacks intact. Only omit unrelated App state,
// menus and startup side effects when executing them in Node.
const app = ts.createSourceFile("App.tsx", source("src/App.tsx"), ts.ScriptTarget.Latest, true);
const statements = app.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === "App").body.statements;
test("returning to a project uses the live index and respects replacement lists and sidebar order", () => {
  const names = new Set(["sessionSidebarOrderValue", "compareSessionsForSidebar", "pickActiveSessionId"]);
  const body = [...app.statements, ...statements].filter(s =>
    ts.isFunctionDeclaration(s) && names.has(s.name?.text)).map(s => s.getText()).join("\n");
  const tab = (id, fields = {}) => ({ id, projectId: "p", name: id, createdAt: 1, ...fields });
  const last = tab("old", { exited: true });
  const recent = new Map([["p", last.id]]);
  const hot = new Proxy([last], {
    get() { throw Error("warm switch scanned the session list"); },
  });
  const { pickActiveSessionId: pick } = compile(body + "\nexport { pickActiveSessionId };", {
    ...compile(source("src/utils/recentSessions.ts")),
    sessionsRef: { current: hot }, sessionByIdRef: { current: new Map([[last.id, last]]) },
    lastActiveByProject: { current: recent },
  });
  assert.equal(pick("p"), last.id, "return to selected scrollback");
  const other = tab("other", { projectId: "q" });
  const live = tab("active");
  const pinned = tab("pinned", { pinned: true });
  const first = tab("first", { pinned: true, sidebarOrder: 0 });
  const closing = tab("closing", { pinned: true, closing: true });
  for (const change of [{ connectionState: "reconnecting" }, { connectionState: "disconnected" },
    { closing: true }, { projectId: "q" }]) {
    assert.equal(pick("p", [tab(last.id, change), live]), live.id);
  }
  assert.equal(pick("p", [closing, other, live, pinned, first]), first.id);
  assert.equal(pick("p", [closing, other, live, pinned]), pinned.id);
  recent.clear();
  assert.equal(pick("p", [closing, last, live]), live.id);
  assert.equal(pick("p", [closing, last]), last.id);
  assert.equal(pick("p", [closing, other]), closing.id);
  assert.equal(pick("p", [other]), null);
});

const wakeCode = [...app.statements, ...statements].filter((s) => {
  if (ts.isVariableStatement(s)) {
    const name = s.declarationList.declarations[0].name.getText();
    return /^(DISPLAY_WAKE_|SESSION_HEALTHCHECK_|SLEEP_DETECTION_|OUTPUT_FRAME_)/.test(name) ||
      ["displayWakeRecoveryGeneration", "handleTerminalRegistryChanged", "writeOutput", "flushQueuedOutput", "cancelOutputFlush", "scheduleOutputFlush", "resumeQueuedOutput"].includes(name);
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
    setInterval(fn, delay) { timers.set(++id, { fn, at: time + delay, repeat: delay }); return id; },
    clearInterval(key) { timers.delete(key); },
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(key) { frames.delete(key); },
  });
  return {
    window, frames, Date: { now: () => time },
    document: Object.assign(new EventTarget(), { visibilityState: "visible", getElementById: () => null }),
    suspend(ms) { time += ms; },
    advance(ms) {
      const end = time + ms;
      while (timers.size) {
        const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (timer.at > end) break;
        time = Math.max(timer.at, time);
        if (timer.repeat) timer.at = time + timer.repeat;
        else timers.delete(key);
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

// Run the actual reconnect and wake logic against a controllable backend.
// The clock lets us verify the full retry limit without a minute of sleeps.
function recoveryFixture(createSession, persistent = false) {
  const env = clock();
  const old = { id: "old", projectId: "p", persistId: "key", name: "saved",
    pinned: true, color: "red", persistent, sshTarget: persistent ? null : "fixture" };
  const idMap = new Map([[old.id, old]]);
  const last = new Map([["p", "other"]]);
  const pending = new Map();
  const closed = [], cleared = [];
  let active = "old";
  let views = [{ aId: "other", bId: "old", lastFocusedId: "old" }];
  const names = new Set(["reconnectDelayMsForAttempt", "clearReconnectTimer", "applyPendingExit",
    "replacementWanted", "publishReplacement", "discardUnattachedTerminal", "reconnectSshSession",
    "reconnectSshSessionRef", "runSessionHealthCheck", "runSessionHealthCheckRef"]);
  const body = [...app.statements, ...statements].filter(s => {
    if (ts.isFunctionDeclaration(s)) return names.has(s.name?.text);
    if (ts.isVariableStatement(s)) {
      const name = s.declarationList.declarations[0].name.getText();
      return names.has(name) || /^(SSH_RECONNECT_|SESSION_HEALTHCHECK_)/.test(name);
    }
    return ts.isExpressionStatement(s) && s.getText().startsWith("reconnectSshSessionRef.current =");
  }).map(s => s.getText()).join("\n");
  const ref = current => ({ current });
  const api = compile(body + "\nexport { reconnectSshSession, runSessionHealthCheck };", {
    ...env, ...compile(source("src/utils/sessionRestore.ts")), createSession,
    useRef: ref, useCallback: f => f, hydratedRef: ref(true), healthCheckInFlightRef: ref(false),
    lastHealthCheckAtRef: ref(0), sessionByIdRef: ref(idMap), closingSessions: ref(new Map()),
    pendingExitCodes: ref(pending), workingSessionIds: ref(new Set()), reconnectTimersRef: ref(new Map()),
    reconnectInFlightRef: ref(new Set()), commandLifecycleSessionsRef: ref(new Set()),
    projectsRef: ref([]), projectByIdRef: ref(new Map()), lastActiveByProject: ref(last),
    homeDirRef: ref(null), environmentsRef: ref([]), envVarsForProjectId: () => null,
    isSshSession: session => !!session.sshTarget, ensureSshKeepAliveOptions: cmd => cmd,
    delivery: { attached: () => true }, formatError: String, checkWorkspaceSessions: async () => [["old", null]],
    setSessionsSync(fn) {
      const next = fn([...idMap.values()]);
      idMap.clear();
      next.forEach(item => idMap.set(item.id, item));
    },
    retireSessionRuntime: id => cleared.push(id), clearSessionRuntimeBuffers: id => cleared.push(id),
    closeSession: async id => { closed.push(id); }, setActiveId(fn) { active = fn(active); },
    setSplitViews(fn) { views = fn(views); },
  });
  return { ...api, ...env, old, idMap, last, pending, closed, cleared, selection: () => [active, ...views] };
}

test("SSH reconnect retries once per backoff interval and stops at the manual retry limit", async () => {
  let attempts = 0;
  const ctx = recoveryFixture(async () => { attempts++; throw Error("offline"); });
  ctx.reconnectSshSession("old", "lost", { immediate: true });
  ctx.reconnectSshSession("old", "duplicate", { manual: true, immediate: true });
  await Promise.resolve();
  for (const delay of [2000, 4000, 8000, 16000, 30000]) {
    const before = attempts;
    ctx.advance(delay - 1);
    assert.equal(attempts, before);
    ctx.advance(1);
    await Promise.resolve();
    assert.equal(attempts, before + 1);
  }
  ctx.advance(120000);
  assert.equal(attempts, 6);
  assert.equal(ctx.idMap.get("old").manualReconnectAvailable, true);
  assert.equal(ctx.idMap.get("old").connectionState, "disconnected");
  assert.deepEqual(ctx.cleared, []);
});

test("wake reattachment respects early EOF, preserves split and selection, and retires a late replacement", async () => {
  for (const removed of [true, false]) {
    let resolve;
    const ctx = recoveryFixture(() => new Promise(done => { resolve = done; }), true);
    ctx.runSessionHealthCheck("wake", true);
    await new Promise(done => setImmediate(done));
    if (removed) ctx.idMap.delete("old");
    else ctx.pending.set("new", 4);
    resolve({ ...ctx.old, id: "new", pinned: false, color: null, exited: false });
    await new Promise(done => setImmediate(done));
    if (removed) {
      assert.deepEqual(ctx.closed, ["new"]);
      assert.equal(ctx.idMap.size, 0);
    } else {
      const next = ctx.idMap.get("new");
      assert.equal(next.pinned, true);
      assert.equal(next.color, "red");
      assert.equal(next.exited, true);
      assert.equal(next.exitCode, 4);
      assert.equal(ctx.pending.size, 0);
      assert.equal(ctx.last.get("p"), "other");
      assert.deepEqual(ctx.selection(), ["new", { aId: "other", bId: "new", lastFocusedId: "new" }]);
      assert.deepEqual(ctx.cleared, ["old"]);
    }
  }
});

function installWake(env, registry, secondaryId = null) {
  const events = new Map();
  const acknowledgements = [];
  const checks = [];
  const queue = new output.TerminalOutputQueue();
  const splitPane = secondaryId ? { secondaryId } : null;
  const subscribe = async () => () => {};
  const controls = compile(wakeCode + "\nexport { scheduleOutputFlush, handleTerminalRegistryChanged };", {
    ...env, ...output, registry, outputQueue: queue, outputFlushRef: { current: null },
    console: { warn() {} },
    useCallback: (fn) => fn, useEffect: (fn) => fn(), useLayoutEffect: (fn) => fn(),
    hydrated: true, activeId: "a", activeIdRef: { current: "a" }, splitPane, splitPaneRef: { current: splitPane },
    closingSessions: { current: new Map() }, exitedCleanupTimers: { current: new Map() },
    delivery: { parsed() {} }, setTerminalSearchSessions() {},
    runSessionHealthCheckRef: { current: (reason) => checks.push(reason) },
    getCurrentWindow: () => ({ onFocusChanged: subscribe, onScaleChanged: subscribe, onResized: subscribe }),
    listen: async (name, fn) => { events.set(name, fn); return () => events.delete(name); },
    invoke: async (name, args) => { acknowledgements.push([name, args.generation]); },
  });
  return {
    acknowledgements, checks, registered: controls.handleTerminalRegistryChanged,
    wake: (generation) => events.get("system-resumed")({ payload: generation }),
    write(text, id = "a") { queue.push(id, text); controls.scheduleOutputFlush(); },
  };
}

// Stand in for DOM, canvas and hooks only. Run the component's real registry,
// context loss, deferred activation, initial output and repaint handlers.
function mountTerminal(env, registry, id, active) {
  const resizes = [];
  const screen = new EventTarget();
  const container = Object.assign(new EventTarget(), {
    clientWidth: 800, clientHeight: 500,
    closest(selector) { return selector === ".workspaceRow" ? env.row : null; },
    querySelector(selector) {
      if (selector === ".xterm-viewport") return env.viewport;
      return selector === ".xterm-screen" ? screen : null;
    },
    querySelectorAll() { return env.layers ?? []; },
  });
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
  class Addon { fits = 0; dispose() {} fit() { this.fits++; } setOnBlockEvicted() {} }
  class CanvasAddon extends Addon {
    activate() {}
    _renderer = {
      dimensions: {},
      draws: 0,
      _renderLayers: Array.from({ length: 4 }, () => ({
        canvas: { width: 1280, height: 768, style: { width: "640px", height: "384px" } },
      })),
      _setCanvasDevicePixelDimensions() {},
      scaleChanges: 0,
      handleDevicePixelRatioChange() {
        this.scaleChanges++;
        this.handleResize(80, 24);
      },
      handleResize(cols, rows) {
        if (env.failResize) throw Error("atlas allocation failed");
        for (const { canvas } of this._renderLayers) {
          canvas.width = cols * 16;
          canvas.height = rows * 32;
        }
      },
      renderRows(start, end) {
        if (env.failDraw) throw Error("backing store lost");
        this.draws++; this.range = [start, end];
      },
    };
  }
  class Terminal {
    cols = 80; rows = 24; options = {}; swaps = 0; refreshes = 0; output = "";
    hasSelection() { return false; }
    open(element) {
      this.element = element;
      this.startedOnCanvas = Boolean(this.renderer);
      this._core = {
        _renderService: {
          _renderer: { value: this.renderer },
          setRenderer: renderer => { this.renderer = renderer; },
        },
        _createRenderer: () => ({ dom: true, dimensions: {} }),
        _charSizeService: { onCharSizeChange: fn => { this.fontChanged = fn; } },
        viewport: env.viewport,
      };
      env.onOpen?.(this);
    }
    loadAddon(addon) {
      if (addon instanceof CanvasAddon) {
        this.swaps++;
        this.canvasAddon = addon;
        addon.activate(this);
        this.renderer = addon._renderer;
        if (this._core) this._core._renderService._renderer.value = this.renderer;
      }
    }
    write(text, parsed) { this.output += text; parsed?.(); }
    refresh() { this.refreshes++; }
    focuses = 0;
    focus() { this.focuses++; env.onFocus?.(this); }
    onData(fn) { this.type = fn; }
    attachCustomKeyEventHandler(fn) { this.key = fn; }
    registerLinkProvider() {}
  }
  const imports = {
    react: { ...react, default: react }, "react/jsx-runtime": { jsx: (_, props) => props },
    xterm: { Terminal }, "xterm-addon-canvas": { CanvasAddon },
    "xterm-addon-fit": { FitAddon: Addon }, "@xterm/addon-search": { SearchAddon: Addon },
    "./shellIntegration": compile(source("src/shellIntegration.ts")), "./utils/terminalOutput": output,
    "./utils/terminalInput": input,
    "./utils/sessionInput": { writeSessionInput: env.writeSessionInput ?? (async () => {}) },
    "./processEffects": compile(source("src/processEffects.ts")),
    "./utils/terminalClipboard": compile(source("src/utils/terminalClipboard.ts")),
    "./canvas/terminalSizing": compile(source("src/canvas/terminalSizing.ts")),
    "./terminalLinks": { createTerminalUrlLinkProvider() {} }, "./apiBridge": {},
    "@tauri-apps/api/core": { invoke: async (name, args) => {
      if (name === "resize_session") resizes.push(args);
    } },
  };
  const { default: SessionTerminal } = compile(source("src/SessionTerminal.tsx"), {
    ...env, require: (name) => imports[name], ResizeObserver: class {
      constructor(notify) { this.notify = notify; }
      observe(node) {
        if (node === container) env.resize = this.notify;
        env.observe?.(this);
      }
      disconnect() { this.detached = true; }
    }, console: { warn() {} },
  });
  const startup = installWake(env, registry);
  startup.write("initial ", id);
  startup.write("output", id);
  const render = (visible, readOnly = false) => {
    cursor = 0;
    const node = SessionTerminal({ id, active: visible, readOnly, registry, terminalMode: env.terminalMode, onRegistryChanged: startup.registered,
      persistent: env.persistent, onCommandChange: env.command, onUserInput: env.user, uiTheme: "midnight" });
    node.ref.current = container;
    layouts.splice(0).forEach((fn) => fn());
  };
  render(active);
  effects.splice(0).forEach((fn) => fn());
  env.advance(50);
  return { term: registry.current.get(id).term, container, resizes, activate: () => render(true), hide: () => render(false), disconnect: () => render(true, true) };
}

test("the two-minute cleanup preserves unfocused split and canvas panes and incomplete exits", () => {
  const env = clock();
  const ref = current => ({ current });
  const registry = ref(new Map());
  const sessions = new Map(), timers = new Map();
  const removed = [], closed = [];
  const pane = mountTerminal(env, registry, "companion", false);
  const cleanup = statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === "scheduleExitCleanup");
  const { scheduleExitCleanup } = compile(cleanup.getText() + "\nexport { scheduleExitCleanup };", {
    ...env, registry, activeIdRef: ref("active"), sessionByIdRef: ref(sessions), exitedCleanupTimers: ref(timers),
    delivery: { drained: id => id !== "waiting" },
    removeSessionFromState: id => removed.push(id), closeSession: async id => { closed.push(id); },
  });
  for (const id of ["active", "companion", "waiting", "temporary", "hidden", "resumed"]) {
    sessions.set(id, { exited: true });
    scheduleExitCleanup(id);
    scheduleExitCleanup(id);
  }
  env.advance(119999);
  assert.deepEqual(removed, []);
  pane.activate();
  sessions.get("resumed").exited = false;
  sessions.get("temporary").temporary = true;
  env.advance(1);
  assert.deepEqual(removed, ["hidden"]);
  assert.deepEqual(closed, ["hidden"]);
  assert.equal(timers.size, 0);
});

test("inline fits coalesce while dragging and commit the final dimensions on the first frame after release", async () => {
  const env = clock();
  env.row = new EventTarget();
  const registry = { current: new Map() };
  const { term, resizes } = mountTerminal(env, registry, "a", true);
  const { fit } = registry.current.get("a");
  env.paint();
  const initial = fit.fits;
  for (let i = 0; i < 10; i++) env.resize();
  env.advance(16);
  env.paint();
  assert.equal(fit.fits, initial);
  env.advance(16);
  env.paint();
  assert.equal(fit.fits, initial + 1);
  term.cols = 101;
  env.row.dispatchEvent(new Event("paneresizeend"));
  env.advance(16);
  env.paint();
  assert.equal(fit.fits, initial + 2);
  await new Promise(setImmediate);
  assert.deepEqual(resizes.map(size => size.cols), [80, 101]);
});

test("switching projects preserves scroll mode and the first input after scroll precedes later typing", async () => {
  const env = clock();
  const events = [], users = [], commands = [];
  env.persistent = true;
  const queue = new input.OrderedInput((data, source) =>
    new Promise(resolve => events.push({ data, source, resolve })));
  env.writeSessionInput = (_id, data, source) => queue.write(data, source);
  env.user = id => users.push(id);
  env.command = (_id, line) => commands.push(line);
  const { term, hide, activate } = mountTerminal(env, { current: new Map() }, "a", true);
  term.key({ type: "keydown", shiftKey: true, key: "PageUp" });
  term.type("\x1b[O");
  hide();
  activate();
  term.type("\x1b[I");
  assert.deepEqual(users, []);
  term.type("first");
  term.type("second\r");
  assert.deepEqual(commands, ["firstsecond"]);
  assert.deepEqual(users, ["a", "a"]);
  assert.equal(events.length, 1);
  for (let i = 0; i < events.length; i++) {
    events[i].resolve();
    await new Promise(setImmediate);
  }
  assert.deepEqual(events.map(({ data, source }) => [data, source]), [
    ["\x13" + "k".repeat(24), "ui"], ["\x1b[O\x1b[I", "system"],
    ["\x1b", "ui"], ["firstsecond\r", "user"],
  ]);
});

test("hidden terminals keep output and skip glyph draws until activation", () => {
  const { term, activate } = mountTerminal(clock(), { current: new Map() }, "a", false);
  assert.equal(term.startedOnCanvas, true, "avoid constructing a temporary DOM renderer on open");
  term.write("background");
  term.renderer.renderRows(0, 23);
  assert.equal(term.renderer.draws, 0);
  activate();
  term.renderer.renderRows(0, 23);
  assert.equal(term.renderer.draws, 1);
  assert.ok(term.output.endsWith("background"));
});

function parkedTerminal() {
  const env = clock();
  const calls = [];
  const parent = { prepend(root) { root.parentElement = parent; calls.push("attach"); } };
  env.onOpen = (term) => {
    Object.assign(term.element, {
      parentElement: parent, ownerDocument: env.document,
      contains: (element) => element === term.element,
      remove() { this.parentElement = null; calls.push("park"); },
    });
    Object.defineProperty(term.element, "isConnected", { get() { return this.parentElement === parent; } });
    Object.assign(term._core._renderService, {
      _isPaused: true,
      _handleIntersectionChange(entry) { this._isPaused = !entry.isIntersecting; calls.push("resume"); },
    });
  };
  env.viewport = Object.assign(new EventTarget(), {
    scrollTop: 0,
    syncScrollArea() { calls.push("sync"); },
    _refresh(immediate) { if (immediate) this.scrollTop = 320; calls.push("refresh"); },
  });
  env.onFocus = (term) => {
    assert.ok(term.element.isConnected);
    calls.push("focus");
  };
  return { env, calls };
}

test("first layout draws a cold grid once and never consumes a different pending frame", () => {
  for (const mode of ["pending", "already drawn", "newer", "partial", "paused", "hidden", "unsupported", "failed", "draw failure"]) {
    const { env } = parkedTerminal();
    let observed;
    env.observe = observer => { observed = observer; };
    const pane = mountTerminal(env, { current: new Map() }, "a", false);
    observed = null;
    const service = pane.term._core._renderService;
    const cancelled = [];
    const pending = service._renderDebouncer = {
      _parentWindow: { cancelAnimationFrame(id) { cancelled.push(id); } },
      _animationFrame: 42, _rowStart: 0, _rowEnd: 23,
      _innerRefresh() {
        this._animationFrame = undefined;
        if (mode === "failed") throw Error("renderer replaced");
        pane.term.renderer.renderRows(0, 23);
      },
    };
    if (mode === "unsupported") delete pending._innerRefresh;
    pane.activate();
    if (mode === "unsupported") {
      assert.equal(observed, null);
      continue;
    }
    if (mode === "already drawn") pending._innerRefresh();
    if (mode === "newer") pending._animationFrame = 43;
    if (mode === "partial") pending._rowStart = 5;
    if (mode === "paused") service._isPaused = true;
    if (mode === "hidden") env.document.hidden = true;
    if (mode === "draw failure") env.failDraw = true;
    const before = pane.term.refreshes;
    observed.notify();
    assert.ok(observed.detached);
    assert.equal(pane.term.refreshes, before + Number(mode === "failed"));
    assert.deepEqual(cancelled, mode === "pending" || mode === "draw failure" ? [42] : []);
    if (mode === "draw failure") {
      assert.ok(!pane.term.renderer.dom, "never replace the grid inside ResizeObserver");
      env.advance(0);
      assert.ok(pane.term.renderer.dom);
      continue;
    }
    const expected = mode === "pending" || mode === "already drawn";
    assert.equal(pane.term.renderer.draws, expected ? 1 : 0);
    if (expected) assert.ok(pane.term.renderer._renderLayers.every(({ canvas }) => canvas.width > 1));
  }
});

test("cold roots resume before keyboard focus and restore scroll coordinates before the first wheel event", async () => {
  const { env, calls } = parkedTerminal();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", false);
  assert.deepEqual(calls, ["park"]);
  const root = a.term.element;
  assert.equal(root.isConnected, false);
  installWake(env, registry).write(" parked output");
  env.advance(50);
  a.activate();
  assert.deepEqual(calls, ["park", "attach", "resume", "focus"]);
  await Promise.resolve();
  assert.equal(a.term.element, root);
  assert.equal(env.viewport.scrollTop, 320);
  assert.deepEqual(calls.slice(-2), ["sync", "refresh"]);
  assert.equal(a.term.output, "initial output parked output");
  assert.equal(a.term.swaps, 1);
});

test("a warm root parks after focus transfer and a same-turn return cancels parking", async () => {
  const { env, calls } = parkedTerminal();
  const a = mountTerminal(env, { current: new Map() }, "a", true);
  const root = a.term.element;
  const layers = a.term.renderer._renderLayers;
  const sizes = () => layers.map(({ canvas }) => [canvas.width, canvas.height]);
  const warm = sizes();
  assert.ok(warm.every(([w, h]) => w > 1 && h > 1));
  calls.length = 0;
  a.hide();
  a.activate();
  await Promise.resolve();
  assert.equal(root.isConnected, true);
  assert.ok(!calls.includes("park"));
  a.hide();
  assert.equal(root.isConnected, true);
  await Promise.resolve();
  assert.equal(root.isConnected, false);
  assert.deepEqual(sizes(), warm);
  a.term.write(" during switch");
  a.activate();
  assert.equal(root.isConnected, true);
  assert.equal(a.term.output, "initial output during switch");
  assert.deepEqual(sizes(), warm);
});

test("a parked canvas retains its context-loss listener and defers recovery to activation", async () => {
  const { env } = parkedTerminal();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", false);
  a.term.element.dispatchEvent(new Event("contextlost"));
  env.advance(300);
  assert.equal(a.term.swaps, 1);
  assert.equal(registry.current.get("a").needsCanvasRecovery, true);
  a.activate();
  await Promise.resolve();
  assert.equal(a.term.swaps, 2);
  assert.ok(a.term.element.isConnected);
  assert.equal(a.term.output, "initial output");
});

test("a click near the right edge cannot become a selection when the grid gets narrower", () => {
  for (const selected of [false, true]) {
    const env = clock();
    const registry = { current: new Map() };
    const { term } = mountTerminal(env, registry, "a", true);
    let anchor = 78;
    term.hasSelection = () => selected || anchor > term.cols;
    term.clearSelection = () => { anchor = -1; };
    registry.current.get("a").fit.fit = () => { term.cols = 40; };
    env.resize();
    env.advance(50);
    env.paint();
    assert.equal(term.cols, 40);
    assert.equal(anchor, selected ? 78 : -1);
    assert.equal(term.hasSelection(), selected);
  }
});

test("returning from title-only zoom restores terminal focus unless another control took it", () => {
  for (const change of ["none", "find", "another window"]) {
    const env = clock();
    env.document.activeElement = env.document.body = new EventTarget();
    env.terminalMode = "scale";
    env.onOpen = term => { term.textarea = new EventTarget(); };
    const { term, container } = mountTerminal(env, { current: new Map() }, "a", true);
    env.paint();
    const before = term.focuses;
    container.clientHeight = 0;
    term.textarea.dispatchEvent(new Event("blur"));
    env.resize();
    env.advance(50);
    env.paint();
    assert.equal(term.focuses, before, "do not send keystrokes to an invisible shell");
    if (change === "find") env.document.dispatchEvent(new Event("focusin"));
    container.closest = selector => selector === ".canvasWindow[data-front]" && change !== "another window" ? {} : null;
    container.clientHeight = 500;
    env.resize();
    env.advance(50);
    env.paint();
    assert.equal(term.focuses, before + Number(change === "none"), change);
  }
});

test("font changes sync scroll coordinates before the browser can deliver an old scroll event", async () => {
  const env = clock();
  const calls = [];
  env.viewport = new class extends EventTarget {
    get scrollTop() { calls.push("bounds"); return 2430; }
    syncScrollArea(immediate) { calls.push(immediate); }
  };
  const { term } = mountTerminal(env, { current: new Map() }, "a", true);
  term.fontChanged();
  term.fontChanged();
  assert.deepEqual(calls, []);
  await Promise.resolve();
  assert.deepEqual(calls, ["bounds", true]);
});

test("resizing during output keeps the live prompt in view without overriding deliberate scrollback", () => {
  const env = clock();
  const active = { viewportY: 3, baseY: 3 };
  let syncs = 0;
  const view = env.viewport = Object.assign(new EventTarget(), {
    _currentRowHeight: 16, scrollTop: 0, scrollHeight: 512, clientHeight: 512,
    syncScrollArea(immediate) {
      assert.equal(immediate, true);
      this.scrollTop = active.viewportY * this._currentRowHeight;
      this.scrollHeight = this.clientHeight + active.baseY * this._currentRowHeight;
      syncs++;
    },
  });
  const { term } = mountTerminal(env, { current: new Map() }, "a", true);
  term.buffer = { active };
  // WebKit clamped the old offset to zero on resize. Three more rows
  // arrived before the scroll event, with xterm's next frame still pending.
  const scroll = () => view.dispatchEvent(new Event("scroll"));
  scroll();
  assert.equal(view.scrollTop, 48);
  scroll();
  view.scrollTop = 32;
  scroll();
  assert.equal(view.scrollTop, 32);
  active.viewportY = 2;
  view.scrollHeight = 544;
  scroll();
  assert.equal(syncs, 1);
});

test("atlas and draw failures leave a clean DOM renderer and the original terminal can recover", () => {
  for (const failure of ["failResize", "failDraw"]) {
    const env = clock();
    const registry = { current: new Map() };
    const { term } = mountTerminal(env, registry, "a", true);
    env.layers = Array.from({ length: 3 }, () => ({
      width: 800, height: 600, remove() { this.removed = true; },
    }));
    env[failure] = true;
    if (failure === "failDraw") term.renderer.renderRows(0, 23);
    else term.renderer.handleResize(80, 24);
    assert.ok(!term.renderer.dom);
    env.advance(0);
    assert.ok(term.renderer.dom);
    assert.ok(env.layers.every(layer => layer.removed && layer.width === 1 && layer.height === 1));
    term.write("still running");
    env[failure] = false;
    registry.current.get("a").recoverCanvas({ force: true, generation: 1 });
    term.renderer.renderRows(0, 23);
    assert.equal(term.renderer.draws, 1);
    assert.equal(term.output, "initial outputstill running");
    assert.equal(registry.current.get("a").term, term);
  }
});

test("a late renderer failure cannot remove a replacement's layers or touch a disposed terminal", () => {
  for (const replace of [false, true]) {
    const env = clock();
    const registry = { current: new Map() };
    const { term } = mountTerminal(env, registry, "a", true);
    const old = term.renderer;
    env.failDraw = true;
    old.renderRows(0, 23);
    env.failDraw = false;
    if (replace) registry.current.get("a").recoverCanvas({ force: true, generation: 1 });
    else term.canvasAddon.dispose();
    env.layers = [{ remove() { assert.fail("stale fallback removed a layer"); } }];
    env.advance(10);
    assert.ok(!term.renderer.dom);
    if (replace) {
      assert.notEqual(term.renderer, old);
      term.renderer.renderRows(0, 23);
      assert.equal(term.renderer.draws, 1);
    }
  }
});

test("inline activation consumes just its own fit before projection and retains a failed fit for retry", () => {
  const env = clock();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", false);
  const { fit, fitInline } = registry.current.get("a");
  fitInline();
  assert.equal(fit.fits, 0);
  a.activate();
  fitInline();
  assert.equal(fit.fits, 1);
  env.paint();
  assert.equal(fit.fits, 1);
  a.hide();
  a.activate();
  const original = fit.fit;
  fit.fit = () => { throw Error("renderer changing"); };
  fitInline();
  fit.fit = original;
  env.paint();
  assert.equal(fit.fits, 2);
});

test("a disconnected terminal fits locally and reports its latest dimensions on re-adoption", () => {
  const env = clock();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", false);
  const { fit, fitInline } = registry.current.get("a");
  a.disconnect();
  fitInline();
  assert.equal(fit.fits, 1);
  assert.deepEqual(a.resizes, []);
  a.term.cols = 155;
  a.activate();
  env.paint();
  assert.deepEqual(a.resizes, [{ id: "a", cols: 155, rows: 24 }]);
  assert.equal(a.term.output, "initial output");
});

test("monitor changes coalesce while hidden and update the canvas before activation paints", () => {
  const { term, activate, hide } = mountTerminal(clock(), { current: new Map() }, "a", false);
  const renderer = term.renderer;
  for (let i = 0; i < 10; i++) renderer.handleDevicePixelRatioChange();
  assert.equal(renderer.scaleChanges, 0);
  assert.equal(renderer._renderLayers[0].canvas.width, 1);
  activate();
  assert.equal(renderer.scaleChanges, 1);
  assert.equal(renderer._renderLayers[0].canvas.width, 1280);
  renderer.handleDevicePixelRatioChange();
  assert.equal(renderer.scaleChanges, 2);
  hide();
  renderer.handleDevicePixelRatioChange();
  renderer.handleDevicePixelRatioChange();
  activate();
  assert.equal(renderer.scaleChanges, 3);
  assert.equal(term.swaps, 1);
});

test("released layers recover from the same xterm grid before a partial redraw", () => {
  const { term, activate, hide } = mountTerminal(clock(), { current: new Map() }, "a", false);
  const layers = term.renderer._renderLayers;
  const pixels = () => layers.reduce((sum, { canvas }) => sum + canvas.width * canvas.height, 0);
  assert.equal(pixels(), 4);
  term.write("still parsing");
  activate();
  term.renderer.renderRows(12, 12);
  assert.deepEqual(term.renderer.range, [0, 23]);
  assert.equal(pixels(), 4 * 1280 * 768);
  hide();
  assert.equal(pixels(), 4 * 1280 * 768, "recent surfaces stay warm");
  term.renderer.handleResize(300, 180);
  assert.equal(pixels(), 4, "over-budget hidden layers relinquish their backing stores");
  term.renderer.renderRows(1, 2);
  assert.equal(pixels(), 4);
  activate();
  term.renderer.renderRows(7, 7);
  assert.equal(pixels(), 4 * 1280 * 768);
  assert.equal(term.swaps, 1);
  assert.ok(term.output.endsWith("still parsing"));
});

test("Metal presentation suppresses only redundant painting and redraws once on handoff", () => {
  const { term, container } = mountTerminal(clock(), { current: new Map() }, "a", true);
  const screen = container.querySelector(".xterm-screen");
  const present = detail => screen.dispatchEvent(Object.assign(new Event("canvas-present"), { detail }));
  term.renderer.renderRows(0, 23);
  const before = term.refreshes;
  present(true);
  term.write("still live");
  term.renderer.renderRows(0, 3);
  assert.equal(term.renderer.draws, 1);
  assert.ok(term.output.endsWith("still live"));
  present(false);
  present(false);
  assert.equal(term.refreshes, before + 1);
  term.renderer.renderRows(0, 23);
  assert.equal(term.renderer.draws, 2);
  assert.equal(term.swaps, 1);
});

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

test("resizing a long-running window keeps its renderers unless the watchdog also stalled", () => {
  const env = clock();
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", true);
  const b = mountTerminal(env, registry, "b", false);
  const app = installWake(env, registry);
  const resize = () => env.window.dispatchEvent(new Event("resize"));
  env.advance(30_000);
  resize();
  env.advance(3500);
  b.activate();
  assert.equal(a.term.swaps, 1);
  assert.equal(b.term.swaps, 1);
  app.write(" preserved");
  env.suspend(20_000);
  resize();
  env.advance(3500);
  assert.equal(a.term.swaps, 2, "wake resize and delayed heartbeat coalesce");
  assert.equal(b.term.swaps, 2);
  assert.equal(a.term.output, "initial output preserved");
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

test("one bounded parser slice can run between frames, then yields to painting", () => {
  const env = clock();
  const registry = { current: new Map() };
  const output = new Map();
  for (const id of ["b", "c", "d", "e"]) {
    registry.current.set(id, { term: { write(text, done) {
      output.set(id, (output.get(id) ?? 0) + text.length);
      done?.();
    } } });
  }
  const app = installWake(env, registry);
  for (const id of registry.current.keys()) app.write("x".repeat(256 * 1024), id);
  env.advance(8);
  assert.deepEqual([...output.values()], Array(4).fill(32 * 1024));
  env.advance(10);
  assert.deepEqual([...output.values()], Array(4).fill(32 * 1024));
  env.paint();
  assert.deepEqual([...output.values()], Array(4).fill(96 * 1024));
  env.advance(8);
  assert.deepEqual([...output.values()], Array(4).fill(128 * 1024));
  env.advance(500);
  assert.deepEqual([...output.values()], Array(4).fill(256 * 1024));
});

test("returning to an occluded app focuses only the last selected terminal", () => {
  const env = clock();
  env.document.hidden = true;
  const registry = { current: new Map() };
  const a = mountTerminal(env, registry, "a", true);
  const b = mountTerminal(env, registry, "b", false);
  a.hide();
  b.activate();
  assert.equal(a.term.focuses + b.term.focuses, 0);
  env.document.hidden = false;
  env.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(a.term.focuses, 0);
  assert.equal(b.term.focuses, 1);
  env.document.hidden = true;
  b.hide();
  a.activate();
  env.document.activeElement = new EventTarget();
  env.document.hidden = false;
  env.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(a.term.focuses, 0, "don't steal focus from an editor");
});

test("a hidden window keeps parsing output without animation frames", () => {
  const env = clock();
  env.document.hidden = true;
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

test("pre-mount output for 64 terminals survives missing animation frames without eviction or polling", () => {
  const env = clock();
  const registry = { current: new Map() };
  const app = installWake(env, registry);
  const baseline = env.frames.size;
  for (let i = 0; i < 64; i++) {
    for (let n = 0; n < 350; n++) app.write(i + "/" + n + "🚀\r\n", "s" + i);
  }
  env.advance(2000);
  assert.equal(env.frames.size, baseline);
  for (let i = 63; i >= 0; i--) {
    const term = { content: "", write(data, parsed) { this.content += data; parsed(); } };
    registry.current.set("s" + i, { term });
    app.registered();
  }
  env.advance(1000);
  for (let i = 0; i < 64; i++) {
    assert.equal(registry.current.get("s" + i).term.content,
      Array.from({ length: 350 }, (_, n) => i + "/" + n + "🚀\r\n").join(""));
  }
});
