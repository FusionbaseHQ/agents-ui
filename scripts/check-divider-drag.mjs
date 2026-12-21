#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

function load(path, globals) {
  const source = readFileSync(new URL("../src/" + path + ".ts", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "ts", format: "cjs", tsconfigRaw: {} });
  const result = {};
  new Function("module", ...Object.keys(globals), code)(result, ...Object.values(globals));
  return result.exports;
}

function drag(axis, capture = true) {
  const document = new EventTarget(), window = new EventTarget(), handle = new EventTarget();
  const frames = new Set(), calls = [];
  const original = { cursor: "auto", userSelect: "text", webkitUserSelect: "text" };
  const style = { ...original };
  document.body = { style };
  handle.setPointerCapture = id => {
    if (!capture) throw new Error("no capture");
    handle.pointer = id;
  };
  handle.hasPointerCapture = id => handle.pointer === id;
  handle.releasePointerCapture = () => { delete handle.pointer; };
  const { trackDivider } = load("utils/dividerDrag", {
    document, window, requestAnimationFrame(fn) { frames.add(fn); return fn; },
    cancelAnimationFrame(fn) { frames.delete(fn); },
  });
  const cleanup = trackDivider({
    currentTarget: handle, pointerId: 1, clientX: 24, clientY: 41, preventDefault() {},
  }, axis, delta => calls.push(delta), commit => calls.push(commit));
  assert.equal(style.userSelect, "none");
  assert.equal(style.webkitUserSelect, "none");
  assert.equal(handle.pointer, capture ? 1 : undefined);
  function emit(type, delta = 0, pointerId = 1) {
    const target = type === "blur" ? window : type === "lostpointercapture" ? handle : document;
    target.dispatchEvent(Object.assign(new Event(type), { clientX: 24 + delta, clientY: 41 - delta, pointerId }));
  }
  function done(expected) {
    emit("pointermove", 888);
    emit("pointerup", 888);
    cleanup();
    assert.equal(handle.pointer, undefined);
    assert.deepEqual(style, original);
    assert.equal(frames.size, 0);
    assert.deepEqual(calls, expected);
  }
  return { emit, frames, calls, cleanup, done };
}

test("divider bursts preview once per frame and release flushes the owner's last position", () => {
  const { emit, frames, calls, done } = drag("x");
  for (let i = 0; i < 1000; i++) emit("pointermove", i);
  emit("pointermove", 42, 2);
  emit("pointerup", 41, 2);
  assert.equal(frames.size, 1);
  assert.deepEqual(calls, []);
  for (const tick of frames) tick();
  frames.clear();
  assert.deepEqual(calls, [999]);
  emit("pointermove", 999);
  emit("pointerup", 300);
  done([999, 300, true]);
});

test("cancel, blur and lost capture save just the last preview, unmount discards it", () => {
  for (const type of ["pointercancel", "blur", "lostpointercapture", "unmount"]) {
    const { emit, cleanup, done } = drag("y", type !== "blur");
    emit("pointermove", 34);
    if (type === "unmount") cleanup();
    else emit(type);
    done(type === "unmount" ? [false] : [-34, true]);
  }
});

test("resizing a conversation preserves the reader's offset or follows the end and releases all deferred rows", () => {
  let resize;
  const { holdTranscript } = load("agent/transcriptResize", {
    ResizeObserver: class {
      constructor(fn) { resize = fn; }
      observe() {}
      disconnect() { resize = undefined; }
    },
  });
  const list = {
    isConnected: true, clientHeight: 200, scrollHeight: 1000, scrollTop: 225,
    getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
    querySelectorAll: () => rows,
  };
  const panel = { querySelector: () => list };
  let shift = 0;
  const rows = [0, 100, 200, 300, 400, 500].map(y => {
    const styles = new Map();
    return {
      isConnected: true, styles,
      style: { setProperty: styles.set.bind(styles), removeProperty: styles.delete.bind(styles) },
      classList: { contains: () => y !== 0 },
      getBoundingClientRect() {
        const top = y + shift - list.scrollTop;
        return { top, bottom: top + 100, height: 100 };
      },
    };
  });
  const finish = holdTranscript(panel, true);
  assert.deepEqual(rows.map(row => row.styles.size), [0, 2, 0, 0, 0, 2]);
  assert.equal(rows[1].styles.get("contain-intrinsic-block-size"), "100px");
  shift = 76;
  resize();
  assert.equal(list.scrollTop, 301);
  shift = -35;
  finish();
  assert.equal(list.scrollTop, 190);
  assert.ok(rows.every(row => !row.styles.size));
  assert.equal(resize, undefined);
  list.scrollTop = 797;
  const release = holdTranscript(panel, false);
  list.scrollHeight = 1200;
  release();
  assert.equal(list.scrollTop, 1200);
  assert.equal(resize, undefined);
});
