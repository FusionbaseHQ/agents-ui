#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/utils/paletteResults.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "cjs", tsconfigRaw: {} });
let now = 0;
const mod = {};
new Function("module", "performance", code)(mod, { now: () => now });
const { layoutResults, visibleResults, searchHistories } = mod.exports;

test("variable height palette rows cover the viewport and preserve the active descendant", () => {
  const { rows, sections } = layoutResults([7, 243, 1638, 24].map((n, i) => ({
    label: String(i), items: Array.from({ length: n }, (_, j) => ({
      id: i + "-" + j, subtitle: j % 3 ? "two" : "", terminalMatch: j % 5 ? "three" : "",
    })),
  })));
  assert.equal(rows.length, 1912);
  assert.deepEqual(rows.slice(0, 4).map(r => r.height), [30, 58, 58, 44]);
  for (let offset = 0; offset < rows.at(-1).top; offset += 133) {
    const active = rows[(offset * 151) % rows.length];
    const visible = sections.flatMap(s => visibleResults(s.items, offset, active));
    const expected = rows.filter(r => (r.top + r.height >= offset && r.top < offset + 400) || r === active);
    assert.ok(expected.every(r => visible.includes(r)));
    assert.ok(visible.length < 32);
    assert.equal(new Set(visible).size, visible.length);
    assert.ok(visible.every((r, i) => !i || visible[i-1].index < r.index));
  }
});

test("a native miss is definitive, only absent records fall back and cached text survives query changes", async () => {
  const ids = Array.from({ length: 1025 }, (_, i) => String(i));
  const reads = [], lengths = [], cache = new Map(), batches = [];
  const native = async keys => {
    lengths.push(keys.length);
    return Object.fromEntries(keys.filter(k => k !== "700").map(k => [k, k === "600" ? "hit" : null]));
  };
  const lookup = id => { reads.push(id); return "İ".repeat(90) + "terminal 🚀"; };
  for (const q of ["term", "🚀"]) {
    await searchHistories(ids, q, native, lookup, cache, () => true, (results, done) => batches.push([results, done]));
  }
  assert.deepEqual(reads, ["700"]);
  assert.deepEqual(lengths, [512, 512, 1, 512, 512, 1]);
  assert.deepEqual(batches.map(b => b[1]), [false, true, false, true]);
  assert.equal(batches[0][0]["600"], "hit");
  assert.ok(!Object.hasOwn(batches[0][0], "700"));
  assert.match(batches[1][0]["700"], /terminal 🚀$/);
  assert.match(batches[3][0]["700"], /terminal 🚀$/);
  assert.equal(batches[3][0]["23"], null);
});

test("unmounted and disposed sessions don't stall the search or poison later reads", async () => {
  const cache = new Map(), messages = [];
  let ready = false;
  for (const q of ["term", "terminal"]) {
    await searchHistories(["gone", "opening", "ready"], q, undefined, id => {
      if (!ready && id === "gone") throw Error("terminal disposed");
      return !ready && id === "opening" ? "" : "terminal " + id;
    }, cache, () => true, (results, done) => messages.push([{ ...results }, done]));
    ready = true;
  }
  assert.deepEqual(messages, [
    [{ gone: null, opening: null, ready: "terminal ready" }, true],
    [{ gone: "terminal gone", opening: "terminal opening", ready: "terminal ready" }, true],
  ]);
});

test("fallback work yields, publishes early and a replacement query stops the original scan", async () => {
  let current = true;
  const seen = [], messages = [];
  const read = id => { seen.push(id); now += 4; return "matching text"; };
  const run = searchHistories(["a", "b", "c"], "match", async () => { throw Error("offline"); }, read,
    new Map(), () => current, (results, complete) => {
      messages.push([Object.keys(results), complete]);
      current = false;
    });
  await run;
  assert.deepEqual(seen, ["a"]);
  assert.deepEqual(messages, [[["a"], false]]);
  await searchHistories(["a", "b", "c"], "match", undefined, read, new Map(), () => true,
    (results, complete) => messages.push([Object.keys(results), complete]));
  assert.deepEqual(messages.at(-1), [["a", "b", "c"], true]);
});
