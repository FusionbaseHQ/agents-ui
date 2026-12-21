#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/utils/workspaceWriter.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "cjs", tsconfigRaw: {} });
const mod = {};
new Function("module", code)(mod);
const { createWorkspaceWriter } = mod.exports;

const workspace = () => ({
  schemaVersion: 1, activeProjectId: "a", activeSessionByProject: { a: "1" },
  projects: [{ id: "a", note: "x".repeat(1024 * 1024) }, { id: "b" }],
  sessions: [], prompts: [], secureStorageMode: "keychain", environments: [],
  assets: [], vncCredentials: [], assetSettings: {}, agentShortcutIds: [],
});

test("switches send only selection, new or edited fields always save a full snapshot", async () => {
  const calls = [];
  const save = createWorkspaceWriter("page", async request => { calls.push(request); },
    async request => { calls.push(request); return true; });
  let state = workspace();
  await save(state, true);
  assert.equal(calls[0].state, state);
  for (let i = 1; i < 200; i++) {
    state = { ...state, activeProjectId: i % 2 ? "b" : "a", activeSessionByProject: { a: "1", b: String(i) } };
    await save(state, true);
    assert.deepEqual(calls[i], {
      writer: "page", baseRevision: i, revision: i + 1,
      activeProjectId: state.activeProjectId, activeSessionByProject: state.activeSessionByProject,
    });
    assert.ok(JSON.stringify(calls[i]).length < 160);
  }
  for (const key of ["projects", "sessions", "prompts", "environments", "assets", "vncCredentials",
                      "assetSettings", "agentShortcutIds", "extra"]) {
    state = { ...state, [key]: [] };
    await save(state, true);
    assert.equal(calls.at(-1).state, state);
  }
  delete state.extra;
  await save(state, true);
  assert.equal(calls.at(-1).state, state);
  state = { ...state, secureStorageMode: "plaintext" };
  await save(state, true);
  assert.equal(calls.at(-1).state, state);
  await save(state); // shutdown or urgent save
  assert.equal(calls.at(-1).state, state);
});

test("a missing base retries the same revision and a late reply cannot resurrect old data", async () => {
  const calls = [];
  let release;
  const save = createWorkspaceWriter("page", async request => { calls.push(request); },
    request => { calls.push(request); return new Promise(resolve => { release = resolve; }); });
  const a = workspace(), b = { ...a, activeProjectId: "b" };
  await save(a, true);
  const retry = save(b, true);
  release(false);
  await retry;
  assert.equal(calls[2].revision, calls[1].revision);
  assert.equal(calls[2].state, b);
  const late = save(a, true);
  const c = { ...a, projects: [{ id: "c" }], activeProjectId: "c" };
  await save(c, true);
  release(false);
  await late;
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1).state, c);
  const next = save(c, true);
  assert.equal(calls.at(-1).baseRevision, 4);
  release(true);
  await next;
});

test("quit waits for the newest save even when the previous snapshot fails", async () => {
  const pending = [];
  const save = createWorkspaceWriter("page", () => new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
  }), () => assert.fail("unexpected delta"));
  await save.settled();
  const first = save(workspace());
  let closed = false;
  const flush = save.settled().then(() => { closed = true; });
  const second = save(workspace());
  pending[0].reject(new Error("first failed"));
  await assert.rejects(first, /first failed/);
  assert.equal(closed, false);
  pending[1].resolve();
  await Promise.all([flush, second]);
  assert.equal(closed, true);
  const last = save(workspace());
  pending[2].reject(new Error("disk full"));
  await assert.rejects(last, /disk full/);
  await assert.rejects(save.settled(), /disk full/);
});

test("a failed save never becomes the base for a later selection", async () => {
  let attempts = 0;
  const save = createWorkspaceWriter("page", async () => {
    if (++attempts === 1) throw Error("disk busy");
  }, () => assert.fail("no saved snapshot"));
  const state = workspace();
  await assert.rejects(save(state, true), /disk busy/);
  await save(state, true);
  assert.equal(attempts, 2);
});
