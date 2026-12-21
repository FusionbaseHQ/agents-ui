#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/utils/sessionRestore.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "cjs", tsconfigRaw: {} });
const mod = {};
new Function("module", code)(mod);
const { failedRestore, restoreInput, restoreBackgroundTabs, missingTerminals, RestoreProjects } = mod.exports;
const saved = Array.from({ length: 47 }, (_, i) => ({ persistId: "tab-" + i }));
const known = new Map(saved.map(({ persistId }, i) => [persistId, [String(i), i % 2 === 0]]));
const match = ([persistId, id, exited]) => ({ persistId, id, exited, adopted: true });

test("failed launches retain saved terminal identities, metadata and order without a live PTY", async () => {
  const tabs = [
    { restoreCommand: "npm test" },
    { persistent: true },
    { sshTarget: "dev@machine.test", sshRootDir: "/src", launchCommand: "ssh dev@machine.test" },
    { worktree: { path: "/checkout", branch: "topic" } },
    { worktree: { path: "/checkout" }, sshTarget: "dev@machine.test" },
  ].map((details, i) => ({
    ...details, persistId: "tab-" + i, projectId: "project", pinned: i === 0,
    sidebarOrder: i, cwd: "/project", createdAt: 123 + i, lastRecordingId: "rec-" + i,
  }));
  const shown = [];
  await restoreBackgroundTabs(tabs, new Map(), undefined,
    async tab => failedRestore(tab, "offline-" + tab.persistId, "Launch failed", !!tab.sshTarget),
    batch => shown.push(...batch), () => false);
  assert.equal(shown.length, tabs.length);
  for (const [i, tab] of shown.entries()) {
    for (const [key, value] of Object.entries(tabs[i])) assert.deepEqual(tab[key], value);
    assert.equal(tab.connectionState, "disconnected");
    assert.equal(tab.restoreUnavailable, true);
    assert.equal(tab.exited, true);
    assert.equal(tab.worktreeUnavailable, !!tab.worktree);
    assert.equal(tab.manualReconnectAvailable, i !== 4);
    assert.equal(restoreInput(tab), null);
  }
  const current = new Map(shown.map(tab => [tab.id, tab]));
  assert.deepEqual(await missingTerminals(() => current, () => assert.fail("no backend for a placeholder")), []);
});

test("restoring a saved command never types it into an already attached or exited terminal", () => {
  const fresh = { restoreCommand: "  npm\r\ntest  ", backendAttachment: { adopted: false } };
  assert.equal(restoreInput(fresh), "npm test");
  assert.equal(restoreInput({ ...fresh, persistent: true }), null);
  assert.equal(restoreInput({ ...fresh, exited: true }), null);
  assert.equal(restoreInput({ ...fresh, launchCommand: "npm test" }), null);
  assert.equal(restoreInput({ ...fresh, backendAttachment: { adopted: true } }), null);
});

test("deleting a project during adoption closes only its pending PTYs and skips later launches", async () => {
  const tabs = saved.slice(0, 9).map((tab, i) => ({ ...tab, projectId: i % 2 ? "gone" : "keep" }));
  const pending = new Set(tabs.map((_, i) => String(i)));
  const closed = [], launched = [], shown = [], groups = [];
  const scope = new RestoreProjects(tabs, known, pending, id => closed.push(id));
  await restoreBackgroundTabs(tabs, known, async claims => {
    groups.push(claims.map(([, id]) => id));
    scope.remove("gone");
    return claims.map(match);
  }, async (tab, attached) => {
    launched.push(tab.persistId);
    const id = attached?.id ?? known.get(tab.persistId)[0];
    pending.delete(id);
    return { ...tab, id };
  }, batch => shown.push(...batch.filter(tab => scope.accept(tab, tab.id))),
  () => false, tab => scope.includes(tab));
  assert.deepEqual(groups, [["0", "1", "2", "3"], ["4", "6"]]);
  assert.deepEqual(launched, ["tab-0", "tab-2", "tab-4", "tab-6", "tab-8"]);
  assert.deepEqual(shown.map(tab => tab.id), ["0", "2", "4", "6", "8"]);
  assert.deepEqual(closed, ["1", "3", "5", "7"]);
  assert.equal(pending.size, 0);
});

test("a late launch or delayed publish after deletion cannot reopen a tab or close another project's PTY", () => {
  const fresh = { persistId: "fresh", projectId: "removed" };
  const shared = { ...saved[0], projectId: "removed" };
  const survivor = { ...shared, projectId: "survivor" };
  const held = { ...saved[1], projectId: "removed" };
  const vnc = { ...saved[2], projectId: "removed", sessionKind: "vnc" };
  const closed = [];
  const scope = new RestoreProjects([fresh, shared, survivor, held, vnc], known, new Set(["0", "2"]), id => closed.push(id));
  assert.equal(scope.accept(held, "1"), true);
  scope.remove("removed");
  assert.equal(scope.accept(fresh, "late"), false);
  assert.equal(scope.accept(held, "1"), false);
  assert.equal(scope.accept(held, "1"), false);
  assert.equal(scope.accept(vnc, "2"), false);
  assert.equal(scope.accept(shared, "0"), false);
  assert.equal(scope.accept(survivor, "0"), true);
  assert.deepEqual(closed, ["late", "1"]);
});

test("wake health checks skip VNC and preserve terminals opened, closed or draining during IPC", async () => {
  const live = new Map([
    ["shell", { id: "shell" }],
    ["draining", { id: "draining" }],
    ["closed", { id: "closed" }],
    ["ssh", { id: "ssh" }],
    ["vnc", { id: "vnc", sessionKind: "vnc" }],
    ["done", { id: "done", exited: true }],
  ]);
  const recovered = [];
  const missing = await missingTerminals(() => live, async ids => {
    assert.deepEqual(ids, ["shell", "draining", "closed", "ssh"]);
    live.set("new", { id: "new" });
    live.delete("closed");
    live.get("ssh").connectionState = "reconnecting";
    return ids.map(id => [id, id === "draining" ? 628 : null]);
  }, (id, through) => recovered.push([id, through]));
  assert.deepEqual(missing, [live.get("shell")]);
  assert.deepEqual(recovered, [["draining", 628]]);
  live.clear();
  assert.deepEqual(await missingTerminals(() => live, assert.fail, assert.fail), []);
});

test("recovery groups preserve order and check the exact backend, persistent ID and exit state", async () => {
  const claims = [], individual = [], groups = [];
  await restoreBackgroundTabs(saved, known, async batch => {
    claims.push(batch);
    const entries = batch.map(match);
    if (claims.length === 2) {
      entries[0] = null;
      entries[1].id = "replacement";
      entries[2].persistId = "other";
      entries[3].exited = !entries[3].exited;
    }
    return entries;
  }, async (tab, attached) => {
    if (!attached) individual.push(tab.persistId);
    return tab;
  }, (items, remaining) => groups.push({ items, remaining }), () => false);
  assert.deepEqual(groups.flatMap(g => g.items), saved);
  assert.deepEqual(individual, saved.slice(4, 8).map(s => s.persistId));
  assert.equal(claims.length, 12);
  assert.equal(groups.length, 12);
  assert.equal(groups.at(-1).remaining, 0);
});

test("an interrupted response uses ordinary restore and never adopts VNC or unavailable worktrees", async () => {
  const items = [saved[0], saved[1], { ...saved[2], sessionKind: "vnc" }, { ...saved[3], worktree: {} }];
  const single = [], published = [], requested = [];
  await restoreBackgroundTabs(items, known, async claims => {
    requested.push(claims.map(c => c[0]));
    throw Error("interrupted");
  }, async (tab, attachment) => {
    assert.equal(attachment, undefined);
    single.push(tab);
    return tab;
  }, batch => published.push(...batch), () => false);
  assert.deepEqual(requested, [["tab-0", "tab-1"]]);
  assert.deepEqual(single, items);
  assert.deepEqual(published, items);
});

test("a slow launch leaves earlier shells available and cancellation stops later launches", async () => {
  let release, cancelled = false;
  const wait = new Promise(resolve => { release = resolve; });
  const attempts = [], published = [];
  const done = restoreBackgroundTabs(saved, new Map(), undefined, async item => {
    attempts.push(item);
    if (attempts.length === 2) await wait;
    return item;
  }, (items, remaining) => published.push({ items, remaining }), () => cancelled);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(published, [{ items: [saved[0]], remaining: saved.length - 1 }]);
  cancelled = true;
  release();
  await done;
  assert.deepEqual(attempts, saved.slice(0, 2));
  assert.equal(published.length, 1);
});
