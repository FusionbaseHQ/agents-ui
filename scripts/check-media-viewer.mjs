#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: ["NativePlayer", "surface", "timecode", "types"]
      .map(name => 'export * from "./' + name + '";').join("\n"),
    resolveDir: fileURLToPath(new URL("../src/fileViewer/media/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", tsconfigRaw: {},
});
const { NativePlayer, projectSurface, mediaKind, timecode, parseTimecode, frameAt } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

test("automatic media mode recognizes local and SSH paths by final extension", () => {
  for (const ext of ["mOV", "mp4", "m4v", "3GP", "webm", "MKV"]) {
    assert.equal(mediaKind("/a project/part #1." + ext), "video");
  }
  for (const ext of ["Mp3", "m4A", "aac", "wav", "flac", "aiff", "opus", "caf"]) {
    assert.equal(mediaKind("/a project/track." + ext), "audio");
  }
  for (const name of ["sample.mov.json", "mov", "video.mp4/cover.png", "video.mp4~", "audio.mp33"]) {
    assert.equal(mediaKind(name), null);
  }
});

test("the playhead advances at real presentation boundaries, including long holds", () => {
  const boundaries = [2.002, 2.035366, 2.135466, 2.15215];
  assert.equal(frameAt(60, boundaries, 2), 60);
  assert.equal(frameAt(60, boundaries, 2.002), 61);
  assert.equal(frameAt(60, boundaries, 2.13), 62);
  assert.equal(frameAt(60, boundaries, 2.15215), 64);
  assert.equal(frameAt(null, [], 2.01), null);
});

test("fractional and long media timecodes round-trip without a 60-second field", () => {
  assert.equal(timecode(0), "00:00.000");
  assert.equal(timecode(59.9999), "01:00.000");
  assert.equal(timecode(3599.9999), "01:00:00.000");
  assert.equal(timecode(450000.125), "125:00:00.125");
  for (const ms of [1, 2002, 96010, 7_000_123, 700_000_321]) {
    assert.equal(Math.round(parseTimecode(timecode(ms / 1000)) * 1000), ms);
  }
  for (const bad of ["-1", "x", "1:2:3:4", "01:60", "2:60:00", "1e10", "", "Infinity"]) {
    assert.equal(parseTimecode(bad), null);
  }
});

const source = { root: "/project", path: "/project/film.mp4", target: "test-host" };
const listeners = { onOpen: assert.fail, onState: assert.fail, onHide: assert.fail, onError: assert.fail };

test("a late SSH open is released without attaching a player to another tab", async t => {
  const calls = [];
  let resolve;
  const opened = new Promise(done => { resolve = done; });
  globalThis.window = { __TAURI_INTERNALS__: {
    invoke: async (method, args) => {
      calls.push({ method, args });
      if (method === "open_media") return opened;
    },
  } };
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => { delete globalThis.window; delete globalThis.cancelAnimationFrame; });
  const player = new NativePlayer(source, {}, listeners);
  const pending = player.attach({}, {});
  player.dispose();
  resolve({ id: "late" });
  await pending;
  assert.deepEqual(calls, [
    { method: "open_media", args: source },
    { method: "release_media", args: { id: "late" } },
  ]);
});

test("only the newest scrub sample per display tick is sent, and release wins", async t => {
  const commands = [];
  let events;
  const states = [];
  let next = 0;
  const ticks = new Map();
  globalThis.window = { __TAURI_INTERNALS__: {
    invoke: async (method, args) => {
      if (method === "media_control") commands.push(args.command);
      if (method === "open_media") return { id: "view" };
      if (method === "attach_media") {
        events = args.events;
        return new Promise(() => {});
      }
    },
    transformCallback: () => 1,
  } };
  globalThis.requestAnimationFrame = cb => { ticks.set(++next, cb); return next; };
  globalThis.cancelAnimationFrame = token => ticks.delete(token);
  t.after(() => { delete globalThis.window; delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; });
  const session = {};
  const player = new NativePlayer(source, session, {
    ...listeners, onOpen() {}, onState: (s, clock) => { if (clock) states.push(s.time); },
  });
  void player.attach({}, {});
  await new Promise(resolve => setImmediate(resolve));
  for (let n = 0; n < 100; n++) player.scrub(n);
  assert.equal(ticks.size, 1);
  ticks.get(next)();
  ticks.clear();
  player.scrub(97);
  player.scrub(42);
  player.send({ kind: "seek", time: 12.25 });
  assert.equal(ticks.size, 0);
  assert.deepEqual(commands, [{ kind: "scrub", time: 99 }, { kind: "seek", time: 12.25 }]);
  // A clock sample or an old drag response already queued by the bridge
  // cannot move the playhead or the saved position back after release.
  events.onmessage({ time: 99, revision: 1, duration: 100 });
  events.onmessage({ time: 12.25, revision: 2, duration: 100, ready: true });
  events.onmessage({ time: 0, revision: 0, duration: 100 });
  assert.deepEqual(states, [12.25]);
  assert.equal(session.time, 12.25);
  assert.equal(player.loaded, true);
  // Volume drags should respond without waiting for the main queue.
  // Late acknowledgements must not reset the thumb or the running clock.
  const settings = { volume: 0.6, muted: false, speed: 1, repeat: false };
  player.send({ kind: "settings", value: settings });
  player.send({ kind: "settings", value: { ...settings, volume: 0.4 } });
  assert.equal(player.state.settings.volume, 0.4);
  events.onmessage({ time: 12.3, revision: 3, duration: 100, ready: true, settings });
  assert.equal(session.settings.volume, 0.4);
  assert.deepEqual(states, [12.25]);
  events.onmessage({ time: 12.35, revision: 4, duration: 100, ready: true, settings: { ...settings, volume: 0.4 } });
  assert.deepEqual(states, [12.25, 12.35]);
  player.dispose();
});

test("a panned native screen keeps its full frame and clips to the viewport and higher windows", t => {
  globalThis.innerWidth = 1200;
  globalThis.innerHeight = 900;
  globalThis.DOMRect = class {
    constructor(x, y, width, height) {
      Object.assign(this, { x, y, left:x, top:y, right:x+width, bottom:y+height, width, height });
    }
  };
  t.after(() => { delete globalThis.innerWidth; delete globalThis.innerHeight; delete globalThis.DOMRect; });
  function box(x, y, width, height, z = 0) {
    return { getBoundingClientRect: () => new DOMRect(x, y, width, height),
      offsetWidth: width, clientWidth: width, offsetHeight: height, clientHeight: height,
      contains: () => false, style: { zIndex: String(z) } };
  }
  const layer = box(220, 200, 300, 235, 8);
  const menu = box(180, 125, 140, 50);
  const viewport = box(150, 100, 550, 380);
  const item = { ...box(-100, 75, 920, 640, 3), closest: () => viewport };
  viewport.querySelectorAll = () => [layer, item, box(180, 100, 700, 500, 1)];
  const picture = { ...box(-90, 92, 910, 610), closest: selector => selector === ".canvasWindow" ? item : null };
  const geometry = projectSurface(picture, [menu], false);
  assert.deepEqual(geometry.frame, { x:-90, y:92, width:910, height:610 });
  assert.deepEqual(geometry.clip, { x:150, y:100, width:550, height:380 });
  assert.deepEqual(geometry.covers, [{ x:220, y:200, width:300, height:235 }, { x:180, y:125, width:140, height:50 }]);
  assert.deepEqual(projectSurface(picture, [], true).covers, []);
  globalThis.visualViewport = { offsetLeft: 120, offsetTop: 75, scale: 2 };
  t.after(() => { delete globalThis.visualViewport; });
  assert.deepEqual(projectSurface(picture, [menu], false), {
    width: 600, height: 450, frame: { x:-210, y:17, width:910, height:610 },
    clip: { x:30, y:25, width:550, height:380 },
    covers: [{ x:100, y:125, width:300, height:235 }, { x:60, y:50, width:140, height:50 }],
  });
});
