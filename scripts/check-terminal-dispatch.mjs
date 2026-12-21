#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

// Use the shipped xterm parser and buffer, without creating a webview.
const module = { exports: {} };
new Function("module", "exports", "self", "window", "document",
  readFileSync(new URL("../node_modules/xterm/lib/xterm.js", import.meta.url), "utf8"))(
  module, module.exports, globalThis, globalThis, { createElement: () => ({ getContext: () => null }) });
const { Terminal } = module.exports;
function load(name) {
  const output = { exports: {} };
  const { code } = transformSync(readFileSync(new URL("../src/utils/" + name + ".ts", import.meta.url), "utf8"),
    { loader: "ts", format: "cjs", tsconfigRaw: {} });
  new Function("module", code)(output);
  return output.exports;
}
const { writeTerminalText, TerminalOutputQueue, isTerminalBehind } = load("terminalOutput");
const { TerminalDelivery } = load("terminalDelivery");
const { SessionShellIntegration, ShellStatusQueue } = load("../shellIntegration");
const { visibleHistory } = load("paletteResults");

const flush = term => new Promise(resolve => term.write("", resolve));

test("the palette joins wraps and masks concealed text in xterm-only histories", async () => {
  const term = new Terminal({ cols: 8, rows: 4, allowProposedApi: true });
  term.write("1234567界 \\code e\u0301\r\nleft\x1b[8msecret\x1b[0mright\r\ntail");
  await flush(term);
  const history = visibleHistory(term.buffer.active);
  assert.ok(history.includes("1234567界 \\code e\u0301\nleft      right\ntail"), JSON.stringify(history));
  assert.ok(!history.includes("secret"));
  term.dispose();
});

test("shell status follows wire order when a prompt and an exact agent launch share a write", async () => {
  const updates = [];
  const status = new ShellStatusQueue(next => updates.push(next));
  for (let i = 0; i < 2200; i++) {
    status.command("", "osc133");
    status.command("echo " + i, "osc133");
    status.command("", "osc133");
  }
  status.directory("/project one");
  status.command("", "osc133");
  status.command("codex chat", "osc");
  await Promise.resolve();
  assert.deepEqual(updates, [{
    lifecycle: true, prompt: false, command: { text: "codex chat", exact: true },
    cwd: "/project one", cwdAfterCommand: false,
  }]);

  status.command("claude\n> --continue", "osc133");
  status.command("", "osc133");
  status.directory("/project two");
  await Promise.resolve();
  assert.deepEqual(updates[1], {
    lifecycle: true, prompt: true, command: { text: "claude\n> --continue", exact: false },
    cwd: "/project two", cwdAfterCommand: true,
  });
  status.command("echo value", "osc");
  status.directory("/project three");
  await Promise.resolve();
  assert.equal(updates[2].cwdAfterCommand, true);
  assert.equal(updates[2].lifecycle, undefined);
  status.command("late", "osc");
  status.dispose();
  await Promise.resolve();
  assert.equal(updates.length, 3);
});

function commandFixture() {
  const term = new Terminal({ cols: 22, rows: 4, scrollback: 20, allowProposedApi: true });
  const shell = new SessionShellIntegration();
  const events = [];
  term.parser.registerOscHandler(133, data => {
    if (data === "A") shell.handlePromptStart(term);
    if (data === "B") shell.handleCommandStart(term);
    if (data === "C") shell.handleOutputStart(term);
    if (data.startsWith("D")) {
      const block = shell.handleCommandFinished(term, Number(data.split(";")[1]));
      if (block) events.push(shell.serializeBlock(term, block, { maxOutputLines: 5 }));
    }
    return true;
  });
  const mark = code => "\x1b]133;" + code + "\x07";
  const start = command => mark("A") + "東京 e\u0301 ❯ " + mark("B") + command + "\r\n" + mark("C");
  return { term, shell, events, mark, start };
}

test("shell replies include the first output row, join soft wraps and exclude the following prompt", async () => {
  const { term, shell, events, mark, start } = commandFixture();
  const command = "echo 界 " + "x".repeat(34);
  const body = "🚀" + "first ".repeat(9) + "second";
  term.write(start(command) + body + mark("D;3") + mark("D;1") + start("ls") + "one line\r\n" + mark("D;0") + "$ ");
  await flush(term);
  assert.equal(events.length, 2);
  assert.equal(events[0].command, command);
  assert.equal(events[0].output, body);
  assert.equal(events[0].exitCode, 3);
  assert.equal(events[1].output, "one line\n");
  assert.equal(events[1].command, "ls");
  const [first, second] = shell.completedBlocks;
  assert.equal(shell.getOutputText(term, first), body);
  assert.equal(shell.getOutputText(term, first, { maxChars: 1 }), "");
  assert.equal(shell.getOutputText(term, second), "one line\n");
  term.dispose();
});

test("a long command still completes after its prompt and first output left scrollback", async () => {
  const { term, shell, events, mark, start } = commandFixture();
  term.write(start("long command") + "old\r\n".repeat(99) + "tail\r\n" + mark("D;4"));
  await flush(term);
  assert.equal(events.length, 1);
  assert.equal(events[0].command, "long command");
  assert.equal(events[0].exitCode, 4);
  assert.equal(events[0].output, "old\nold\nold\ntail\n");
  assert.equal(shell.allBlocks.length, 0);
  term.dispose();
});

test("reflow keeps partial output separate from a following prompt on the same logical line", async () => {
  const { term, shell, mark, start } = commandFixture();
  const body = "🚀" + "first ".repeat(9) + "second";
  term.write(start("echo 界 " + "x".repeat(34)) + body + mark("D;3") +
    start("ls") + "one line\r\n" + mark("D;0") + "$ ");
  await flush(term);
  for (const cols of [22, 13, 35, 60, 120, 14, 22, 10]) {
    term.resize(cols, 4);
    const [first, second] = shell.completedBlocks;
    assert.equal(shell.getOutputText(term, first), body);
    assert.equal(shell.getOutputText(term, second), "one line\n");
    assert.equal(shell.getCommandText(term, second), "ls");
  }
  term.dispose();
});

test("short commands share physical markers and still copy every row when their commands wrap", async () => {
  const { term, shell, events, mark, start } = commandFixture();
  const lines = Array.from({ length: 5 }, (_, i) => "hello " + i);
  term.write(lines.map((line, i) => start("echo " + i) + line + "\r\n" + mark("D;0")).join(""));
  await flush(term);
  assert.equal(term.markers.length, lines.length + 1);
  assert.deepEqual(events.map(event => event.output), lines.map(line => line + "\n"));
  for (const cols of [11, 12, 40, 10, 25]) {
    term.resize(cols, 4);
    assert.deepEqual(shell.completedBlocks.map(b => shell.getOutputText(term, b)), lines.map(line => line + "\n"));
  }
  term.write("hi\r\n".repeat(60));
  await flush(term);
  assert.equal(shell.allBlocks.length, 0);
  assert.equal(term.markers.length, 0);
  term.dispose();
});

test("dense scrollback yields between slices without splitting a glyph or releasing credit early", () => {
  let text = "", completed = 0;
  const term = {
    options: { allowProposedApi: true },
    markers: Array(2500),
    write(part, done) {
      assert.equal(completed, 0);
      assert.ok(part.length <= 512);
      assert.equal(part, part.toWellFormed());
      text += part;
      done();
    },
  };
  const burst = ("x".repeat(511) + "🚀\r\n").repeat(500);
  writeTerminalText(term, burst, undefined, () => {
    assert.equal(text, burst);
    completed++;
  });
  assert.equal(completed, 1);
  assert.equal(isTerminalBehind(term), false);
});

function snapshot(term) {
  const b = term.buffer.active;
  return [b.baseY, b.cursorX, b.cursorY, ...Array.from({ length: b.length }, (_, i) => {
    const row = b.getLine(i);
    return [row.isWrapped, row.translateToString(), ...Array.from({ length: term.cols }, (_, j) => {
      const c = row.getCell(j);
      return [c.getWidth(), c.getFgColor(), c.getBgColor(), c.isBold()];
    })];
  })];
}

test("native actions preserve glyphs, styles, wraps, scrollback, cursor and shell markers", async () => {
  const make = () => new Terminal({ cols: 19, rows: 4, allowProposedApi: true });
  const a = make(), b = make();
  const got = [];
  b.parser.registerOscHandler(133, data => { got.push(data); return true; });
  let parsed = 0;
  const parser = b._core._inputHandler._parser;
  const original = parser.parse.bind(parser);
  parser.parse = (data, n, result) => { parsed += n; return original(data, n, result); };
  const osc = "\x1b]133;A\x07";
  const send = (text, ops) => { a.write(text); writeTerminalText(b, text, ops); };
  for (let i = 0; i < 20; i++) {
    send("hi🚀\r\n\x1b[31mred\x1b[m", [3,-13,-10,-109,5,1,31,3,-109,3,1,0]);
    send("東京 e\u0301\tfoo\b!\x1b[2D#", [5,-9,3,-8,1,-68,4,1,2,1]);
    send("\x1b[?25lworking\x1b[?25h", [-16236,6,1,25,7,-16232,6,1,25]);
    send("\x1b[1;34m" + "test".repeat(12) + "\r\n", [-109,7,2,1,34,48,-13,-10]);
    send(osc);
    await flush(b);
  }
  await Promise.all([flush(a), flush(b)]);
  assert.deepEqual(snapshot(b), snapshot(a));
  assert.equal(got.length, 20);
  assert.equal(parsed, 20 * osc.length);
  a.dispose();
  b.dispose();
});

test("a split async escape holds later writes and their acknowledgements in parser order", async () => {
  for (const queued of [true, false]) {
    const term = new Terminal({ allowProposedApi: true });
    const events = [];
    let resume;
    // The bytes after ESC [ are valid standalone printable text in a
    // recovered stream. Only the original parser knows about the fragment.
    term.parser.registerCsiHandler({final:"m"}, () => new Promise(resolve => {
      events.push("paused");
      resume = () => resolve(true);
    }));
    term.write("\x1b[");
    if (!queued) await flush(term);
    writeTerminalText(term, "31mhello", [8], () => events.push("first"));
    writeTerminalText(term, " world", [6], () => events.push("second"));
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(events, ["paused"]);
    resume();
    await flush(term);
    assert.deepEqual(events, ["paused", "first", "second"]);
    assert.equal(term.buffer.active.getLine(0).translateToString(true), "hello world");
    term.dispose();
  }
});

test("incomplete controls and custom handlers stay on the original parser", async () => {
  const term = new Terminal({ allowProposedApi: true });
  const got = [];
  term.parser.registerOscHandler(52, text => { got.push(text); return true; });
  term.parser.registerCsiHandler({final:"m"}, () => { got.push("custom"); return true; });
  term.write("\x1b]52;");
  writeTerminalText(term, "hello", [5]);
  term.write("\x07");
  writeTerminalText(term, "\x1b[m", [-109,3,1,0]);
  await flush(term);
  assert.deepEqual(got, ["hello", "custom"]);
  term.dispose();
});

test("coalescing keeps action boundaries, splitting and mixed protocol discard hints", () => {
  const q = new TerminalOutputQueue();
  const writes = [];
  const drain = () => q.flush("a", null, (...args) => writes.push(args));
  q.push("a", "foo", [3]);
  q.push("a", "\r\n", [-13,-10]);
  q.push("b", "x".repeat(120000), [120000]);
  drain();
  q.push("a", "test", [4]);
  q.push("a", "\x1b]7;test\x07");
  drain();
  assert.deepEqual(writes[0], ["a","foo\r\n",[3,-13,-10]]);
  assert.ok(writes.slice(1).every(w => !w[2]));
  const parts = writes.filter(w => w[0] === "b").map(w => w[1]);
  assert.equal(parts.length, 2);
  assert.equal(parts.join(""), "x".repeat(120000));
});

test("switches during parallel multi-megabyte bursts preserve the complete xterm scrollback", async () => {
  const ids = ["p0-a", "p0-b", "p1-a", "p1-b"];
  const terms = new Map(ids.map(id => [id, new Terminal({ cols: 88, rows: 12, scrollback: 5000, allowProposedApi: true })]));
  const queue = new TerminalOutputQueue();
  const credits = new Map(), parsed = new Map();
  const end = 132;
  const rewrites = ("\r" + "x".repeat(62)).repeat(520);
  assert.ok(rewrites.length * (end - 2) > 4 * 1024 * 1024);
  let frame = 0, violation = false;
  const active = () => ids[frame % ids.length];
  const delivery = new TerminalDelivery((id, chunk) => queue.push(id, chunk.data, chunk.ops, chunk.sequence),
    id => id === active());
  // Mirror the production wire layout. Every data packet ends halfway
  // through an escape sequence completed only by the next packet.
  const row = (id, seq) => id + " " + seq + " 🚀";
  const data = (id, seq) => "0m" + rewrites + "\r\x1b[2K\x1b[33m" + row(id, seq) + "\x1b[m\r\n" +
    (seq === end ? "END" : "\x1b[");
  const read = async cursors => {
    const parts = [];
    cursors.forEach(({ id, parsed: ack, received }, index) => {
      if (ack > (parsed.get(id) ?? 0) || ack < (credits.get(id) ?? 0)) violation = true;
      credits.set(id, ack);
      if (received == null || received >= end) return;
      const seq = received + 1;
      const packet = Buffer.from(data(id, seq));
      const header = Buffer.alloc(20);
      header.writeUInt32LE(index);
      header.writeUInt32LE(seq < end ? 0x80000001 : 1, 4);
      header.writeBigUInt64LE(BigInt(seq), 8);
      header.writeUInt32LE(packet.length, 16);
      parts.push(header, packet);
    });
    const batch = Buffer.concat(parts);
    return batch.buffer.slice(batch.byteOffset, batch.byteOffset + batch.length);
  };
  try {
    delivery.start(read);
    for (const id of ids) {
      // The first event overtakes the attachment handshake.
      delivery.accept(id, { sequence: 1, data: "START\r\n\x1b[" });
      delivery.ready(id);
      delivery.attach(id);
    }
    const start = Date.now();
    while (!ids.every(id => credits.get(id) === end)) {
      assert.ok(Date.now() - start < 15000, "stalled stream");
      frame++;
      queue.flush(active(), null, (id, text, ops, through) => {
        writeTerminalText(terms.get(id), text, ops, () => {
          if (through === undefined) return;
          parsed.set(id, through);
          delivery.parsed(id, through);
        });
      }, id => isTerminalBehind(terms.get(id)));
      if (frame % 25 === 0) terms.get(active()).resize(80 + frame % 17, 12);
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.equal(violation, false);
    assert.equal(queue.size, 0);
    for (const [id, term] of terms) {
      const buf = term.buffer.active;
      const lines = Array.from({ length: buf.length }, (_, i) => buf.getLine(i).translateToString(true));
      assert.deepEqual(lines, ["START", ...Array.from({ length: end - 1 }, (_, i) => row(id, i + 2)), "END"]);
    }
  } finally {
    delivery.stop();
    for (const t of terms.values()) t.dispose();
  }
});
