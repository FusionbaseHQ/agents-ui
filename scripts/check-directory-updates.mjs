#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/utils/directoryUpdates.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "cjs", tsconfigRaw: {} });
const mod = {};
new Function("module", code)(mod);
const { createDirectoryReader, removedDirectories, DirectoryRequests, DirectoryRows, directorySubtrees } = mod.exports;

const file = (name, isDir = false) => ({ name, path: "/" + name, size: 0, isDir });
const folder = name => file(name, true);
const state = (...entries) => ({ entries });
const result = (revision, entries, prefix = 0, suffix = 0) => ({ revision, entries, prefix, suffix });

function scanTransport() {
  const { code } = transformSync(readFileSync(new URL("../src/utils/workspaceFileScan.ts", import.meta.url), "utf8"),
    { loader: "ts", format: "cjs", tsconfigRaw: {} });
  const mod = {}, waiting = [], cancelled = [];
  new Function("module", "require", code)(mod, () => ({
    Channel: class { constructor(receive) { this.send = receive; } },
    invoke(name, data) {
      if (name === "cancel_workspace_scan") {
        cancelled.push(data.id);
        return Promise.resolve();
      }
      assert.equal(name, "scan_workspace_files");
      return new Promise((resolve, reject) => waiting.push({ ...data, resolve, reject }));
    },
  }));
  return { scan: mod.exports.scanWorkspaceFiles, waiting, cancelled };
}

test("closing the workspace picker before the start reply cancels only its own request", async () => {
  const { scan, waiting, cancelled } = scanTransport();
  const pages = [];
  const first = scan("/old", "ssh-host", null, page => pages.push(page));
  first();
  const next = scan("/new ", null, null, page => pages.push(page));
  waiting[1].resolve(2);
  waiting[0].resolve(1);
  await Promise.resolve();
  waiting[0].channel.send({ done: true, paths: ["/old/wrong"] });
  waiting[1].channel.send({ done: false, paths: ["/new /first"] });
  waiting[1].channel.send({ done: true, paths: ["/new /final"] });
  next();
  assert.equal(waiting[1].root, "/new ");
  assert.deepEqual(cancelled, [1]);
  assert.deepEqual(pages.flatMap(p => p.paths), ["/new /first", "/new /final"]);
});

test("a superseded file query ignores late pages and surfaces the current error", async () => {
  const { scan, waiting, cancelled } = scanTransport();
  const pages = [];
  const close = scan("/p", null, "ab", page => pages.push(page));
  waiting[0].resolve(1);
  await Promise.resolve();
  close();
  close();
  scan("/p", null, "abc", page => pages.push(page));
  waiting[0].channel.send({ paths: ["/p/abc-old"], done: true });
  waiting[1].reject(Error("not valid UTF-8"));
  await Promise.resolve();
  assert.deepEqual(cancelled, [1]);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].done, true);
  assert.match(pages[0].error, /not valid UTF-8/);
});

test("manual reads supersede stale watcher results, repeated notifications cause one trailing read", async () => {
  const requests = new DirectoryRequests();
  const waiting = [];
  const read = createDirectoryReader(() => new Promise(resolve => waiting.push(resolve)));
  const old = requests.poll("/");
  const slow = read("/", "/", null, undefined, true);
  const fresh = requests.load("/");
  const opened = read("/", "/", null, undefined, false);
  for (let i = 0; i < 50; i++) assert.equal(requests.poll("/"), undefined);
  waiting[1](result(2, [file("new")]));
  const entries = (await opened).entries;
  assert.ok(requests.current(fresh));
  assert.equal(requests.finish(fresh), true);
  const after = requests.poll("/");
  const newest = read("/", "/", null, entries, true);
  assert.equal(waiting.length, 3);
  waiting[0](result(1, [file("old")]));
  await slow;
  assert.equal(requests.current(old), false);
  assert.equal(requests.finish(old), false);
  assert.ok(requests.current(after));
  assert.equal(read("/", "/", null, entries, true), newest);
  waiting[2](result(3, [file("latest")]));
  assert.equal((await newest).entries[0].name, "latest");
  assert.equal(requests.finish(after), false);
  const left = requests.load("/path");
  requests.clear();
  const right = requests.load("/path");
  assert.equal(requests.current(left), false);
  requests.invalidate("/path");
  assert.equal(requests.current(right), false);
});

test("rename and deletion cancel descendants without affecting similarly named neighbors", () => {
  const requests = new DirectoryRequests();
  const old = requests.load("/root/docs");
  const child = requests.poll("/root/docs/manual");
  const other = requests.load("/root/docs2");
  requests.poll("/root/docs/manual");
  const matches = directorySubtrees(["/root/docs", "/root/samples"]);
  assert.deepEqual(requests.invalidateMatching(matches), new Set([old.path, child.path]));
  assert.equal(requests.current(old), false);
  assert.equal(requests.finish(child), false);
  assert.equal(requests.current(other), true);
  assert.equal(matches("/root/samples/nested/dir"), true);
  assert.equal(matches("/root/docs2/nested/dir"), false);
  assert.equal(matches("/root"), false);
  const reopened = requests.load(child.path);
  assert.equal(requests.current(child), false);
  assert.equal(requests.current(reopened), true);
});

test("recursive saved entries cannot cause a render loop", () => {
  const rows = new DirectoryRows(true, "/", new Set(["/a"]), {
    "/": state(folder("a")), "/a": state(folder("a"), file("end")),
  }, "");
  assert.deepEqual(rows.slice(0, 3).map(row => row.entry.name), ["a", "a", "end"]);
});

test("foreground and concurrent explorer listings use the correct immutable base and SSH priority", async () => {
  const calls = [];
  const original = [folder("a"), folder("b"), file("c")];
  const replies = [result(3, original), result(3, [], 3), result(4, [folder("d")], 1, 1),
    result(5, []), result(6, original)];
  const read = createDirectoryReader(async params => {
    calls.push(params);
    return replies.shift();
  });
  const first = await read("/", "/", "host", undefined, false);
  assert.deepEqual(calls[0], { target: "host", root: "/", path: "/", background: false, revision: 0 });
  const poll = base => read("/", "/", "host", base, true);
  const same = await poll(first.entries);
  assert.equal(first.entries, same.entries);
  const alternate = [folder("absent"), folder("d")];
  const a = poll(first.entries);
  const b = poll(alternate);
  assert.equal(a, b);
  const edit = await b;
  assert.equal(calls.length, 3);
  assert.equal(calls[2].revision, 3);
  assert.equal(calls[2].background, true);
  assert.deepEqual(edit.entries, [folder("a"), folder("d"), file("c")]);
  assert.equal(edit.entries[0], original[0]);
  assert.equal(edit.entries[2], original[2]);
  assert.deepEqual(removedDirectories(first.entries, edit), ["/b"]);
  assert.deepEqual(removedDirectories(alternate, edit), ["/absent"]);
  const old = await read("/", "/", null, edit.entries, false);
  assert.deepEqual(old.entries, []);
  assert.equal(calls[3].target, null);
  const reread = await poll([...original]);
  assert.equal(calls[4].revision, 0, "persisted or edited arrays have no assumed revision");
  assert.deepEqual(reread.entries, original);
});

test("failed refresh cannot poison a pending read or corrupt cached entries", async () => {
  let n = 0;
  const read = createDirectoryReader(async () => {
    if (++n === 1) throw Error("offline");
    if (n === 2) return result(5, [], 1, 1);
    return result(6, [file("recovered")]);
  });
  const poll = () => read("/", "/", null, [], true);
  await assert.rejects(poll(), /offline/);
  await assert.rejects(poll(), /Invalid directory/);
  assert.equal((await poll()).entries[0].name, "recovered");
});

test("nested directory spans preserve virtual positions, status rows, filter matches and scroll anchors", () => {
  const expanded = new Set(["/", "/a", "/a/k", "/b", "/d"]);
  const dirs = {
    "/": state(folder("a"), folder("b"), folder("d"), file("e")),
    "/a": state(folder("a/k"), file("a/hello"), file("a/there")),
    "/a/k": state(file("a/k/HELLO")),
    "/b": { error: "offline", entries: [file("stale")] },
  };
  const make = filter => new DirectoryRows(true, "/", expanded, dirs, filter);
  const tree = make("");
  const names = rows => rows.map(v => [v.entry?.name ?? v.type, v.depth]);
  const expect = [["a",0], ["a/k",1], ["a/k/HELLO",2], ["a/hello",1], ["a/there",1],
    ["b",0], ["error",1], ["d",0], ["loading",1], ["e",0]];
  assert.equal(tree.length, expect.length);
  for (let i = 0; i <= expect.length; i++) {
    for (let j = i; j < expect.length + 2; j++) {
      assert.deepEqual(names(tree.slice(i, j)), expect.slice(i, j));
    }
  }
  assert.equal(tree.indexOfEntry(e => e.name === "e"), 9);
  assert.equal(tree.indexOfEntry(e => e.name === "stale"), -1);
  assert.deepEqual(names(make(" hello ").slice(0, 5)), [["a/k/HELLO",2], ["a/hello",1]]);
  expanded.delete("/a");
  assert.deepEqual(names(make("").slice(0, 2)), [["a",0], ["b",0]]);
});

test("a cold project switch touches only rendered rows of a large flat listing", () => {
  let touched = 0;
  const entries = new Proxy({ length: 1_000_000 }, { get(target, prop) {
    if (prop === "length") return target.length;
    touched++;
    return file(String(prop));
  } });
  const rows = new DirectoryRows(true, "/", new Set(["/"]), { "/": { entries } }, "");
  assert.equal(touched, 0);
  assert.equal(rows.length, 1_000_000);
  assert.equal(rows.slice(99000, 99040)[39].entry.name, "99039");
  assert.equal(touched, 40);
});
