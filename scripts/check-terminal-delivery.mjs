#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

function load(name, clock = performance, timer = setTimeout, document) {
  const source = readFileSync(new URL("../src/utils/" + name + ".ts", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "ts", format: "cjs", tsconfigRaw: {} });
  const result = {};
  new Function("module", "performance", "setTimeout", "document", code)(result, clock, timer, document);
  return result.exports;
}
const { TerminalDelivery } = load("terminalDelivery");
const { TerminalOutputQueue, writeTerminalText } = load("terminalOutput");

test("a renderer remount preserves foreground replay and orders overlapping live output exactly once", async () => {
  let buffer = [];
  const delivery = new TerminalDelivery((_, chunk) => buffer.push(chunk.data), () => true);
  delivery.start();
  const snapshot = (sequence, data) => ({
    replay: [{ sequence, data }], replayThroughSequence: sequence, replayTruncated: false,
  });
  const sessions = [{ id: "shell", backendAttachment: snapshot(2, "prompt") }];
  const saved = new Map([["shell", snapshot(1, "history")]]);
  const unmount = delivery.attachAfterMount(sessions, saved);
  delivery.accept("shell", { sequence: 3, data: "typed" });
  unmount();
  buffer = [];
  await Promise.resolve();
  assert.equal(delivery.attached("shell"), false);
  assert.equal(saved.size, 1);
  assert.equal(sessions[0].backendAttachment.replay.length, 1);
  delivery.attachAfterMount(sessions, saved);
  delivery.accept("shell", { sequence: 2, data: "prompt" });
  await Promise.resolve();
  assert.deepEqual(buffer, ["history", "prompt", "typed"]);
  assert.equal(saved.size, 0);
  assert.equal(sessions[0].backendAttachment.replay.length, 0);
  assert.equal(delivery.attachAfterMount(sessions, saved), undefined);
  delivery.accept("shell", { sequence: 4, data: "live" });
  assert.equal(buffer.at(-1), "live");
  delivery.stop();
});

test("shell events cross IPC in bounded batches in source order without a frame or timer", async () => {
  const { code } = transformSync(readFileSync(new URL("../src/apiBridge.ts", import.meta.url), "utf8"),
    { loader: "ts", format: "cjs", tsconfigRaw: {} });
  const module = {}, calls = [];
  new Function("module", "require", code)(module, () => ({
    async invoke(cmd, payload) { calls.push({ cmd, payload }); },
  }));
  const expected = [];
  function send(event, data) {
    expected.push({ event, data });
    module.exports.notifyStateChange(event, data);
  }
  for (let i = 0; i < 80; i++) {
    send("shell.command_complete", { sessionId: String(i % 4), output: "ok " + i });
    send("shell.prompt_ready", { sessionId: String(i % 4), timestamp: i });
  }
  send("sessions.updated", { sessionId: "2" });
  send("shell.command_complete", { sessionId: "a", output: "🚀".repeat(20000) });
  send("shell.command_complete", { sessionId: "b", output: "x".repeat(65536) });
  await Promise.resolve();
  assert.equal(calls.length, 8);
  const received = calls.flatMap(({ cmd, payload: { notification, following = [] } }) => {
    assert.equal(cmd, "api_notify_state_change");
    assert.ok(following.length < 32);
    return [notification, ...following];
  });
  assert.deepEqual(received, expected);
});

const packet = (sequence, data = "s" + sequence) => ({ sequence, data });
const replay = (sequences, replayTruncated = false) => ({
  replay: sequences.map(n => packet(n)),
  replayThroughSequence: sequences.at(-1) ?? 0,
  replayTruncated,
});
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const waitFor = async predicate => {
  for (let i = 0; i < 250; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail("Timed out waiting for ordered delivery");
};

test("an occluded renderer drains a missed EOF notification without animation frames or timers", async () => {
  const { TerminalDelivery } = load("terminalDelivery", performance, () => 0, { hidden: true });
  const queue = new TerminalOutputQueue();
  const events = [], acks = [];
  const delivery = new TerminalDelivery((id, event) => {
    queue.push(id, event.data, undefined, event.sequence);
    queue.postHiddenPass(() => queue.flush(null, null, (id, text, _, sequence) => {
      events.push(text);
      delivery.parsed(id, sequence);
    }));
  }, () => false);
  try {
    delivery.attach("shell");
    delivery.start(async ([cursor]) => {
      acks.push(cursor.parsed);
      return cursor.received === 0 ? [0,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 1,0,0,0,65] : [];
    });
    delivery.recover("shell", 1);
    delivery.recover("shell", 1);
    await waitFor(() => acks.length === 2);
    assert.deepEqual(events, ["A"]);
    assert.deepEqual(acks, [0, 1]);
    delivery.ready("shell");
    queue.postHiddenPass(assert.fail);
    delivery.stop();
    queue.clear();
    await tick();
    assert.equal(acks.length, 2);
  } finally {
    delivery.stop();
    queue.clear();
  }
});

test("live packets overlap both replays, arrive out of order and duplicate the exit tail", () => {
  const events = [];
  const delivery = new TerminalDelivery((id, event) => events.push(event.data), () => false);
  delivery.accept("a", packet(5));
  delivery.accept("a", packet(2));
  delivery.attach("a", replay([1, 2]), replay([2, 3]));
  delivery.start();
  assert.deepEqual(events, ["s1", "s2", "s3"]);
  for (const n of [6, 8, 4, 6, 7, 7, 8]) delivery.accept("a", packet(n));
  assert.deepEqual(events, Array.from({ length: 8 }, (_, i) => "s" + (i + 1)));
  delivery.stop();
  delivery.accept("a", packet(11));
  delivery.attach("a", replay([8, 9, 10], true));
  delivery.start();
  assert.deepEqual(events.slice(8), ["s9", "s10", "s11"]);
  delivery.delete("a");
  delivery.stop();
});

test("a later truncated exit cannot jump over deferred history when adoption wins the race", async () => {
  const output = [], reads = [];
  const delivery = new TerminalDelivery((id, event) => {
    output.push(event.data);
    delivery.parsed(id, event.sequence);
  }, () => true);
  delivery.start(async cursors => { reads.push(cursors); return []; });
  delivery.attach("a",
    { replay: [], replayThroughSequence: 6, replayAfterSequence: 2, replayTruncated: true },
    replay([6, 7, 8, 9], true),
  );
  await waitFor(() => reads.length > 0);
  assert.equal(reads[0][0].received, 2);
  assert.equal(output.length, 1);
  assert.match(output[0], /replay truncated/);
  for (const n of [3, 4, 5, 6, 7, 8, 9]) delivery.accept("a", packet(n));
  assert.deepEqual(output.slice(1), ["s3","s4","s5","s6","s7","s8","s9"]);
  await waitFor(() => reads.at(-1)[0].parsed === 9);
  delivery.stop();
});

test("the final sequence drains over binary IPC before reconnect, even after a short EOF read", async () => {
  const events = [], requests = [];
  const delivery = new TerminalDelivery((_, chunk) => events.push(chunk.data), () => true);
  delivery.attach("a");
  delivery.start(async ([cursor]) => {
    requests.push(cursor);
    if (cursor.received !== 1 || requests.length === 1) return [];
    return [0,0,0,0,1,0,0,0, 2,0,0,0,0,0,0,0, 1,0,0,0,66];
  });
  delivery.accept("a", packet(1, "A"));
  delivery.end("a", 3, () => events.push("exit"));
  delivery.accept("a", packet(3, "C"));
  delivery.parsed("a", 1);
  await waitFor(() => events.length === 3);
  delivery.parsed("a", 2);
  assert.deepEqual(events, ["A", "B", "C"]);
  delivery.parsed("a", 3);
  delivery.parsed("a", 3);
  await waitFor(() => requests.at(-1)?.parsed === 3);
  assert.deepEqual(events, ["A", "B", "C", "exit"]);
  delivery.stop();
});

test("a shell exiting before mount keeps its last output available for the eventual parser", async () => {
  const events = [];
  const delivery = new TerminalDelivery((_, chunk) => events.push(chunk.data), () => false);
  delivery.start(async () => [0,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 1,0,0,0,65]);
  delivery.end("a", 1, () => events.push("read-only"));
  assert.deepEqual(events, ["read-only"]);
  assert.equal(delivery.drained("a"), false);
  delivery.attach("a");
  assert.equal(delivery.drained("a"), false);
  await waitFor(() => events.length === 2);
  assert.deepEqual(events, ["read-only", "A"]);
  assert.equal(delivery.drained("a"), false);
  delivery.parsed("a", 1);
  assert.equal(delivery.drained("a"), true);
  delivery.stop();
});

test("live and temporary sessions can start directly from binary recovery without another event", async () => {
  const events = [];
  const delivery = new TerminalDelivery((id, event) => {
    events.push(event.data);
    delivery.parsed(id, event.sequence);
  }, () => true);
  delivery.attach("tmp", { replay: [], replayThroughSequence: 2, replayAfterSequence: 0, replayTruncated: false });
  delivery.start(async ([cursor]) => cursor.received === 0 ? [
    0,0,0,0,2,0,0,0, 1,0,0,0,0,0,0,0, 1,0,0,0,65, 2,0,0,0,0,0,0,0,1,0,0,0,66,
  ] : []);
  await waitFor(() => events.length === 2);
  assert.deepEqual(events, ["A","B"]);
  delivery.stop();
});

// A compact page carries the final sequence, byte length with bit 30
// set, and number of original packets. These fixtures fit in one byte.
function packedReply(last, count, text) {
  const data = new TextEncoder().encode(text);
  return [0,0,0,0,1,0,0,0, last,0,0,0,0,0,0,0, data.length,0,0,64, count,0,0,0, ...data];
}

test("direct events overlapping a packed recovery page retry from the parsed boundary", async () => {
  let release;
  const requests = [], writes = [];
  const delivery = new TerminalDelivery((_, chunk) => writes.push([chunk.sequence, chunk.data]), () => false);
  delivery.attach("a", { replayAfterSequence: 0, replayThroughSequence: 5, replay: [], replayTruncated: false });
  delivery.start(async ([cursor]) => {
    requests.push(cursor);
    if (cursor.received === 0) return new Promise(resolve => { release = resolve; });
    if (cursor.received === 1) return packedReply(5, 4, "🚀\ufeffcd");
    return [];
  });
  try {
    await waitFor(() => release);
    delivery.accept("a", packet(1, "a"));
    delivery.accept("a", packet(4, "c"));
    delivery.accept("a", packet(6, "live"));
    release(packedReply(5, 5, "a🚀\ufeffcd"));
    await tick();
    assert.deepEqual(writes, [[1, "a"]]);
    assert.equal(requests.length, 1);
    delivery.parsed("a", 1);
    await waitFor(() => writes.length === 3);
    assert.equal(requests[0].packed, true);
    assert.equal(requests[1].received, 1);
    assert.deepEqual(writes, [[1, "a"], [5, "🚀\ufeffcd"], [6, "live"]]);
    delivery.parsed("a", 6);
    await waitFor(() => requests.at(-1).parsed === 6);
  } finally { delivery.stop(); }
});

test("a packed replay is credited only after the parser consumes the complete page", async () => {
  const writes = [], requests = [];
  const delivery = new TerminalDelivery((_, chunk) => writes.push(chunk), () => true);
  delivery.attach("a", { replayAfterSequence: 0, replayThroughSequence: 4, replay: [], replayTruncated: false });
  delivery.start(async ([cursor]) => {
    requests.push(cursor);
    // A genuine direct packet follows the page in the same response.
    const data = packedReply(4, 4, "\ufeff🚀\r\n");
    data[4] = 2;
    return cursor.received === 0 ? [...data, 5,0,0,0,0,0,0,0, 1,0,0,128,65] : [];
  });
  try {
    await waitFor(() => writes.length === 2);
    assert.equal(requests.length, 1);
    assert.deepEqual(writes.map(c => [c.data, c.sequence, c.meaningful]), [["\ufeff🚀\r\n", 4, false], ["A", 5, true]]);
    delivery.parsed("a", 4);
    await waitFor(() => requests.at(-1).parsed === 4);
    delivery.parsed("a", 5);
    await waitFor(() => requests.at(-1).parsed === 5);
  } finally { delivery.stop(); }
});

test("a reply cut exactly between two quiet recovery streams still restores both", async () => {
  const output = [], pulls = [];
  const delivery = new TerminalDelivery((id, event) => {
    output.push(id + event.data);
    delivery.parsed(id, event.sequence);
  }, () => false);
  const replay = { replay: [], replayThroughSequence: 1, replayAfterSequence: 0, replayTruncated: false };
  delivery.attach("a", replay);
  delivery.attach("b", replay);
  delivery.start(async cursors => {
    const index = cursors.findIndex(cursor => cursor.received === 0);
    if (index < 0) return [];
    pulls.push(cursors.filter(cursor => cursor.received === 0).map(cursor => cursor.id));
    return [index,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 1,0,0,0, 65];
  });
  await waitFor(() => output.length === 2);
  delivery.stop();
  assert.deepEqual(output, ["aA", "bA"]);
  assert.deepEqual(pulls, [["a", "b"], ["b"]]);
});

test("only explicit recovery truncation advances a missing sequence and warns once", () => {
  const output = [];
  const delivery = new TerminalDelivery((_, event) => output.push(event.data), () => false);
  delivery.start();
  delivery.accept("a", packet(202));
  delivery.attach("a", replay([199, 200], true));
  assert.match(output[0], /replay truncated/);
  assert.deepEqual(output.slice(1), ["s199", "s200"]);
  delivery.accept("a", packet(201));
  assert.deepEqual(output.slice(3), ["s201", "s202"]);
  delivery.attach("a", replay([199, 200, 201], true));
  assert.equal(output.length, 5);
  delivery.stop();
});

test("binary pulls retry safely, tolerate direct echo overtaking the reply, and credit only parsed text", async () => {
  const events = [], calls = [];
  let release;
  const delivery = new TerminalDelivery((id, chunk) => events.push([id, chunk]), id => id === "b");
  delivery.attach("a");
  delivery.attach("b");
  delivery.start(async cursors => {
    calls.push(cursors);
    if (calls.length === 1) return [0, 0, 0]; // truncated IPC response
    if (calls.length === 2) {
      // V1 binary stream, record for the foreground first, with BOM and
      // multi-byte UTF-8. A deferred background stream sets the "more" bit.
      await new Promise(resolve => { release = resolve; });
      return new Uint8Array([
        0,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 7,0,0,128, 239,187,191,240,159,154,128,
        1,0,0,0,0,0,0,128,
      ]).buffer;
    }
    if (calls.length === 3) return [
      0,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 3,0,0,0, 65,13,10,
    ];
    return [];
  });
  delivery.ready("a");
  delivery.ready("b");
  await waitFor(() => release);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(calls[0].map(c => [c.id, c.parsed]), [["b", 0], ["a", 0]]);
  delivery.accept("b", packet(2));
  assert.deepEqual(events, []);
  release();
  await waitFor(() => events.length === 3);
  assert.deepEqual(events.map(([id, c]) => [id, c.data, c.meaningful]),
    [["b", "\ufeff🚀", true], ["b", "s2", undefined], ["a", "A\r\n", false]]);
  assert.ok(calls.every(cs => cs.every(c => c.parsed === 0)));
  delivery.parsed("a", 1);
  delivery.parsed("b", 2);
  await waitFor(() => calls.length >= 4);
  assert.deepEqual(calls.at(-1).map(c => [c.id, c.parsed]), [["b", 2], ["a", 1]]);
  delivery.stop();
});

test("late binary replies cannot write into a replacement renderer or a closed session", async () => {
  const delivery = new TerminalDelivery(() => assert.fail("late output"), () => true);
  let release;
  delivery.attach("a");
  delivery.start(() => new Promise(resolve => { release = resolve; }));
  delivery.ready("a");
  await waitFor(() => release);
  delivery.stop();
  delivery.delete("a");
  delivery.start(async () => []);
  delivery.attach("a");
  release([0,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 1,0,0,0, 65]);
  await tick();
  delivery.stop();
});

test("a missing IPC reply cannot stall other terminals or duplicate output on wake", async () => {
  let time = 0, release;
  const { TerminalDelivery } = load("terminalDelivery", { now: () => time });
  const calls = [], output = [];
  const delivery = new TerminalDelivery((id, chunk) => output.push(id + chunk.data), id => id === "b");
  const batch = (index, letter) =>
    [index,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 1,0,0,0, letter];
  delivery.attach("a");
  delivery.attach("b");
  delivery.start(cursors => {
    calls.push(cursors);
    if (calls.length === 1) return new Promise(resolve => { release = resolve; });
    return Promise.resolve([...batch(0, 66), ...batch(1, 65)]);
  });
  delivery.ready("a");
  await waitFor(() => release);
  delivery.ready("b");
  await tick();
  assert.equal(calls.length, 1);
  time += 2000;
  delivery.ready("a");
  await waitFor(() => output.length === 2);
  assert.deepEqual(calls[1].map(c => c.id), ["b", "a"]);
  release(batch(0, 67));
  await tick();
  assert.deepEqual(output, ["bB", "aA"]);
  delivery.stop();
});

test("quiet deferred replay recovers from a lost read even without a single event", async () => {
  let timeouts = 0, release;
  const { TerminalDelivery } = load("terminalDelivery", performance, (fn, delay) => {
    if (delay === 2000) { timeouts++; return setTimeout(fn, 30); }
    return setTimeout(fn, delay);
  });
  const output = [], pulls = [];
  const delivery = new TerminalDelivery((_, chunk) => output.push(chunk.data), () => false);
  delivery.attach("quiet", { replayAfterSequence: 0, replayThroughSequence: 1, replay: [], replayTruncated: false });
  const result = [0,0,0,0,1,0,0,0, 1,0,0,0,0,0,0,0, 1,0,0,0,65];
  delivery.start(cursors => {
    pulls.push(cursors);
    if (pulls.length === 1) return new Promise(resolve => { release = resolve; });
    return Promise.resolve(result);
  });
  await waitFor(() => output.length === 1);
  assert.deepEqual(pulls[0], pulls[1]);
  release(result);
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.deepEqual(output, ["A"]);
  assert.equal(timeouts, 2);
  delivery.stop();
});

test("restarting a listener restores outstanding reads and credits even for the same read function", async () => {
  const calls = [];
  let release;
  const delivery = new TerminalDelivery(() => {}, () => false);
  delivery.attach("a");
  delivery.attach("b");
  const read = cursors => {
    calls.push(cursors);
    if (calls.length === 1) return new Promise(resolve => { release = resolve; });
    return Promise.resolve([]);
  };
  delivery.start(read);
  delivery.accept("a", packet(1));
  delivery.parsed("a", 1);
  delivery.ready("b");
  await waitFor(() => release);
  delivery.stop();
  delivery.start(read);
  await waitFor(() => calls.length > 1);
  assert.deepEqual(calls[1], calls[0]);
  release([]);
  delivery.stop();
});

test("a full parser window wakes its queue once when space returns without polling", () => {
  const queue = new TerminalOutputQueue();
  const callbacks = [];
  const term = { write(_text, done) { callbacks.push(done); } };
  const registry = new Map([["slow", { term }]]);
  let wakes = 0;
  const wake = () => wakes++;
  writeTerminalText(term, "x".repeat(192 * 1024));
  queue.push("slow", "tail");
  assert.equal(queue.hasWritable(registry, wake), false);
  assert.equal(queue.hasWritable(registry, wake), false);
  callbacks.shift()();
  assert.equal(wakes, 0);
  callbacks.shift()();
  assert.equal(wakes, 1);
  assert.equal(queue.hasWritable(registry, wake), true);
  callbacks.shift()();
  assert.equal(wakes, 1);
  assert.equal(queue.hasWritable(new Map(), wake), false);
});

test("credits cross split Unicode, partial packets and empty filtered output only after parsing", () => {
  const queue = new TerminalOutputQueue();
  const writes = [], credits = [], parts = [];
  const term = { write(part, parsed) { parts.push(part); writes.push(parsed); } };
  const drain = () => queue.flush(null, null, (id, text, ops, through) =>
    writeTerminalText(term, text, ops, through == null ? undefined : () => credits.push(through)));
  const text = "a".repeat(65535) + "🚀" + "b".repeat(64000);
  queue.push("a", text, undefined, 1);
  queue.push("a", "", undefined, 2);
  queue.push("a", "xyz", undefined, 3);
  drain();
  drain();
  assert.deepEqual(credits, []);
  assert.ok(parts.every(s => !/[\uD800-\uDBFF]$/.test(s)));
  while (queue.size) drain();
  assert.deepEqual(credits, []);
  writes.splice(0).forEach(cb => cb());
  assert.equal(credits.at(-1), 3);
  assert.equal(parts.join(""), text + "xyz");
  queue.push("a", "", undefined, 4);
  drain();
  assert.equal(credits.at(-1), 3);
  writes[0]();
  assert.equal(credits.at(-1), 4);
});

function inputTransport(invoke) {
  const { code } = transformSync(readFileSync(new URL("../src/utils/sessionInput.ts", import.meta.url), "utf8"),
    { loader: "ts", format: "cjs", tsconfigRaw: {} });
  const module = {};
  const input = load("terminalInput");
  new Function("module", "require", code)(module, name =>
    name === "@tauri-apps/api/core" ? { invoke } : input);
  return module.exports;
}

test("a delayed prompt stays between earlier and later keys without blocking another PTY", async () => {
  let release;
  const sent = [];
  const { writeSessionInput: write } = inputTransport(async (_cmd, { id, data, source }) => {
    sent.push([id, data, source]);
    if (data === "pending") await new Promise(resolve => { release = resolve; });
  });
  const pending = write("a", "pending", "user");
  const prior = write("a", "prior", "user");
  const submit = write("a", "prompt", "user", { delayMs: 1 });
  const next = write("a", "after", "user");
  await write("b", "parallel", "user");
  assert.deepEqual(sent, [["a", "pending", "user"], ["b", "parallel", "user"]]);
  release();
  await Promise.all([pending, prior, submit, next]);
  assert.deepEqual(sent.slice(2), [
    ["a", "prior", "user"], ["a", "prompt", "user"],
    ["a", "\r", "user"], ["a", "after", "user"],
  ]);
  await write("a", "replay", "system", { delayMs: 0, enters: 2 });
  await write("a", "cancelled", "system", { delayMs: 0, canSubmit: () => false });
  assert.deepEqual(sent.slice(6).map(s => s[1]), ["replay", "\r", "\r", "cancelled"]);
});

test("native submission reserves one request for prompt and Enter, with a guarded reconnect fallback", async () => {
  const sent = [];
  let release;
  const { writeSessionInput: write, configureSessionInput } = inputTransport(async (cmd, data, options) => {
    sent.push({ cmd, data, options });
    if (data.data === "prompt") await new Promise(resolve => { release = resolve; });
    if (data.data === "failed") throw Error("partial write");
  });
  configureSessionInput({ binaryInput: true, orderedSubmit: true });
  const pending = write("a", "prompt", "user", { delayMs: 50 });
  const after = write("a", "typed", "user");
  await write("b", "", "user", { enters: 1 });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].data.submit, { delayMs: 50, enters: 1 });
  assert.deepEqual(sent[1].data.submit, { delayMs: 0, enters: 1 });
  release();
  await Promise.all([pending, after]);
  assert.equal(sent[2].data.data, "typed");
  await write("a", "z".repeat(150000), "system", { enters: 3 });
  assert.equal(sent[3].cmd, "write_pty_bytes");
  assert.deepEqual(sent[3].options.headers, {
    "x-session-id": "a", "x-source": "system", "x-submit-delay": "30", "x-submit-enters": "3",
  });
  await assert.rejects(write("a", "failed", "user", { enters: 1 }), /partial write/);
  await write("a", "stale", "system", { delayMs: 0, canSubmit: () => false });
  await write("a", "fresh", "system", { delayMs: 0, canSubmit: () => true });
  await write("a", "no newline", "system", { enters: 0 });
  assert.deepEqual(sent.slice(4).map(s => s.data.data), ["failed", "stale", "fresh", "\r", "no newline"]);
  assert.ok(sent.slice(5).every(s => !s.data.submit));
});

test("large writes use negotiated UTF-8 bytes and never resubmit a failed paste", async () => {
  const sent = [];
  const { writeSessionInput: write, configureSessionInput } = inputTransport(async (cmd, data, options) => {
    sent.push({ cmd, data, options });
    if (cmd === "write_pty_bytes") throw Error("injected partial write");
  });
  const data = "\x1b[200~" + " \uFEFF🚀中\x00\t\r".repeat(30000) + "\x1b[201~";
  await write("a", data, "ui");
  configureSessionInput({binaryInput:true});
  const failed = write("a", data, "user", { enters: 1 });
  const last = write("a", "typed", "user");
  await assert.rejects(failed, /partial write/);
  await last;
  assert.deepEqual(sent.map(s => s.cmd), ["write_to_session", "write_pty_bytes", "write_to_session"]);
  assert.equal(sent[0].data.data, data);
  assert.deepEqual(sent[1].options.headers, { "x-session-id": "a", "x-source": "user" });
  assert.deepEqual(sent[1].data, new TextEncoder().encode(data));
  assert.equal(sent[2].data.data, "typed");
});

test("terminal reports stop at each string terminator and never consume interleaved user text", () => {
  const { isTerminalReport } = load("terminalInput");
  const color = "\x1b]11;rgb:0000/aaaa/ffff\x07";
  const mode = "\x1bP1$r0m\x1b\\";
  const replies = (mode + color + "\x1b[I").repeat(5000);
  assert.equal(isTerminalReport(replies), true);
  assert.equal(isTerminalReport(replies + "text"), false);
  assert.equal(isTerminalReport(color + "typed" + color), false);
  assert.equal(isTerminalReport(mode + "typed" + mode), false);
  assert.equal(isTerminalReport(replies + "\x1bPpartial"), false);
  assert.equal(isTerminalReport("\x1b[O"), true);
});

test("command hints respect bracketed paste, Unicode editing and the first agent in a script", () => {
  const { TerminalCommandDraft } = load("terminalInput");
  const { startsAgent, commandTagFromCommandLine } = load("../processEffects");
  const draft = new TerminalCommandDraft(startsAgent);
  const script = Array.from({ length: 6400 }, (_, i) => "echo codex " + i + "\r").join("");
  assert.equal(draft.ingest(script), "echo codex 6399");
  assert.equal(draft.ingest("\x1b[200~" + script + "claude run\x1b[201~"), undefined);
  assert.equal(draft.ingest("\r"), undefined);
  assert.equal(draft.ingest("co\x1b[200~dex\x1b[201~"), undefined);
  assert.equal(draft.ingest("🚀\x7f chat\x1b[31m\r\n"), "codex chat");
  assert.equal(draft.ingest("ignored\x15z\ry\x03pwd\r"), "pwd");
  assert.equal(draft.ingest("echo codex\rA=b exec env -i C:\\Dev\\CoDeX.exe start\rprompt\r"), "A=b exec env -i C:\\Dev\\CoDeX.exe start");
  assert.equal(commandTagFromCommandLine("  command -p /bin/AGY " + script), "agy");
  assert.equal(commandTagFromCommandLine("env -i"), "env");
  assert.equal(draft.ingest("codex " + "x".repeat(8192) + "\r"), undefined);
  assert.equal(draft.ingest("echo hi\rnext"), "echo hi");
  assert.equal(draft.text, "next");
});

test("a slow native resize cannot reorder or starve the final fit", async () => {
  const { TerminalResizer } = load("terminalInput");
  const calls = [];
  const resizer = new TerminalResizer((cols, rows) =>
    new Promise(resolve => calls.push({ cols, rows, resolve })));
  resizer.resize(80, 24);
  for (let i = 0; i <= 100; i++) resizer.resize(80 + i, 24 + i);
  assert.equal(calls.length, 1);
  calls[0].resolve();
  await tick();
  assert.deepEqual(calls.map(c => [c.cols, c.rows]), [[80, 24], [180, 124]]);
  calls[1].resolve();
  await tick();
  resizer.resize(90, 50);
  assert.equal(calls.length, 3);
  calls[2].resolve();
});
