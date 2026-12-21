#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const { code } = transformSync(readFileSync(new URL("../src/utils/terminalClipboard.ts", import.meta.url), "utf8"),
  { loader: "ts", format: "cjs", tsconfigRaw: {} });

function fixture() {
  const writes = [], pastes = [];
  const screen = {
    contains: node => node === screen,
    getBoundingClientRect: () => ({ top: 50, left: 100, width: 400, height: 200 }),
  };
  const host = Object.assign(new EventTarget(), {
    querySelector: () => screen, contains: node => node === host,
    appendChild: node => { host.notice = node; },
  });
  const doc = Object.assign(new EventTarget(), {
    activeElement: host, hasFocus: () => true,
    createElement: () => ({ contains: () => false, setAttribute() {}, appendChild() {}, remove() { host.notice = null; } }),
  });
  const win = Object.assign(new EventTarget(), { setTimeout(fn) { win.expire = fn; } });
  const module = { exports: {} };
  const clipboard = { async writeText(text) { writes.push(text); }, readText: () => assert.fail("remote read") };
  new Function("module", "document", "window", "navigator", code)(module, doc, win, { platform: "MacIntel", clipboard });
  const term = {
    cols: 40, rows: 10, options: {}, modes: { mouseTrackingMode: "any" },
    buffer: { active: { viewportY: 7, getLine: () => ({ getCell: col => ({ getWidth: () => col === 3 ? 0 : 1 }) }) } },
    parser: { registerOscHandler(id, handler) {
      assert.equal(id, 52);
      term.offer = handler;
      return { dispose() { delete term.offer; } };
    } },
    hasSelection: () => !!term.text, getSelection: () => term.text,
    onSelectionChange() { return { dispose() {} }; },
    focus() {}, clearSelection() { term.text = ""; },
    select(col, row, count) { term.range = [col, row, count]; term.text = "selected"; },
    paste: text => pastes.push(text),
  };
  const dispose = module.exports.installTerminalClipboard(term, host);
  function fire(target, type, props) {
    const event = new Event(type, { cancelable: true });
    for (const [key, value] of Object.entries(props)) Object.defineProperty(event, key, { value });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  const key = mods => fire(host, "keydown", { key: "c", ...mods });
  const interact = () => fire(host, "mouseup", { isTrusted: true, button: 0 });
  return { ...module.exports, term, doc, host, win, writes, pastes, dispose, fire, key, interact, screen };
}

// Captured from a tmux 3.6a copy-mode selection with set-clipboard external.
const sample = ";SGVsbG8gdG11eCDwn5qA";

test("tmux and agent offers require a recent gesture, focus and explicit acceptance", () => {
  const { term, host, doc, writes, win, key, interact, dispose } = fixture();
  term.offer(sample);
  assert.ok(!host.notice);
  interact();
  doc.activeElement = null;
  term.offer(sample);
  assert.ok(!host.notice);
  doc.activeElement = host;
  term.offer(sample);
  assert.ok(host.notice);
  assert.deepEqual(writes, []);
  assert.ok(key({ metaKey: true }));
  assert.deepEqual(writes, ["Hello tmux 🚀"]);
  interact();
  term.offer("c;YWdlbnQ=");
  win.expire();
  key({ metaKey: true });
  assert.equal(writes.length, 1);
  interact();
  term.offer(sample);
  term.text = "local";
  key({ metaKey: true });
  assert.equal(writes.at(-1), "local");
  assert.equal(key({ ctrlKey: true }), false);
  dispose();
  assert.ok(!term.offer && !host.notice);
});

test("reject queries, clearing, wrong targets, invalid encodings, controls and oversized payloads", () => {
  const { decodeClipboardOffer: decode, dispose } = fixture();
  assert.equal(decode("c;YWdlbnQ="), "agent");
  for (const bad of ["c;?", ";?", "c;", "p;YQ==", "c;*&", "c;/w==", "c;Gw==", "c;AA==", ";" + "a".repeat(1_400_000)]) {
    assert.equal(decode(bad), null);
  }
  dispose();
});

test("local override accounts for scrollback, reverse drag, wide glyphs and redraws", () => {
  const { fire, host, screen, term, doc, key, writes, dispose } = fixture();
  const start = { target: screen, button: 0, clientX: 180, clientY: 74 };
  assert.equal(fire(host, "mousedown", start), false);
  assert.ok(fire(host, "mousedown", { ...start, altKey: true }));
  assert.ok(fire(doc, "mouseup", { button: 0, clientX: 129, clientY: 74 }));
  assert.deepEqual(term.range, [2, 8, 6]);
  term.text = "redrawn";
  key({ metaKey: true });
  assert.deepEqual(writes, ["selected"]);
  dispose();
});

test("paste uses the xterm path once and respects read-only panes", () => {
  const { fire, host, term, pastes, dispose } = fixture();
  const event = { clipboardData: { getData: () => "one\ntwo" } };
  assert.ok(fire(host, "paste", event));
  term.options.disableStdin = true;
  assert.ok(fire(host, "paste", event));
  assert.deepEqual(pastes, ["one\ntwo"]);
  dispose();
});
