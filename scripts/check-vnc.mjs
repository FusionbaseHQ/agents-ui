#!/usr/bin/env node
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

// Use the TypeScript implementation directly, without starting Tauri or a desktop server.
const bundle = buildSync({
  stdin: {
    contents: 'export * from "../canvas/windowGeometry"; export * from "./remoteDesktop"; export * from "./displayLayout"; export * from "./nativeDamage"; export * from "./commits"; export * from "./vncTypes";',
    resolveDir: fileURLToPath(new URL("../src/vnc/", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  tsconfigRaw: {},
});
const {
  dragRect, resizeEdges, windowRect, applyDisplaySettings, remoteDesktopControls,
  retainedVncIdentity, connectionPasswords, bindRemoteKeyboard, canReceiveClipboard,
  displayRect, dragDisplay, displaysFor, framebufferPoint, observeScreenLayout, parseScreens, nativeDamage, observeFramebuffer,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const saved = { host: "test.local", port: 5900, username: "test", sshTarget: "machine", tls: true,
  credentialId: "saved", trustedCertFingerprint: "pin" };
const keep = { credentialId: "saved", trustedCertFingerprint: "pin" };
assert.deepEqual(retainedVncIdentity(saved, { ...saved, host: "TEST.local", viewOnly: true }), keep);
assert.deepEqual(retainedVncIdentity(saved, { ...saved, username: "different" }), { ...keep, credentialId: null });
for (const change of [{ host: "other.local" }, { port: 6000 }, { tls: false }, { sshTarget: null }, { sshTarget: "other" }]) {
  assert.deepEqual(retainedVncIdentity(saved, { ...saved, ...change }), { credentialId: null, trustedCertFingerprint: null });
}
const passwords = connectionPasswords();
const login = { password: "one-use fixture", rememberWith: "keychain" };
passwords.set(saved, login);
assert(!JSON.stringify(saved).includes("one-use fixture"));
assert.equal(passwords.take({ ...saved }), undefined);
assert.deepEqual(passwords.take(saved), login);
assert.equal(passwords.take(saved), undefined);

// A visible background window must not write to the system clipboard or
// retain keyboard modifiers when the user switches panes.
{
  const canvas = new EventTarget();
  const doc = { hasFocus: () => true, activeElement: canvas };
  const host = { ownerDocument: doc, contains: element => element === canvas };
  const events = [];
  const remote = { viewOnly: false, _keyboard: { _allKeysUp: () => events.push("keyup") } };
  assert.equal(canReceiveClipboard(host, remote), true);
  doc.activeElement = null;
  assert.equal(canReceiveClipboard(host, remote), false);
  doc.activeElement = canvas;
  doc.hasFocus = () => false;
  assert.equal(canReceiveClipboard(host, remote), false);
  doc.hasFocus = () => true;
  const unbind = bindRemoteKeyboard(canvas, remote, () => {
    events.push("release");
    canvas.dispatchEvent(new Event("blur"));
  });
  const escape = altKey => Object.assign(new Event("keydown", { cancelable: true }),
    { key: "Escape", ctrlKey: true, altKey });
  assert.equal(canvas.dispatchEvent(escape(false)), true);
  assert.equal(canvas.dispatchEvent(escape(true)), false);
  assert.deepEqual(events, ["release", "keyup"]);
  applyDisplaySettings(remote, { viewOnly: true });
  assert.equal(canReceiveClipboard(host, remote), false);
  unbind();
  canvas.dispatchEvent(new Event("blur"));
  assert.equal(canvas.dispatchEvent(escape(true)), true);
  assert.deepEqual(events, ["release", "keyup", "keyup"]);
}

const pane = { width: 900, height: 640 };
const start = { x: 120, y: 70, width: 600, height: 450 };
assert.deepEqual(windowRect(pane, start, true), { x: 0, y: 0, ...pane });
assert.deepEqual(windowRect(pane, start, false), start);
assert.deepEqual(dragRect(pane, start, "move", -999, 999), { ...start, x: 5, y: 185 });
assert.deepEqual(dragRect(pane, start, "nw", 35, 18), { x: 155, y: 88, width: 565, height: 432 });

for (const size of [pane, { width: 210, height: 160 }]) {
  const box = windowRect(size, start, false);
  for (const edge of resizeEdges) {
    for (const delta of [15, -1000, 1000]) {
      const r = dragRect(size, box, edge, delta, delta);
      assert.ok(r.x >= 5 && r.x + r.width <= size.width - 5, edge);
      assert.ok(r.y >= 5 && r.y + r.height <= size.height - 5, edge);
      assert.ok(r.width >= Math.min(320, size.width - 10), edge);
      assert.ok(r.height >= Math.min(220, size.height - 10), edge);
      if (!edge.includes("w")) assert.equal(r.x, box.x);
      if (!edge.includes("n")) assert.equal(r.y, box.y);
      if (!edge.includes("e")) assert.equal(r.x + r.width, box.x + box.width);
      if (!edge.includes("s")) assert.equal(r.y + r.height, box.y + box.height);
    }
  }
}

const rfb = { clipViewport: true };
applyDisplaySettings(rfb, {});
assert.equal(rfb.scaleViewport, true);
assert.equal(rfb.showDotCursor, true);
assert.equal(rfb.compressionLevel, 1);
applyDisplaySettings(rfb, { scaleMode: "actual", qualityLevel: 8, compressionLevel: 4 });
assert.equal(rfb.scaleViewport, false);
assert.equal(rfb.clipViewport, false);
assert.equal(rfb.compressionLevel, 4);
applyDisplaySettings(rfb, { scaleMode: "remote-resize" });
assert.equal(rfb.resizeSession, true);
applyDisplaySettings(rfb, { scaleMode: "fit" });
assert.equal(rfb.resizeSession, false);

// Coordinates are framebuffer pixels regardless of the viewport, scroll or zoom.
const packets = [];
const socket = { send: (bytes) => packets.push([...bytes]) };
let writable = true;
const viewer = remoteDesktopControls(
  () => ({ width: 3840, height: 2160 }),
  () => writable ? { rfb, socket } : null,
);
assert.ok(viewer.move(257, 513));
assert.ok(viewer.click(5000, 2160, "right"));
assert.ok(viewer.click(-1, -1, "middle", true));
assert.ok(viewer.scroll(12, 34, 0, -100));
assert.equal(viewer.move(NaN, 0), false);
writable = false;
assert.equal(viewer.click(12, 34), false);
assert.equal(viewer.sendKey("Enter"), false);
assert.deepEqual(packets, [
  [5, 0, 1, 1, 2, 1],
  [5, 4, 14, 255, 8, 111], [5, 0, 14, 255, 8, 111],
  [5, 2, 0, 0, 0, 0], [5, 0, 0, 0, 0, 0],
  [5, 2, 0, 0, 0, 0], [5, 0, 0, 0, 0, 0],
  [5, 8, 0, 12, 0, 34], [5, 0, 0, 12, 0, 34],
]);
const dual = { width: 7680, height: 2160 };
const halves = displaysFor(dual, null, "auto");
assert.deepEqual(halves, [
  { x: 0, y: 0, width: 3840, height: 2160 },
  { x: 3840, y: 0, width: 3840, height: 2160 },
]);
assert.equal(displaysFor({ width: 3440, height: 1440 }, null, "auto").length, 1);
assert.equal(displaysFor({ width: 5760, height: 1080 }, null, "auto").length, 3);
assert.equal(displaysFor(dual, null, 1).length, 1);
const thirds = displaysFor({ width: 4097, height: 2048 }, null, 3);
assert.equal(thirds[2].x + thirds[2].width, 4097);
assert.equal(thirds[1].x + thirds[1].width, thirds[2].x);

const rect = { left: 100.25, top: 71.5, width: 960, height: 540 };
assert.deepEqual(framebufferPoint(halves[1], rect, 580.25, 341.5), { x: 5760, y: 1080 });
assert.deepEqual(framebufferPoint(halves[1], rect, -100, 1000), { x: 3840, y: 2159 });
assert.deepEqual(framebufferPoint(halves[1], rect, 1060.25, 0), { x: 7679, y: 0 });
assert.deepEqual(framebufferPoint(halves[1], { ...rect, left: -230, top: -50, width: 3840, height: 2160 }, 170, 125),
  { x: 4240, y: 175 });

// The decoder may be called several times for the same fragmented rectangle.
const packet = new Uint8Array(36);
packet[0] = 2;
const data = new DataView(packet.buffer);
[0, 0, 3600, 2160, 3600, 160, 4080, 2000].forEach((value, i) => {
  data.setUint16(8 + 16 * Math.floor(i / 4) + 2 * (i % 4), value);
});
const decoder = {
  _FBU: { ...dual, x: 0, y: 0 },
  _sock: { rQlen: 23, rQpeek8: () => packet[0], rQslice: (start, end) => packet.subarray(start, end) },
  _handleExtendedDesktopSize() { return this._sock.rQlen === packet.length; },
  resizeSession: true,
};
const original = decoder._handleExtendedDesktopSize;
const updates = [];
const unsubscribe = observeScreenLayout(decoder, (layout) => updates.push(layout));
assert.equal(decoder._handleExtendedDesktopSize(), false);
assert.equal(updates.length, 0);
decoder._sock.rQlen = packet.length;
assert.ok(decoder._handleExtendedDesktopSize());
assert.equal(decoder.resizeSession, false);
assert.deepEqual(displaysFor(dual, updates[0], "auto")[1], { x: 3600, y: 160, width: 4080, height: 2000 });
assert.deepEqual(displaysFor(dual, updates[0], 2), halves);
assert.deepEqual(parseScreens(packet, 4000, 2000), []);
decoder._FBU.x = decoder._FBU.y = 1;
decoder._handleExtendedDesktopSize();
assert.equal(updates.length, 1);
unsubscribe();
assert.equal(decoder._handleExtendedDesktopSize, original);

for (const count of [2, 3]) {
  const aspect = 16 / 9;
  for (const tiled of [false, true]) {
    const descriptors = Array.from({ length: count }, (_, index) => ({ index, count, aspect, gridAspect: aspect, tiled }));
    const stored = descriptors.map(placement => displayRect(pane, placement, null));
    const original = structuredClone(stored);
    for (const height of [46, 61]) {
      const short = { width: 240, height };
      for (const preferred of [null, stored]) {
        const tiles = descriptors.map((placement, i) => displayRect(short, placement, preferred?.[i] ?? null));
        for (const [i, tile] of tiles.entries()) {
          assert.ok(tile.width >= 70 && tile.height >= 36, "each display has a reachable caption");
          assert.ok(tile.y >= 5 && tile.y + tile.height <= height - 5);
          assert.ok(tile.x >= 5 && tile.x + tile.width <= short.width - 5);
          for (const next of tiles.slice(i + 1)) assert.ok(tile.x + tile.width <= next.x);
          assert.deepEqual(dragDisplay(short, tile, "se", -80, -60, aspect), tile);
        }
      }
    }
    assert.deepEqual(stored, original);
    assert.deepEqual(descriptors.map((placement, i) => displayRect(pane, placement, stored[i])), original);
  }
  for (const size of [pane, { width: 550, height: 900 }, { width: 1500, height: 420 }]) {
    const descriptors = Array.from({ length: count }, (_, index) => ({ index, count, aspect, gridAspect: aspect, tiled: true }));
    const tiles = descriptors.map((placement) => displayRect(size, placement, null));
    for (const [i, tile] of tiles.entries()) {
      for (const other of tiles.slice(i + 1)) {
        assert.ok(tile.x + tile.width <= other.x || tile.y + tile.height <= other.y);
      }
      for (const edge of [...resizeEdges, "move"]) {
        for (const delta of [80, -400, 2000]) {
          const r = dragDisplay(size, tile, edge, delta, delta, aspect);
          assert.ok(Math.abs((r.width - 2) / aspect - (r.height - 39)) < 1, edge);
          assert.ok(r.x >= 5 && r.x + r.width <= size.width - 5, edge);
          assert.ok(r.y >= 5 && r.y + r.height <= size.height - 5, edge);
        }
      }
    }
  }
}
// Test the native projection without a browser or a real remote machine.
const tasks = [];
globalThis.window = { setTimeout(fn) { return tasks.push(fn); } };
async function drain() {
  while (tasks.length) await tasks.shift()();
}
const reads = [], uploads = [];
const copies = [];
const context = {
  drawImage(_, x, y, w, h, dx, dy, dw, dh) {
    assert.deepEqual([x, y, w, h], [dx, dy, dw, dh]);
    copies.push([x, y, w, h]);
  },
  getImageData(x, y, w, h) {
    reads.push([x, y, w, h]);
    return { data: new Uint8ClampedArray(w * h * 4) };
  },
};
const originalDraw = context.drawImage;
const desktop = { ...dual, getContext() { return context; } };
const clean = () => ({ left: 65535, top: 65535, right: 0, bottom: 0 });
const display = {
  _target: desktop, _backbuffer: { ...dual }, _targetCtx: context, _damageBounds: clean(),
  _damage(x, y, w, h) {
    const bounds = this._damageBounds;
    bounds.left = Math.min(bounds.left, x);
    bounds.top = Math.min(bounds.top, y);
    bounds.right = Math.max(bounds.right, x + w);
    bounds.bottom = Math.max(bounds.bottom, y + h);
  },
  drawImage(img, x, y) { this._damage(x, y, img.width, img.height); },
  flip() {
    const { left, top, right, bottom } = this._damageBounds;
    const rect = [left, top, right - left, bottom - top];
    context.drawImage(this._backbuffer, ...rect, ...rect);
    this._damageBounds = clean();
  },
};
const originals = { ...display };
let rejectJpeg = false;
let blocked = null;
const mirror = nativeDamage(desktop, "id", async packet => {
  const header = [...new Uint32Array(packet.buffer, 0, 7)];
  uploads.push(header);
  if (rejectJpeg && header[0] >>> 31) throw new Error("Unsupported JPEG");
  if (blocked) await blocked;
}, assert.fail);
const detach = observeFramebuffer(desktop, { _display: display }, undefined, () => mirror);
mirror.damage(0, 0, 1, 1);
await drain();
assert.equal(uploads.length, 30);
assert.equal(reads.reduce((sum, [, , w, h]) => sum + w * h, 0), 7680 * 2160);
display._damage(10, 10, 3, 5);
display._damage(7600, 2100, 5, 3);
display.flip();
assert.deepEqual(copies, [[10, 10, 3, 5], [7600, 2100, 5, 3]]);
await drain();
assert.deepEqual(reads.slice(30), [[10, 10, 3, 5], [7600, 2100, 5, 3]]);
const jpeg = { width: 200, height: 100, src: "data: image/jpeg;base64,/9j/" };
display.drawImage(jpeg, 3820, 100);
display.flip();
await drain();
assert.equal(reads.length, 32);
assert.deepEqual(uploads.at(-1), [0x80000002, 7680, 2160, 3820, 100, 200, 100]);
// A more recent write anywhere in a compressed operation invalidates replay.
display.drawImage(jpeg, 3820, 100);
display._damage(3840, 110, 5, 5);
display.flip();
await drain();
assert.deepEqual(reads.slice(-2), [[3820, 100, 20, 100], [3840, 100, 180, 100]]);
rejectJpeg = true;
display.drawImage(jpeg, 250, 10);
display.flip();
await drain();
assert.deepEqual(uploads.at(-1), [2, 7680, 2160, 250, 10, 200, 100]);
let resume;
blocked = new Promise(resolve => { resume = resolve; });
mirror.damage(100, 100, 10, 10);
const busy = drain();
const count = uploads.length;
for (let i = 0; i < 200; i++) mirror.damage(i, 10, 10, 10);
assert.equal(uploads.length, count);
desktop.width = 500;
desktop.height = 400;
mirror.damage(1, 1, 2, 2);
resume();
await busy;
assert.equal(uploads.length, count + 1);
assert.deepEqual(uploads.at(-1), [2, 500, 400, 0, 0, 500, 400]);
mirror.dispose();
detach();
assert.equal(context.drawImage, originalDraw);
assert.equal(display._damage, originals._damage);
assert.equal(display.drawImage, originals.drawImage);
mirror.damage(0, 0, 100, 100);
assert.equal(tasks.length, 0);
// A constantly changing framebuffer should become eligible as soon as the
// last initial tile is acknowledged, even when the dirty queue never empties.
let primedAt = 0, sent = 0;
const busyMirror = nativeDamage(desktop, "id", async () => {
  sent++;
  if (sent < 4) busyMirror.damage(sent, 1, 1, 1);
}, assert.fail, () => { primedAt = sent; });
busyMirror.damage(0, 0, 500, 400);
await drain();
assert.equal(primedAt, 1);
assert.equal(sent, 4);
busyMirror.dispose();
// A mid-flip attach must preserve a preceding change inside the union.
// Splitting on the basis of matching outer bounds alone would lose it.
Object.assign(desktop, dual);
display._damage(3120, 705, 30, 30);
const changes = [];
const release = observeFramebuffer(desktop, { _display: display }, (...box) => changes.push(box));
function corners() {
  display._damage(0, 0, 20, 20);
  display._damage(7660, 2140, 20, 20);
  display._damage(3, 1, 8, 8);
  display.flip();
}
corners();
assert.deepEqual(changes.splice(0), [[0, 0, 7680, 2160]]);
corners();
assert.deepEqual(changes.splice(0).sort((a, b) => a[0] - b[0]), [[0, 0, 20, 20], [7660, 2140, 20, 20]]);
for (let i = 0; i < 3000; i++) display._damage(i * 2, 0, 1, 1);
corners();
assert.deepEqual(changes.splice(0), [[0, 0, 7680, 2160]]);
// Even a same-aspect resize must copy the entire committed change.
display._backbuffer.width = desktop.width = 8000;
corners();
assert.deepEqual(changes.splice(0), [[0, 0, 7680, 2160]]);
release();
assert.equal(context.drawImage, originalDraw);
Object.assign(desktop, { width: 500, height: 400 });
// Verify the real display bindings use a single stream for both crops,
// return to the committed noVNC master on failure, and ignore stale callbacks.
const viewsCode = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/vnc/displayViews.ts", import.meta.url))],
  bundle: true, write: false, format: "cjs", tsconfigRaw: {}, external: ["@tauri-apps/api/core"],
}).outputFiles[0].text;
let channel, attaches = 0, fallbackPackets = 0;
const binding = { exports: {} };
new Function("require", "module", viewsCode)(name => {
  assert.equal(name, "@tauri-apps/api/core");
  return { Channel: class {}, async invoke(command, args) {
    if (command === "native_canvas_stream") {
      assert.equal(args.bridge, "bridge");
      channel = args.status;
      attaches++;
      return true;
    }
    assert.equal(command, "native_canvas_pixels");
    fallbackPackets++;
  } };
}, binding);
class Crop extends EventTarget {
  style = {};
  ready = false;
  getContext() { return { drawImage() {} }; }
  closest() { return { dataset: { vncSessionId: "test" } }; }
  toggleAttribute(key, value) { if (key === "data-video-ready") this.ready = value; }
  removeAttribute(key) { this.toggleAttribute(key, false); }
}
Object.assign(window, { addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame = fn => tasks.push(fn);
globalThis.cancelAnimationFrame = () => {};
globalThis.MutationObserver = class { observe() {} disconnect() {} };
const crops = [0, 250].map(x => ({ canvas: new Crop(), screen: { x, y: 0, width: 250, height: 400 } }));
const unbind = binding.exports.bindDisplayViews({ ...desktop, style: {} }, crops, {}, {}, "bridge");
const signal = (canvas, name) => canvas.dispatchEvent(Object.assign(new Event(name), { detail: true }));
for (const { canvas } of crops) signal(canvas, "canvas-video");
assert.equal(attaches, 1);
channel.onmessage(true);
assert.ok(crops.every(c => c.canvas.ready));
for (const { canvas } of crops) signal(canvas, "canvas-present");
await drain();
assert.equal(fallbackPackets, 0);
channel.onmessage(false);
assert.ok(crops.every(c => !c.canvas.ready));
await drain();
assert.equal(fallbackPackets, 1);
assert.ok(crops.every(c => c.canvas.ready));
unbind();
channel.onmessage(true);
assert.ok(crops.every(c => !c.canvas.ready));
delete globalThis.MutationObserver;
delete globalThis.requestAnimationFrame;
delete globalThis.cancelAnimationFrame;
delete globalThis.window;
console.log("VNC detection, geometry, display settings, pointer messages and native damage delivery passed.");
