#!/usr/bin/env node
// Run with node scripts/check-release-workflows.mjs. No app, profile, or SSH host needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { copyDesktopAssets, desktopAssets } from "./build-frontend.mjs";
import { reviewMetadata } from "./audit-release-history.mjs";
import { containsBuildPath } from "./check-macos-paths.mjs";

test("packaged app scan catches absolute frontend overrides and limits exceptions to upstream tools", () => {
  const check = (path, tool = "agents-ui") => containsBuildPath(Buffer.from("asset\0" + path + "\0"), tool);
  assert.equal(check("target/desktop-assets"), false);
  assert.equal(check("/src/agents-ui/src/main.rs"), false);
  assert.equal(check("/private/tmp/example build/frontend"), true);
  assert.equal(check("/tmp/example build/frontend"), true);
  assert.equal(check("/var/folders/fixture/build"), true);
  assert.equal(check("/Volumes/Test/build"), true);
  assert.equal(check("/Users/runner/work/checkout"), true);
  assert.equal(check("/Users/runner/work/checkout", "nu"), false);
  assert.equal(check("/Users/example/project", "zellij"), true);
});

test("release history distinguishes author and committer and reports categories without copying private data", () => {
  const identity = { name: "Example Team", email: "example@users.noreply.github.com" };
  const metadata = { author: identity, committer: identity, message: "Release", paths: ["src/example.rs"] };
  const home = "/sandbox/example-account";
  assert.deepEqual(reviewMetadata(metadata, home), []);
  const personal = { name: "Example", email: "reviewer@example.org" };
  for (const role of ["author", "committer"]) {
    assert.deepEqual(reviewMetadata({ ...metadata, [role]: personal }, home), [role + " contact"]);
  }
  const flagged = reviewMetadata({
    ...metadata, message: "Built at " + home + "/project by " + personal.email,
    paths: ["src/example.rs", "scratch/test.p12", "demo/.env.local"],
  }, home);
  assert.deepEqual(flagged, ["local account", "local path", "contact in text", "sensitive filename"]);
});

test("release and upload find the same single disk image in a target-specific build directory", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agents bundles "));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const helper = new URL("./macos-bundle.sh", import.meta.url);
  const select = (cpu = "", targetDir = "") => spawnSync("/bin/bash", [
    "-euc", 'source "$1"; macos_bundle_paths "$2"; select_macos_dmg 0.14.0; printf "%s" "$DMG"',
    "release-check", decodeURIComponent(helper.pathname), root,
  ], {
    encoding: "utf8",
    env: { AGENTS_UI_MACOS_TARGET: cpu, CARGO_TARGET_DIR: targetDir },
  });
  const stage = (folder, arch, version = "0.14.0") => {
    const dir = join(root, folder, "release", "bundle", "dmg");
    mkdirSync(dir, { recursive: true });
    const image = join(dir, `Agents UI_${version}_${arch}.dmg`);
    writeFileSync(image, "test");
    return image;
  };
  stage("src-tauri/target", "x64", "0.13.0");
  assert.notEqual(select().status, 0);
  const arm = stage("src-tauri/target", "aarch64");
  assert.equal(select().stdout, arm);
  stage("src-tauri/target", "x64");
  assert.notEqual(select().status, 0, "ambiguous output");
  const target = "x86_64-apple-darwin";
  const folder = join("ci output", target);
  const intel = stage(folder, "x64");
  assert.equal(select(target, "ci output").stdout, intel);
  assert.equal(select(target, join(root, "ci output")).stdout, intel);
  rmSync(intel);
  symlinkSync(arm, intel);
  assert.notEqual(select(target, "ci output").status, 0, "linked DMG");
  rmSync(intel);
  stage(folder, "aarch64");
  assert.notEqual(select(target, "ci output").status, 0, "wrong CPU");
  assert.notEqual(select("../other", "ci output").status, 0);
});

test("the desktop bundle omits Finder metadata, links and stale generated assets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agents-assets-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const target = join(root, "output");
  const files = {
    "public/agent-icons": "private-screenshot.png",
    "public/tab-icons": "scratch.png",
    "public/fonts": "personal.woff2",
    "node_modules/pdfjs-dist/cmaps": "78-EUC-H.bcmap",
    "node_modules/pdfjs-dist/iccs": "Color.icc",
    "node_modules/pdfjs-dist/standard_fonts": "Regular.ttf",
    "node_modules/pdfjs-dist/wasm": "openjpeg.wasm",
  };
  for (const [dir, name] of Object.entries(files)) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, name), "current");
    writeFileSync(join(root, dir, ".DS_Store"), "metadata");
    writeFileSync(join(root, dir, "unrelated.txt"), "scratch");
  }
  for (const [folder, names] of Object.entries(desktopAssets)) {
    for (const name of names) writeFileSync(join(root, "public", folder, name), "bundled");
  }
  writeFileSync(join(root, "node_modules/pdfjs-dist/wasm/LICENSE_OPENJPEG"), "license");
  symlinkSync("scratch.png", join(root, "public/tab-icons/linked.png"));
  mkdirSync(join(root, "public/pdfjs/wasm"), { recursive: true });
  writeFileSync(join(root, "public/pdfjs/wasm/openjpeg.wasm"), "stale");
  copyDesktopAssets(target, root);
  for (const [folder, names] of Object.entries(desktopAssets)) {
    assert.deepEqual(readdirSync(join(target, folder)).sort(), [...names].sort());
  }
  assert.deepEqual(readdirSync(join(target, "pdfjs/wasm")).sort(), ["LICENSE_OPENJPEG", "openjpeg.wasm"]);
  assert.equal(readFileSync(join(target, "pdfjs/wasm/openjpeg.wasm"), "utf8"), "current");
  const replaced = join(root, "public/tab-icons/terminal.png");
  rmSync(replaced);
  symlinkSync("scratch.png", replaced);
  assert.throws(() => copyDesktopAssets(target, root), /regular desktop asset/);
});

function load(name, imports = {}, globals = {}) {
  const file = new URL("../src/" + name + ".ts", import.meta.url);
  const compiled = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const result = {};
  const require = (dependency) => {
    assert.ok(Object.hasOwn(imports, dependency), "Unexpected dependency " + dependency);
    return imports[dependency];
  };
  new Function("require", "exports", ...Object.keys(globals), compiled.outputText)(
    require, result, ...Object.values(globals),
  );
  return result;
}

test("clearing a profile covers dynamic canvas and history caches and reports a partial failure", () => {
  const keys = new Set(["agents-ui-vnc-history-v1", "agents-ui-project-canvas-v1-123", "agents_ui_legacy", "unrelated"]);
  const cache = {
    get length() { return keys.size; },
    key(i) { return [...keys][i]; },
    removeItem(key) { keys.delete(key); },
  };
  const { clearAllAgentsUiLocalStorage } = load("utils/appStorage", {}, { localStorage: cache });
  assert.equal(clearAllAgentsUiLocalStorage(), true);
  assert.deepEqual([...keys], ["unrelated"]);
  keys.add("agents-ui-projects");
  cache.removeItem = () => { throw Error("unavailable"); };
  assert.equal(clearAllAgentsUiLocalStorage(), false);
});

test("connection history survives invalid cache data and excludes unknown fields", () => {
  const target = { host: "test.local", port: 5900, connectedAt: 1, tls: true, sshTarget: "tunnel" };
  const bad = [null, 1, {}, { ...target, port: -1 }, { ...target, sshTarget: 1 }, { ...target, tls: "false" }];
  const records = {
    invalid: "{",
    wrong: "{}",
    vnc: JSON.stringify([...bad, { ...target, password: "discard" }]),
    ssh: JSON.stringify([...bad, ...Array.from({ length: 14 }, (_, i) =>
      ({ host: "test", connectedAt: i, command: "ssh test", persistent: true }))]),
  };
  const { readSshHistory, readVncHistory } = load("utils/connectionHistory", {}, {
    localStorage: { getItem(key) { if (key === "unavailable") throw Error(); return records[key]; } },
  });
  for (const key of ["invalid", "wrong", "unavailable", "missing"]) {
    assert.deepEqual(readSshHistory(key), []);
    assert.deepEqual(readVncHistory(key), []);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(readVncHistory("vnc"))), [target]);
  assert.equal(readSshHistory("ssh").length, 10);
  assert.equal(readSshHistory("ssh")[0].persistent, true);
});

function updateStore(fetch, info = { version: "0.14.0" }, globals = {}) {
  return load("stores/updates", {
    react: { useSyncExternalStore: (_, snapshot) => snapshot() },
    "@tauri-apps/api/core": { invoke: async () => info },
  }, { fetch, ...globals });
}

test("the Updates dialog, manual download and network check share one validated source", async () => {
  const requests = [];
  const store = updateStore(async url => {
    requests.push(url);
    return { ok: true, json: async () => ({ tag_name: "v0.14.1", html_url: "https://example.com/ignored" }) };
  }, { version: "0.14.0", homepage: "org/fork.git" });
  const result = await store.checkForUpdatesSilently();
  assert.equal(result.releaseUrl, "https://github.com/org/fork/releases/latest");
  assert.deepEqual(requests, ["https://api.github.com/repos/org/fork/releases/latest"]);
  assert.equal(store.updateSource("https://github.com/org/fork.git/").label, "org/fork");
  for (const invalid of ["owner/..", "https://github.com.evil.example/o/r", "https://github.com/a/%2F", null]) {
    assert.equal(store.updateSource(invalid).label, "FusionbaseHQ/agents-ui");
  }
});

test("public releases compare complete versions without false internal or malformed upgrades", async () => {
  for (const [version, tag, status, flags] of [
    ["0.14.0", "v0.14.0", "upToDate"],
    ["0.14.0", "v0.13.99", "upToDate"],
    ["0.14.0", "0.14.0+build.9", "upToDate"],
    ["0.9.9", "v0.14.0", "updateAvailable"],
    ["0.14.0-rc.2", "v0.14.0", "updateAvailable"],
    ["0.14.0", "v0.15.0-build.3", "error"],
    ["0.14.0", "unrelated-1.0", "error"],
    ["0.14.0", "v0.15.0", "error", { draft: true }],
    ["0.14.0", "v0.15.0", "error", { prerelease: true }],
    ["0.14.0", null, "error"],
  ]) {
    const store = updateStore(async () => ({ ok: true, json: async () => ({ tag_name: tag, ...flags }) }), { version });
    assert.equal((await store.checkForUpdatesSilently()).status, status, String(tag));
  }
});

test("startup and manual checks share one request and a silent failure preserves an available update", async () => {
  let requests = 0;
  const store = updateStore(async () => ++requests === 1
    ? { ok: true, json: async () => ({ tag_name: "v0.14.2" }) } : { ok: false, status: 429 });
  const silent = store.checkForUpdatesSilently();
  const manual = store.checkForUpdates();
  assert.equal(store.useUpdatesStore().updateCheckState.status, "checking");
  await Promise.all([manual, silent]);
  assert.equal(requests, 1);
  assert.equal((await store.checkForUpdatesSilently()).status, "error");
  assert.equal(store.useUpdatesStore().updateCheckState.status, "updateAvailable");
  await store.checkForUpdates();
  assert.match(store.useUpdatesStore().updateCheckState.message, /429/);
});

test("a stalled manual check times out, clears its timer and allows a retry", async () => {
  let timeout, cleared = 0;
  const store = updateStore(async (_, { signal }) => {
    if (cleared) return { ok: true, json: async () => ({ tag_name: "v0.14.0" }) };
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      timeout();
    });
  }, undefined, { setTimeout(fn) { timeout = fn; }, clearTimeout() { cleared++; } });
  await store.checkForUpdates();
  assert.match(store.useUpdatesStore().updateCheckState.message, /timed out/);
  assert.equal(cleared, 1);
  await store.checkForUpdates();
  assert.equal(store.useUpdatesStore().updateCheckState.status, "upToDate");
});

test("Codex keeps the selected GPT-6.3 Atra slug across chat settings and resume", () => {
  const { CODEX_MODELS, codexModel } = load("agent/codexModels");
  const selected = CODEX_MODELS.find((model) => model.label === "GPT-6.3 Atra");
  assert.equal(selected.value, "gpt-6.3-atra");
  assert.equal(codexModel(selected.value), "gpt-6.3-atra");
  assert.equal(codexModel(" "), "gpt-6.2-sol");
  assert.equal(codexModel("custom-model"), "custom-model");
  const saved = new Map();
  const storage = load("agent/agentStorage", {}, {
    localStorage: { setItem: (k, v) => saved.set(k, v), getItem: (k) => saved.get(k) },
  });
  const settings = { provider: "codex", model: selected.value };
  storage.saveAgentSettings(settings);
  storage.saveConversations([{ ...settings, id: "conv", sessionId: "resume-me", messages: [] }]);
  assert.deepEqual(storage.loadAgentSettings(), settings);
  const [conv] = storage.loadConversations();
  assert.equal(codexModel(conv.model), selected.value);
  assert.equal(conv.sessionId, "resume-me");
});

test("stopping chat drains its own frame and isolates late output from the next turn", () => {
  const frames = new Map();
  let next = 0;
  const { ChatRun, updateConversation } = load("agent/chatRun", {
    "./agentStreamParser": load("agent/agentStreamParser"),
  }, {
    window: {
      requestAnimationFrame: (fn) => { frames.set(++next, fn); return next; },
      cancelAnimationFrame: (id) => frames.delete(id),
    },
  });
  const snapshots = [];
  const publish = (conversation) => snapshots.push(conversation);
  const first = new ChatRun("first", { id: "a", sessionId: null, messages: [] }, publish);
  const reply = (text) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
  first.addOutput('{"type":"thread.started","thread_id":"thread-a"}');
  first.addOutput('{"type":"turn.started"}');
  first.addOutput(reply("partial"));
  const stale = frames.get(1);
  const stopped = first.finish();
  assert.equal(stopped.sessionId, "thread-a");
  assert.equal(stopped.messages[0].content, "partial");
  assert.equal(frames.size, 0);
  const second = new ChatRun("second", stopped, publish);
  second.addOutput('{"type":"turn.started"}');
  first.addOutput(reply("discard"));
  stale();
  assert.equal(snapshots.length, 0);
  for (let i = 0; i < 1000; i++) second.addOutput(reply("ok"));
  assert.equal(frames.size, 1);
  frames.get(2)();
  frames.delete(2);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].messages[0], stopped.messages[0]);
  assert.equal(snapshots[0].messages[1].content, "ok".repeat(1000));
  second.addStderr("provider unavailable");
  const failed = second.finish(second.exitError(1));
  assert.equal(failed.messages.at(-1).content, "provider unavailable");
  assert.equal(snapshots[0].messages.length, 2);
  assert.deepEqual(updateConversation([], failed), []);
  const third = new ChatRun("third", failed, publish);
  third.addOutput('{"type":"turn.failed","error":{"message":"unknown model"}}');
  const reported = third.finish("CLI failed");
  assert.equal(reported.messages.at(-1).content, "unknown model");
  assert.equal(reported.messages.length, failed.messages.length + 1);
});

test("visible terminals go first and busy background tabs share a bounded parser slice", () => {
  const { TerminalOutputQueue } = load("utils/terminalOutput");
  const q = new TerminalOutputQueue();
  const output = new Map();
  const flood = "x".repeat(512 * 1024);
  for (let i = 0; i < 16; i++) q.push(String(i), flood);
  q.push("right", "pane");
  q.push("left", "active");
  const write = (id, text) => output.set(id, (output.get(id) ?? "") + text);
  q.flush("left", "right", write);
  assert.deepEqual([...output.keys()].slice(0, 2), ["left", "right"]);
  assert.equal(output.size, 18);
  assert.equal([...output.values()].slice(2).reduce((n, text) => n + text.length, 0), 256 * 1024);
  q.push("6", "after switch");
  q.delete("7");
  q.flush("6", null, write);
  assert.equal(output.get("6").length, 16 * 1024 + 128 * 1024, "bound the switch frame");
  for (let n = 0; n < 64 && q.size; n++) q.flush(null, null, write);
  assert.equal(q.size, 0);
  assert.equal(output.get("7").length, 16 * 1024);
  assert.equal(output.get("6"), flood + "after switch");
  assert.equal(output.get("15"), flood);
});

test("large background writes keep Unicode intact and preserve the beginning of a burst", () => {
  const { TerminalOutputQueue, writeTerminalText } = load("utils/terminalOutput");
  const q = new TerminalOutputQueue();
  const stream = "a".repeat(65535) + "🚀" + "b".repeat(70000);
  q.push("a", stream);
  const writes = [];
  for (let n = 0; n < 8 && q.size; n++) q.flush(null, null, (_, text) => writes.push(text));
  assert.equal(writes.join(""), stream);
  assert.ok(writes.every((s) => s.length <= 65536 && !/[\uD800-\uDBFF]$/.test(s)));
  const replay = "a".repeat(65535) + "🚀" + stream.repeat(5);
  const parsed = [];
  writeTerminalText({ write: (text) => parsed.push(text) }, replay);
  assert.equal(parsed.join(""), replay);
  assert.ok(parsed.every((s) => s.length <= 65536 && !/[\uD800-\uDBFF]$/.test(s)));
  q.push("b", "🚀" + "a".repeat(4 * 1024 * 1024 - 1));
  q.push("b", "last");
  const parts = [];
  for (let n = 0; n < 64 && q.size; n++) q.flush("b", null, (_, text) => parts.push(text));
  assert.equal(parts.join(""), "🚀" + "a".repeat(4 * 1024 * 1024 - 1) + "last");
});

test("a terminal that falls behind drains all output without overrunning xterm", () => {
  const { TerminalOutputQueue, isTerminalBehind, writeTerminalText } = load("utils/terminalOutput");
  const q = new TerminalOutputQueue();
  const parsed = [];
  let waiting = 0;
  // A hidden window parses almost nothing. xterm throws above 50M characters.
  const slow = { write(text, done) { waiting += text.length; assert.ok(waiting < 50e6); parsed.push([text, done]); } };
  const fast = [];
  const flush = () => q.flush("slow", null, (id, text) => {
    if (id === "slow") writeTerminalText(slow, text);
    else fast.push(text);
  }, (id) => id === "slow" && isTerminalBehind(slow));
  const mib = "x".repeat(1024 * 1024);
  for (let n = 0; n < 100; n++) { q.push("slow", mib); flush(); }
  q.push("slow", "newest");
  q.push("fast", "other tab");
  flush();
  assert.ok(waiting <= 256 * 1024, "waiting text stays bounded: " + waiting);
  assert.deepEqual(fast, ["other tab"], "one slow terminal cannot hold up the rest");
  let total = 0, tail = "";
  let drained = false;
  q.afterDrain("slow", () => { drained = true; });
  for (let frame = 0; frame < 1000 && (parsed.length || q.size); frame++) {
    for (const [part, done] of parsed.splice(0)) {
      total += part.length;
      tail = part;
      waiting -= part.length;
      done();
    }
    assert.equal(isTerminalBehind(slow), false);
    flush();
    assert.ok(waiting <= 256 * 1024);
  }
  assert.equal(total, 100 * mib.length + "newest".length);
  assert.ok(tail.endsWith("newest"));
  assert.equal(drained, true);
  assert.equal(q.size, 0);
});

test("typed input reaches the terminal in order, with one write in flight", async () => {
  const { OrderedInput } = load("utils/terminalInput");
  const sent = [];
  const input = new OrderedInput((data, source) => new Promise((done) => sent.push({ data, source, done })));
  const first = input.write("a", "user");
  assert.equal(sent.length, 1, "send at once when idle");
  input.write("b", "user");
  input.write("c", "user");
  input.write("\x1b", "ui");
  const last = input.write("d", "user");
  assert.equal(sent.length, 1);
  let finished = false;
  void last.then(() => { finished = true; });
  for (let n = 0; n < 4; n++) {
    assert.equal(finished, false);
    sent[n].done();
    await new Promise(setImmediate);
  }
  await Promise.all([first, last]);
  assert.deepEqual(sent.map((s) => [s.data, s.source]), [["a", "user"], ["bc", "user"], ["\x1b", "ui"], ["d", "user"]]);
  void input.write("e", "user");
  assert.equal(sent.at(-1).data, "e", "an idle queue starts again");
});

test("automatic terminal reports do not count as answering an agent", () => {
  const { isTerminalReport } = load("utils/terminalInput");
  const reports = {
    focus: "\x1b[I", blur: "\x1b[O", "blur and focus": "\x1b[O\x1b[I", mouse: "\x1b[<35;10;4M", release: "\x1b[<0;10;4m",
    "old mouse": "\x1b[M #$", cursor: "\x1b[24;80R", "device attributes": "\x1b[?1;2c", secondary: "\x1b[>0;276;0c",
    mode: "\x1b[?2026;2$y", status: "\x1b[0n", size: "\x1b[8;24;80t", color: "\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\", setting: "\x1bP1$r0m\x1b\\",
  };
  for (const [name, data] of Object.entries(reports)) assert.equal(isTerminalReport(data), true, name);
  const typed = ["y", "\r", "\x1b", "\x1b[A", "\x1bOB", "\x1b[Z", "\x1b[3~", "\x03", "\x1bb", "\x1b[I1", "1\x1b[I",
    "\x1b[200~pasted\x1b[201~", "\x1b[99;5u", ""];
  for (const data of typed) assert.equal(isTerminalReport(data), false, JSON.stringify(data));
});

// Enough of a page for xterm to load. Nothing here is rendered.
function loadXterm() {
  const stub = () => new Proxy(function () {}, {
    get: (_, key) => key === Symbol.toPrimitive ? () => "" : key === "length" ? 0 : stub(),
    apply: stub, construct: stub, set: () => true,
  });
  const page = { self: globalThis, window: globalThis, document: { createElement: stub, documentElement: { style: {} } } };
  for (const [key, value] of Object.entries(page)) globalThis[key] ??= value;
  try {
    return createRequire(import.meta.url)("xterm").Terminal;
  } finally {
    for (const key of ["window", "document"]) delete globalThis[key];
  }
}

test("a wrapped agent command is read back exactly as it was typed", async () => {
  const Terminal = loadXterm();
  const { SessionShellIntegration } = load("shellIntegration");
  const read = async (cols, typed) => {
    const term = new Terminal({ cols, rows: 24, allowProposedApi: true });
    const shell = new SessionShellIntegration();
    let command = null;
    term.parser.registerOscHandler(133, (data) => {
      if (data === "A") shell.handlePromptStart(term);
      if (data === "B") shell.handleCommandStart(term);
      if (data === "C") {
        shell.handleOutputStart(term);
        command = shell.getCommandText(term, shell.pendingBlock);
      }
      return true;
    });
    const mark = (letter) => "\x1b]133;" + letter + "\x07";
    // agsh repeats the prompt and its B marker for every key.
    const text = mark("A") + "~ ❯ " + mark("B") + "\r\x1b[2K~ ❯ " + mark("B") + typed + "\r\n" + mark("C") + "output";
    await new Promise((done) => term.write(text, done));
    return command;
  };
  const command = 'claude --append-system-prompt "keep  it short 🚀 日本語" --model opus /a/very/long/path';
  for (let cols = 20; cols <= 120; cols++) assert.equal(await read(cols, command), command, cols + " columns");
  assert.equal(await read(80, "claude \\\r\n> --resume"), "claude \\\n> --resume", "a real second line stays separate");
});

test("retired models are replaced in saved chats as well as in settings", () => {
  const saved = new Map();
  const storage = load("agent/agentStorage", {}, { localStorage: { setItem: (k, v) => saved.set(k, v), getItem: (k) => saved.get(k) } });
  const chat = (id, provider, model) => ({ id, provider, model, messages: [], sessionId: "keep-" + id });
  storage.saveConversations([
    chat("old", "codex", "gpt-5.6-sol"), chat("new", "codex", "gpt-6.3-atra"),
    chat("agy", "agy", "gemini-4-argon"), chat("claude", "claude-code", "opus"),
  ]);
  const loaded = storage.loadConversations();
  assert.deepEqual(loaded.map((c) => c.model), [undefined, "gpt-6.3-atra", undefined, "opus"]);
  assert.ok(loaded.every((c) => c.sessionId === "keep-" + c.id), "the chat itself can still be resumed");
});

test("agent output bursts extend one idle deadline and closed tabs cannot fire it", () => {
  let now = 0;
  let created = 0;
  const handles = new Map();
  const { AgentIdleTimers } = load("utils/agentIdleTimers", {}, {
    performance: { now: () => now },
    window: {
      setTimeout: (callback, delay) => { handles.set(++created, { callback, at: now + delay }); return created; },
      clearTimeout: (id) => handles.delete(id),
    },
  });
  const timers = new AgentIdleTimers();
  const idle = [];
  const mark = (id) => idle.push(id);
  for (now = 0; now < 1000; now++) timers.schedule("agent", 2000, mark);
  assert.equal(created, 1);
  const fire = (id) => {
    const timer = handles.get(id);
    handles.delete(id);
    now = timer.at;
    timer.callback();
  };
  fire(1);
  assert.deepEqual(idle, []);
  assert.equal(handles.get(2).at, 2999);
  fire(2);
  assert.deepEqual(idle, ["agent"]);
  timers.schedule("closed", 2000, mark);
  const late = handles.get(3);
  timers.delete("closed");
  late.callback();
  assert.deepEqual(idle, ["agent"]);
  timers.schedule("a", 2000, mark);
  timers.schedule("b", 2000, mark);
  timers.clear();
  assert.equal(handles.size, 0);
});

test("slow log reads serialize changes and ignore results after closing or hiding the viewer", async () => {
  const document = { hidden: false };
  const { createLiveFileProbe } = load("utils/liveFileProbe", {}, { document });
  const reads = [];
  const sizes = [];
  const errors = [];
  const probe = createLiveFileProbe(
    () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
    (size) => sizes.push(size),
    (error) => errors.push(error),
  );
  const pending = probe.refresh();
  for (let i = 0; i < 50; i++) void probe.refresh();
  assert.equal(reads.length, 1);
  reads[0].resolve(100);
  await Promise.resolve();
  assert.equal(reads.length, 2);
  reads[1].resolve(200);
  await pending;
  assert.deepEqual(sizes, [100, 200]);
  const failed = probe.refresh();
  reads[2].reject(new Error("offline"));
  await failed;
  assert.deepEqual(errors, ["offline"]);
  document.hidden = true;
  await probe.refresh();
  assert.equal(reads.length, 3);
  document.hidden = false;
  const reopened = probe.refresh();
  probe.dispose();
  reads[3].resolve(1);
  await reopened;
  assert.deepEqual(sizes, [100, 200]);
});

test("a late start reply cannot reactivate an interrupted recording", async () => {
  const { RecordingStarts } = load("utils/recordingStarts");
  const starts = new RecordingStarts();
  let release;
  const pending = starts.start("a", "first", () => new Promise((resolve) => { release = resolve; }));
  await assert.rejects(starts.start("a", "duplicate", async () => "duplicate"), /already starting/);
  assert.equal(await starts.start("b", "second", async () => "second"), "second");
  starts.interrupt("a", "first", "write failed");
  release("first");
  await assert.rejects(pending, /write failed/);
  await assert.rejects(starts.start("a", "retry", async () => { throw new Error("offline"); }));
  const next = starts.start("a", "next", async () => "next");
  starts.interrupt("a", "first", "late event");
  assert.equal(await next, "next");
});

test("a failed Antigravity tool and a nested conversation ID survive batching", () => {
  const { AgentStreamParser, StreamingMessageBuilder, sessionIdFromUpdates } = load("agent/agentStreamParser");
  const parser = new AgentStreamParser();
  const builder = new StreamingMessageBuilder();
  const updates = [
    { event: "init", init: { conversation_id: "resume-me" } },
    { event: "step_update", step: { step_type: "tool", step_index: 2, state: "FAILED" } },
    { event: "result", result: { status: "DONE", response: "answer", conversation_id: "resume-me" } },
  ].map((event) => parser.parseLine(JSON.stringify(event)));
  const batch = { kind: "batch", updates };
  const messages = builder.apply([], batch);
  assert.equal(messages[0].content, "answer");
  assert.equal(messages[0].toolCalls[0].status, "error");
  assert.equal(sessionIdFromUpdates([batch], null), "resume-me");
  assert.equal(sessionIdFromUpdates([updates[0]], null), "resume-me");
  assert.equal(sessionIdFromUpdates([updates[2]], null), "resume-me");
  assert.equal(sessionIdFromUpdates([{ kind: "done" }], "existing"), "existing");
});

test("notification details stay in the app, while click routing keeps the ID", () => {
  const sent = [];
  const attention = load("stores/attention", {
    "@tauri-apps/api/core": { invoke: async (method, payload) => {
      if (method === "send_desktop_notification") sent.push(payload);
    } },
    react: {},
    "../utils/appStorage": { safeStorageSetItem() {} },
  });
  const details = { reason: "SECRET command", sessionName: "SECRET name", projectTitle: "SECRET project" };
  attention.setSessionAttention("a", "error", details);
  attention.setSessionAttention("b", "needs_input", details);
  attention.setSessionAttention("c", "done", details);
  assert.deepEqual(sent.map((item) => item.sessionId), ["a", "b"]);
  assert.equal(attention.getSessionAttention("a").reason, details.reason);
  attention.setAttentionNotificationMode("all");
  attention.setSessionAttention("d", "done", details);
  assert.equal(sent[2].sessionId, "d");
  assert.ok(!JSON.stringify(sent).includes("SECRET"));
  attention.setAttentionNotificationMode("off");
  attention.setSessionAttention("e", "error", details);
  assert.equal(sent.length, 3);
});

test("a linked checkout wins over stale roots, and an unavailable tab has no root", () => {
  const { localWorkspaceRoot, projectIdFromWorkspaceKey } = load("utils/workspaceFiles");
  const view = { codeEditorRootDir: "/main", fileExplorerRootDir: "/main" };
  for (const path of ["/linked A", "/linked:B"]) {
    const session = { cwd: "/main", worktree: { path } };
    assert.equal(localWorkspaceRoot(session, view, "/main"), path);
    const browsed = { ...view, browsedFromWorktree: path, fileExplorerRootDir: "/other" };
    assert.equal(localWorkspaceRoot(session, browsed, "/main"), "/other");
    assert.equal(localWorkspaceRoot(session, { ...browsed, browsedFromWorktree: "/different" }), path);
    assert.equal(localWorkspaceRoot({ ...session, worktreeUnavailable: true }, browsed), "");
    assert.equal(projectIdFromWorkspaceKey("project:wt:" + path), "project");
    assert.equal(localWorkspaceRoot({ ...session, worktreeUnavailable: true }, view, "/main"), "");
  }
  assert.equal(projectIdFromWorkspaceKey("ssh:project:host"), "project");
  assert.equal(localWorkspaceRoot(null, view, null), "/main");
});

test("asset recovery preserves local edits and refuses incomplete unlocks", () => {
  const { hasLockedContent, unlockContent } = load("utils/lockedContent");
  const locked = { id: "locked", content: "enc:v1:" + "A".repeat(40) };
  const edit = { id: "plain", content: "unsaved" };
  const fresh = [{ id: "locked", content: "restored" }, { id: "plain", content: "old" }];
  assert.ok(hasLockedContent(locked));
  assert.ok(!hasLockedContent({ content: "enc:v1:example" }));
  assert.throws(() => unlockContent([locked], []));
  assert.throws(() => unlockContent([locked], [locked]));
  assert.deepEqual(unlockContent([locked, edit], fresh), [fresh[0], edit]);
});

test("saving serializes snapshots and does not clear a newer or reopened model", async () => {
  const { queueEditorWrite } = load("utils/editorWrites");
  let version = 1;
  let live = {
    uri: "file:///test", getVersionId: () => version, getValue: () => String(version),
    isDisposed: () => false,
  };
  const log = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const writing = new Promise((resolve) => { started = resolve; });
  const save = () => queueEditorWrite(live, () => live, async (snapshot) => {
    log.push("write " + snapshot.contents);
    started();
    await gate;
    if (snapshot.isCurrentRevision()) log.push("clean " + snapshot.contents);
  });
  const first = save();
  await writing;
  version++;
  const second = save();
  await Promise.resolve();
  assert.deepEqual(log, ["write 1"]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(log, ["write 1", "write 2", "clean 2"]);
  await queueEditorWrite(live, () => live, async (snapshot) => {
    live = { ...live };
    assert.equal(snapshot.isCurrentRevision(), false);
  });
  await assert.rejects(queueEditorWrite(live, () => live, async () => { throw new Error("offline"); }));
  await save();
  assert.equal(log.at(-1), "clean 2");
});

test("global recent slots stay stable across reactivation, replacement, closes and resizing", () => {
  const { recentSlots } = load("utils/recentSessions");
  const order = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
  const original = recentSlots([], order, 12);
  assert.deepEqual(original, order.slice(0, 8));
  const recent = ["C", "A", "D", "E", "F", "G", "H", "B", "I"];
  assert.deepEqual(recentSlots(original, recent, 8), original);
  const added = ["I", ...recent.slice(0, 8)];
  const replaced = recentSlots(original, added, 8);
  assert.deepEqual(replaced, ["A", "I", "C", "D", "E", "F", "G", "H"]);
  assert.deepEqual(recentSlots(replaced, recent, 8), original);
  const compact = recentSlots(replaced, added, 3);
  assert.deepEqual(compact, ["A", "I", "C"]);
  assert.deepEqual(recentSlots(compact, added, 8), replaced);
  assert.deepEqual(recentSlots(replaced, [], 8), []);
});

test("global recents resolve across projects, ignore background output and follow SSH reconnects", () => {
  const { resolveRecents, rememberSession, sessionKey } = load("utils/recentSessions");
  const a = { id: "1", projectId: "work", persistId: "shell" };
  const b = { id: "2", projectId: "other", persistId: "shell" };
  const c = { id: "3", projectId: "work", persistId: "logs" };
  const order = [a, b].reduce(rememberSession, []);
  assert.deepEqual(resolveRecents([c, a], order, null), [a]);
  assert.deepEqual(resolveRecents([a, b, { ...c, runningCommand: "watch" }], order, "2"), [b, a]);
  assert.deepEqual(resolveRecents([a, b, c], order, "1"), [a, b]);
  const next = { ...b, id: "new-pty" };
  assert.equal(sessionKey(b), sessionKey(next));
  assert.deepEqual(resolveRecents([a, c, next], order, "1"), [a, next]);
  for (const patch of [{ closing: true }, { exited: true }, { connectionState: "disconnected" }, { connectionState: "reconnecting" }]) {
    assert.deepEqual(resolveRecents([a, { ...b, ...patch }, c], order, "1"), [a]);
  }
});

test("the recent bar has no terminal close handler", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const bar = app.match(/<RecentSessionBar\b[\s\S]*?\/>/)?.[0] ?? "";
  assert.match(bar, /onDismiss=\{dismissRecentTab\}/);
  assert.doesNotMatch(bar, /onClose|handleCloseSession|removeSessionFromState|closeSession/);
  const component = readFileSync(new URL("../src/components/RecentSessionBar.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(component, /close_session|kill_persistent_session|detach_session|stop_session_recording/);
});

test("removing active and background shortcuts keeps full history, live terminals and tray intact", () => {
  const { rememberSession, resolveRecents, savedRecents, setRecentTabDismissed, visibleRecentTabs } =
    load("utils/recentSessions");
  const active = { id: "1", projectId: "work", persistId: "shell", persistent: true };
  const ssh = { id: "2", projectId: "server", persistId: "shell", sshTarget: "dev@staging" };
  const temp = { id: "3", projectId: "", persistId: "one-off", temporary: {} };
  const sessions = [active, ssh, temp];
  const initial = [temp, ssh, active].reduce(rememberSession, []);
  const live = resolveRecents(sessions, initial, active.id);
  let history = setRecentTabDismissed(initial, active, true);
  assert.deepEqual(visibleRecentTabs(live, history), [ssh, temp]);
  assert.deepEqual(visibleRecentTabs(live, initial), sessions);
  assert.equal(rememberSession(history, active), history);
  assert.equal(setRecentTabDismissed(history, active, true), history);
  history = setRecentTabDismissed(history, ssh, true);
  history = setRecentTabDismissed(history, temp, true);
  assert.deepEqual(visibleRecentTabs(live, history), []);
  assert.deepEqual(resolveRecents(sessions, history, active.id), sessions);
  assert.deepEqual(savedRecents(history).map((s) => s.projectId), ["work", "server"]);
  const restored = JSON.parse(JSON.stringify(savedRecents(history)));
  const reconnected = [active, { ...ssh, id: "new-pty" }];
  assert.deepEqual(visibleRecentTabs(reconnected, restored), []);
  assert.deepEqual(visibleRecentTabs(live, setRecentTabDismissed(history, active, false)), [active]);
  assert.deepEqual(visibleRecentTabs(live, rememberSession(history, ssh)), [ssh]);
  // With no terminal focused in between, choosing the latest one changes no history.
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const select = app.match(/const selectSessionById = useCallback\([\s\S]*?\n  \}, \[\]\);/)?.[0] ?? "";
  assert.match(select, /\n    setRecentSessionKeys\(\(prev\) => setRecentTabDismissed\(prev, session, false\)\);/);
  assert.deepEqual(visibleRecentTabs(live, rememberSession(history, temp)), [temp]);
});

test("temporary focus affects only live recents and cannot evict saved keys", () => {
  const { rememberSession, savedRecents, resolveRecents } = load("utils/recentSessions");
  const regular = Array.from({ length: 50 }, (_, i) => ({ id: String(i), projectId: "work", persistId: String(i) }));
  const saved = regular.reduce(rememberSession, []);
  const temp = { id: "51", temporary: {}, projectId: "", persistId: "ephemeral" };
  const mixed = rememberSession(saved, temp);
  assert.equal(mixed[0].persistId, temp.persistId);
  assert.deepEqual(savedRecents(mixed), saved);
  assert.equal(rememberSession(mixed, temp), mixed);
  assert.deepEqual(resolveRecents([regular[0], temp], mixed, null), [temp, regular[0]]);
  assert.deepEqual(resolveRecents([regular[0]], savedRecents(mixed), null), [regular[0]]);
});

test("Ctrl+Tab traverses a frozen history, skipping terminals closed mid-gesture", () => {
  const { cycleRecent } = load("utils/recentSessions");
  const live = ["a", "b", "c", "d"];
  let cycle = cycleRecent(null, live, "a", 1);
  assert.equal(cycle.selected, "b");
  cycle = cycleRecent(cycle, ["a", "d", "new", "b"], "a", 1);
  assert.equal(cycle.selected, "d");
  assert.equal(cycleRecent(cycle, live, "a", -1).selected, "c");
  assert.equal(cycleRecent(cycle, live, "a", 1).selected, "a");
  assert.equal(cycleRecent(null, live, "a", -1).selected, "d");
  assert.equal(cycleRecent(null, ["b", "a", "c"], "b", 1).selected, "a");
  assert.equal(cycleRecent(null, live, null, 1).selected, "a");
  assert.equal(cycleRecent(null, live, null, -1).selected, "d");
  assert.equal(cycleRecent(cycle, [], "a", 1), null);
});

test("temporary choices use the shell location, isolate SSH, and deduplicate local home", () => {
  const { temporaryDestinations, temporaryPath, shouldPersistSession } =
    load("utils/temporaryTerminals", { "./sshCommands": load("utils/sshCommands") });
  const home = "/Users/demo/";
  const local = { path: "/Users/demo", sshTarget: null };
  const host = { home, sshTarget: "dev@staging", localPath: "/Users/demo/app" };
  assert.deepEqual(temporaryDestinations({ home, localPath: home }), [local]);
  assert.deepEqual(temporaryDestinations({ home, localPath: "/checkout" }), [
    { path: "/checkout", sshTarget: null }, local,
  ]);
  assert.deepEqual(temporaryDestinations({ ...host, projectTarget: "other", projectRemotePath: "/wrong" }),
    [{ path: "~", sshTarget: host.sshTarget }, local]);
  assert.equal(temporaryDestinations({ ...host, projectTarget: host.sshTarget, projectRemotePath: "/project" })[0].path, "/project");
  const [remote, fallback] = temporaryDestinations({
    ...host, sshRootDir: "/root", sshReportedCwd: "/workspace/services/api",
  });
  assert.equal(remote.path, "/workspace/services/api");
  assert.deepEqual(fallback, local);
  assert.equal(temporaryPath({ temporary: remote, cwd: home }), remote.path);
  assert.equal(temporaryPath({ temporary: local, cwd: home }, home), "~");
  assert.equal(shouldPersistSession({ temporary: remote }), false);
  assert.equal(shouldPersistSession({ persistent: false }), true);
  assert.equal(shouldPersistSession({ closing: true }), false);
  const { localWorkspaceRoot } = load("utils/workspaceFiles");
  assert.equal(localWorkspaceRoot({ temporary: local }, {}, "/unrelated"), local.path);
});

test("temporary SSH opens an interactive shell at the literal path or fails closed", { skip: process.platform === "win32" }, () => {
  const ssh = load("utils/sshCommands");
  const { temporaryCommand } = load("utils/temporaryTerminals", { "./sshCommands": ssh });
  const sshTarget = ssh.sshTargetFromCommandLine("ssh -p 2222 -l dev staging tmux attach");
  assert.equal(sshTarget, "ssh://dev@staging:2222");
  assert.equal(temporaryCommand({ path: "/", sshTarget: null }), null);
  assert.equal(temporaryCommand({ path: "~", sshTarget }), "ssh -t -- ssh://dev@staging:2222");
  assert.throws(() => temporaryCommand({ sshTarget: "-bad", path: "/" }));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agents-ui-temp-shell-")));
  const folder = "a  folder 'with' spaces and $HOME";
  try {
    mkdirSync(join(home, folder));
    const launch = (path) => {
      const command = ssh.ensureSshKeepAliveOptions(temporaryCommand({ path, sshTarget }));
      assert.doesNotMatch(command, /tmux/);
      const stub = 'ssh() { for arg do :; done; /bin/sh -c "$arg"; }';
      return spawnSync("/bin/sh", ["-c", stub + "\n" + command], {
        env: { HOME: home, SHELL: "/bin/sh", PATH: "/bin:/usr/bin" },
        cwd: home, input: "pwd -P\nexit\n", encoding: "utf8", timeout: 3000,
      });
    };
    for (const dir of ["~/" + folder, join(home, folder), folder]) {
      const result = launch(dir);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), join(home, folder));
    }
    const missing = launch("~/missing");
    assert.equal(missing.status, 1, missing.stderr);
    assert.equal(missing.stdout, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("SSH agent startup runs only in the intended directory", { skip: process.platform === "win32" }, () => {
  const { buildSshAgentCommandAtRemoteDir, ensureSshKeepAliveOptions } = load("utils/sshCommands");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agents-ui-ssh-test-")));
  const folder = "a  project 'with' spaces";
  try {
    mkdirSync(join(home, folder));
    const launch = (remoteDir) => {
      const command = buildSshAgentCommandAtRemoteDir({
        target: "test-host", remoteDir, agentCommand: "pwd -P",
      });
      assert.equal(ensureSshKeepAliveOptions(command), command);
      // The local stub executes only the final quoted argument. No SSH
      // process, user login profile, network access or real agent is involved.
      const stub = 'ssh() { for arg do :; done; /bin/sh -c "$arg"; }';
      return spawnSync("/bin/sh", ["-c", stub + "\n" + command], {
        env: { HOME: home, SHELL: "/bin/sh", PATH: "/bin:/usr/bin" },
        encoding: "utf8", timeout: 3000,
      });
    };
    for (const dir of ["~/" + folder, join(home, folder)]) {
      const result = launch(dir);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), join(home, folder));
    }
    const missing = launch("~/missing");
    assert.equal(missing.status, 1, missing.stderr);
    assert.equal(missing.stdout, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("opening terminals outside a project or checkout does not inherit folder-specific actions", () => {
  const { isWithinLocalFolder } = load("utils/workspaceFiles");
  assert.ok(isWithinLocalFolder("/main", "/main/"));
  assert.ok(isWithinLocalFolder("/main/src", "/main"));
  assert.ok(isWithinLocalFolder("/etc", "/"));
  assert.ok(!isWithinLocalFolder("/other", "/main"));
  assert.ok(!isWithinLocalFolder("/main-other", "/main"));
  assert.ok(!isWithinLocalFolder("/main/../other", "/main"));
  assert.ok(!isWithinLocalFolder("/etc", null));
});

function folders(invoke = () => assert.fail("Unexpected folder request")) {
  return load("utils/folders", { "@tauri-apps/api/core": { invoke } });
}

test("local Go to Folder uses resolved roots and bounded completion without contacting SSH", async () => {
  const calls = [];
  const { openFolder, folderNames, folderRequest } = folders(async (command, args) => {
    calls.push({ command, ...args });
    if (args.path === "/denied") throw new Error("Permission denied");
    if (command === "list_directories") return { entries: [{ name: "Team A" }, { name: "Team B" }] };
    if (command === "open_local_folder") return { path: "/private/tmp", entries: [] };
    assert.fail("unexpected request");
  });
  const live = () => true;
  assert.deepEqual(await openFolder(null, folderRequest("../tmp", "/usr"), live),
    { path: "/private/tmp", entries: [] });
  assert.deepEqual(await folderNames(null, folderRequest("~//work", "/"), live), ["Team A", "Team B"]);
  assert.equal(await openFolder(null, "~", () => false), null);
  assert.deepEqual(await folderNames(null, "/", () => false), []);
  await assert.rejects(openFolder(null, "/denied", live), /Permission denied/);
  assert.deepEqual(calls, [
    { command: "open_local_folder", path: "/tmp" },
    { command: "list_directories", path: "~/work" },
    { command: "open_local_folder", path: "~" },
    { command: "list_directories", path: "/" },
    { command: "open_local_folder", path: "/denied" },
  ]);
});

test("SSH Go to Folder lists the requested directory without needing access to any parent", async () => {
  const calls = [];
  const { folderRequest, listSshFolder } = folders(async (command, args) => {
    calls.push({ command, ...args });
    if (args.path === "/workspace") throw new Error("Permission denied");
    if (args.path === "/workspace/team service") return [{ name: "notes.txt" }];
    assert.fail("Unexpected ancestor lookup");
  });
  const request = folderRequest("/workspace//docs/../team service/", "/home/ops");
  const result = await listSshFolder("ops@prod", request, false, () => true);
  assert.deepEqual(result, { path: "/workspace/team service", entries: [{ name: "notes.txt" }] });
  assert.deepEqual(calls, [{
    command: "ssh_list_fs_entries", target: "ops@prod",
    root: result.path, path: result.path, background: false,
  }]);
  await assert.rejects(listSshFolder("ops@prod", "/workspace", false, () => true), /Permission denied/);
});

test("SSH paths preserve literal names and expand ~ on the remote host", async () => {
  const { folderRequest, folderCrumbs, listSshFolder, folderCompletion, matchingFolders } =
    folders(async (command, args) => {
      if (command === "ssh_default_root") {
        assert.equal(args.path, "~/docs");
        return "/home/ops/docs";
      }
      assert.equal(args.path, "/home/ops/docs");
      assert.equal(args.background, true);
      return [];
    });
  const result = await listSshFolder("prod", folderRequest("~/docs", "/"), true, () => true);
  assert.equal(result.path, "/home/ops/docs");
  assert.equal(folderRequest("../../../../", "/home/ops"), "/");
  assert.equal(folderRequest(" ./team\\data ", "/prod"), "/prod/ ./team\\data ");
  assert.throws(() => folderRequest("~another", "/home/ops"));
  assert.throws(() => folderRequest("/broken\0path", "/"));
  assert.deepEqual(folderCrumbs("/prod/www").map((entry) => entry.path), ["/", "/prod", "/prod/www"]);
  assert.deepEqual(folderCompletion("/prod/te", "/home/ops"), { parent: "/prod", prefix: "/prod/", partial: "te" });
  assert.deepEqual(folderCompletion("~", "/srv"), { parent: "~/", prefix: "~/", partial: "" });
  assert.deepEqual(matchingFolders(["team a", ".hidden", "docs"], "/prod/", "te"), ["/prod/team a/"]);
  assert.deepEqual(matchingFolders([".hidden"], "~/", "."), ["~/.hidden/"]);
});

test("a superseded SSH request cannot replace the tree or start another listing", async () => {
  let current = true;
  let listings = 0;
  const { listSshFolder } = folders(async (cmd) => {
    current = false;
    if (cmd === "ssh_default_root") return "/home/ops";
    listings++;
    return [];
  });
  assert.equal(await listSshFolder("prod", "~", false, () => current), null);
  assert.equal(listings, 0);
  current = true;
  assert.equal(await listSshFolder("prod", "/srv", false, () => current), null);
  assert.equal(listings, 1);
});

test("local shortcuts stay separate from each SSH target and effective user", () => {
  const { localPlacesKey, sshPlacesKey, parsePlaces, visitFolder } = folders();
  assert.notEqual(localPlacesKey, sshPlacesKey("prod", "ops"));
  assert.notEqual(sshPlacesKey("prod", "ops"), sshPlacesKey("prod", "dev"));
  assert.notEqual(sshPlacesKey("prod", "ops"), sshPlacesKey("dev", "ops"));
  assert.equal(sshPlacesKey("prod", null), null);
  assert.deepEqual(parsePlaces("bad"), { pins: [], recent: [] });
  let places = parsePlaces(JSON.stringify({ pins: ["/srv", "/srv", null, "../bad", "/a/..", ""] }));
  for (const dir of ["/", "/a", "/b", "/c", "/d", "/e", "/f", "/b"]) places = visitFolder(places, dir);
  assert.deepEqual(places, { pins: ["/srv"], recent: ["/b", "/f", "/e", "/d", "/c", "/a"] });
});

test("local and SSH tabs retain their original file scope across tree switches and restore", () => {
  const { tabFileRoot } = folders();
  assert.equal(tabFileRoot("/home/ops/todo", "/home/ops", "/workspace"), "/home/ops");
  assert.equal(tabFileRoot("/workspace/api/file", "/workspace", "/home/ops"), "/workspace");
  assert.equal(tabFileRoot("/srv/notes", undefined, "/srv"), "/srv");
  assert.equal(tabFileRoot("/srv2/notes", "/srv", "/home"), "/home");
  assert.equal(tabFileRoot("/srv/../notes", "/srv", "/home"), "/home");
  assert.equal(tabFileRoot("/notes", "/../", "/home"), "/home");
});

test("workspace storage restores local, worktree and SSH folders and file roots without saving drafts", () => {
  const app = ts.createSourceFile("App.tsx", readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const helpers = new Set([
    "coerceFileExplorerPersistedState", "coerceCodeEditorPersistedState", "sanitizeFileExplorerPersistedStateForStorage",
    "sanitizeCodeEditorPersistedStateForStorage", "shouldPersistWorkspaceView", "loadWorkspaceViewStorageV1",
    "buildWorkspaceViewStorageV1",
  ]);
  const source = app.statements.filter((s) => ts.isFunctionDeclaration(s) && helpers.has(s.name?.text))
    .map((s) => s.getText()).join("\n");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  let raw = "";
  const { save, restore } = new Function("localStorage", "STORAGE_WORKSPACE_VIEW_BY_KEY", "tabFileRoot",
    "projectIdFromWorkspaceKey", outputText + "\nreturn {save: buildWorkspaceViewStorageV1, restore: loadWorkspaceViewStorageV1};")(
    { getItem: () => raw }, "test", folders().tabFileRoot, load("utils/workspaceFiles").projectIdFromWorkspaceKey,
  );
  const view = (root) => ({
    projectId: "proj", fileExplorerOpen: true, fileExplorerRootDir: root, codeEditorRootDir: root,
    fileExplorerPersistedState: { root, expandedDirs: [root], dirStateByPath: { [root]: ["cached-entry"] } },
    codeEditorPersistedState: { activePath: "/home/ops/todo", tabs: [
      { path: "/home/ops/todo", fileRoot: "/home/ops", viewerKind: "text", content: "private-draft", dirty: true, loadedMtimeMs: 42 },
    ] },
  });
  raw = JSON.stringify(save({
    proj: view("/Users/dev"),
    "proj:wt:/checkout": { ...view("/private/tmp"), browsedFromWorktree: "/checkout" },
    "temporary:anonymous": view("/temporary-folder"),
    "ssh:proj:prod": view("/workspace"), "ssh:proj:test": view("/srv"),
  }, new Set(["proj"])));
  assert.doesNotMatch(raw, /temporary-folder|temporary:anonymous|private-draft|cached-entry|loadedMtimeMs/);
  const { views } = restore();
  assert.equal(views["ssh:proj:prod"].fileExplorerRootDir, "/workspace");
  assert.equal(views["ssh:proj:test"].fileExplorerRootDir, "/srv");
  assert.equal(views["ssh:proj:prod"].codeEditorPersistedState.tabs[0].fileRoot, "/home/ops");
  assert.equal(views.proj.fileExplorerRootDir, "/Users/dev");
  assert.equal(views.proj.codeEditorPersistedState.tabs[0].fileRoot, "/home/ops");
  const { localWorkspaceRoot } = load("utils/workspaceFiles");
  assert.equal(localWorkspaceRoot({ worktree: { path: "/checkout" } }, views["proj:wt:/checkout"]), "/private/tmp");
  raw = raw.replaceAll('"fileRoot":', '"sshRoot":');
  assert.equal(restore().views["ssh:proj:prod"].codeEditorPersistedState.tabs[0].fileRoot, "/home/ops");
});
