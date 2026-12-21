#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/utils/hostHealth.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "cjs", tsconfigRaw: {} });

function sampler(read) {
  let now = 0;
  const mod = {};
  new Function("module", "Date", code)(mod, { now: () => now });
  return { ...mod.exports.createHealthSampler(5000, read), at: (t) => { now = t; } };
}

test("switches reuse a host's in-flight probe and keep the original deadline", async () => {
  const calls = [];
  const hosts = sampler(async target => { calls.push(target); return target ?? "local"; });
  const a = hosts.refresh("a");
  const b = hosts.refresh("b");
  assert.equal(hosts.refresh("a"), a);
  assert.equal((await b).value, "b");
  assert.equal((await hosts.refresh(null)).value, "local");
  hosts.at(4985);
  assert.equal(hosts.current("a"), await a);
  assert.equal(hosts.remaining(await hosts.refresh("a")), 15);
  hosts.at(5000);
  assert.equal(hosts.current("a"), undefined);
  await hosts.refresh("a");
  await hosts.refresh("a", true);
  assert.deepEqual(calls, ["a", "b", null, "a", "a"]);
});

test("probes recover from a failed refresh, clock changes and cache eviction", async () => {
  let fail = false;
  const hosts = sampler(async target => {
    if (fail) throw new Error("offline");
    return target;
  });
  hosts.at(100);
  await hosts.refresh("a");
  fail = true;
  assert.equal((await hosts.refresh("a", true)).value, null);
  assert.equal(hosts.current("a"), undefined);
  fail = false;
  assert.equal((await hosts.refresh("a")).value, "a");
  hosts.at(50);
  assert.equal(hosts.current("a"), undefined);
  for (let i = 0; i < 33; i++) await hosts.refresh(String(i));
  assert.equal(hosts.current("0"), undefined);
  assert.equal(hosts.current("1").value, "1");
});
