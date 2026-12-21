#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createRequire } from "node:module";
import { buildSync, transformSync } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Use the shipped stream parser, run owner and transport, with a controllable
// ordered channel. No CLI, browser, network or agent settings are needed.
function load(name, deps = {}, window = {}) {
  const { code } = transformSync(readFileSync(new URL("../src/agent/" + name + ".ts", import.meta.url), "utf8"),
    { loader: "ts", format: "cjs", tsconfigRaw: {} });
  const result = {};
  new Function("module", "require", "window", "self", "setTimeout", "clearTimeout", "localStorage", code)(
    result, id => deps[id], window, window, window.setTimeout ?? setTimeout,
    window.clearTimeout ?? clearTimeout, window.localStorage);
  return result.exports;
}

function transport(start) {
  class Channel {
    constructor(receive) { this.send = receive; }
  }
  const invoke = async (command, args) => {
    assert.equal(command, "start_agent_prompt");
    return start(args);
  };
  return load("agentTransport", { "@tauri-apps/api/core": { Channel, invoke } });
}

const launch = runId => ({ runId, prompt: "test", settings: {} });
const output = (...records) => ({ kind: "output", records });
const done = (exitCode = 0) => ({ kind: "done", exitCode });

test("unchanged chats skip saves, edits debounce and final snapshots flush once with quota retries", () => {
  const saves = [], timers = new Set();
  let quota = 3;
  const { ConversationWriter } = load("agentStorage", {}, {
    localStorage: {
      setItem(key, text) {
        const snapshot = JSON.parse(text);
        if (snapshot.length > quota) throw Error("quota");
        saves.push(snapshot);
      },
    },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(id) { timers.delete(id); },
  });
  const chat = id => ({ id, messages: [{ role: "assistant", content: "output " + id }] });
  const initial = [chat(1)];
  const writer = new ConversationWriter(initial);
  writer.update(initial);
  writer.flush();
  assert.equal(saves.length, 0);
  assert.equal(timers.size, 0);
  for (let i = 1; i < 10; i++) writer.update([chat(i)]);
  assert.equal(timers.size, 1);
  timers.values().next().value();
  writer.flush();
  assert.deepEqual(saves, [[chat(9)]]);
  writer.update([chat(10)]);
  writer.update([chat(11)], true);
  writer.flush();
  assert.equal(timers.size, 0);
  assert.deepEqual(saves, [[chat(9)], [chat(11)]]);
  quota = 1;
  const final = [chat(12), chat(11)];
  writer.update(final, true);
  assert.deepEqual(saves.at(-1), [chat(12)]);
  quota = 3;
  writer.flush();
  assert.deepEqual(saves.at(-1), final);
});

test("native argument fragments match the raw parser including newlines and Unicode", () => {
  const { AgentStreamParser } = load("agentStreamParser");
  const parser = new AgentStreamParser();
  const text = '{"input":"🚀\\n東京"}';
  const raw = JSON.stringify({
    type: "stream_event", event: { type: "content_block_delta", index: 3,
      delta: { type: "input_json_delta", partial_json: text } },
  });
  assert.deepEqual(parser.parseLine({ kind: "tool_input_delta", index: 3, text }), parser.parseLine(raw));
});

test("a tool burst edits the current turn once, preserves older frames and reconciles late results", () => {
  const { StreamingMessageBuilder } = load("agentStreamParser");
  const builder = new StreamingMessageBuilder();
  const apply = (messages, ...updates) => builder.apply(messages, { kind: "batch", updates });
  const start = id => ({ kind: "tool_start", id, name: "test", input: { id } });
  const result = (callId, result, isError = false) => ({ kind: "tool_result", callId, result, isError });
  const first = apply([], { kind: "message_start", messageId: "first" }, start("late"), start("shared"));
  const saved = structuredClone(first);
  const items = Array.from({ length: 3000 }, (_, i) => String(i));
  const second = apply(first,
    { kind: "message_start", messageId: "second" }, start("shared"), ...items.map(start),
    { kind: "batch", updates: items.toReversed().map(id => result(id, "answer " + id)) },
    start("shared"), result("shared", "both", true), result("unknown", "none"),
    result("late", "first turn"), result("2", "updated"));
  assert.deepEqual(first, saved);
  assert.equal(second[0].toolCalls[0].result, "first turn");
  assert.equal(second[0].toolCalls[1].result, undefined);
  const calls = second[1].toolCalls;
  assert.equal(calls.length, 3002);
  assert.equal(calls[0].status, "error");
  assert.deepEqual(calls.at(-1), calls[0]);
  assert.ok(items.every((id, i) => calls[i + 1].result === (i === 2 ? "updated" : "answer " + id)));
  const incoming = items.toReversed().map(id => ({ id, name: "confirmed", status: "done", input: {} }));
  const third = apply(second, { kind: "message_complete", messageId: "second", text: "done", toolCalls: incoming });
  assert.equal(calls[1].name, "test");
  assert.equal(third[1].toolCalls[1].name, "confirmed");
  assert.equal(third[1].toolCalls[3].result, "updated");
  assert.equal(third[1].toolCalls.length, calls.length);
});

test("interleaved chat runs keep their own sessions, partial messages and tool results without an animation frame", async () => {
  const channels = new Map(), frames = new Map();
  let next = 0;
  const { runAgentPrompt } = transport(({ runId, channel }) => {
    channels.set(runId, channel);
    return runId;
  });
  const { ChatRun } = load("chatRun", { "./agentStreamParser": load("agentStreamParser") }, {
    requestAnimationFrame(fn) { frames.set(++next, fn); return next; },
    cancelAnimationFrame(id) { frames.delete(id); },
  });
  const runs = Array.from({ length: 12 }, (_, i) => {
    const id = "agent-" + i;
    const run = new ChatRun(id, { id, sessionId: null, messages: [] }, () => assert.fail("unexpected frame"));
    const promise = runAgentPrompt(launch(id), r => run.addOutput(r), l => run.addStderr(l));
    return { run, promise, send: channels.get(id).send, id };
  });
  for (const { id, send } of runs) {
    send(output(JSON.stringify({ type: "thread.started", thread_id: id }), '{"type":"turn.started"}',
      { kind: "thinking_delta", text: "thinking " + id }, { kind: "text_delta", text: "🧩 " }));
  }
  assert.equal(frames.size, runs.length);
  for (const { id, send } of [...runs].reverse()) {
    send(output("not json", { kind: "text_delta", text: id },
      JSON.stringify({ type: "item.started", item: { type: "command_execution", id: "shared", command: "test" } })));
    send(output(JSON.stringify({ type: "item.completed",
      item: { type: "command_execution", id: "shared", exit_code: 0, aggregated_output: id.repeat(10000) } }),
      '{"type":"turn.completed"}'));
    send({ kind: "stderr", lines: ["diagnostic", id] });
    send(done());
    send(output({ kind: "text_delta", text: "late" }));
  }
  for (const { id, run, promise } of runs) {
    assert.equal(await promise, 0);
    const snapshot = run.finish();
    assert.equal(snapshot.sessionId, id);
    assert.equal(snapshot.messages.length, 1);
    const [reply] = snapshot.messages;
    assert.equal(reply.thinking, "thinking " + id);
    assert.equal(reply.content, "🧩 " + id);
    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0].result, id.repeat(10000));
    assert.equal(reply.toolCalls[0].status, "done");
    assert.equal(run.exitError(1), "diagnostic\n" + id);
  }
  assert.equal(frames.size, 0);
});

test("completion can precede the launch response and consumer errors never stall the channel", async () => {
  const { runAgentPrompt } = transport(({ channel, runId }) => {
    if (runId === "reject") throw new Error("failed to start");
    channel.send(output("first", "bad", "last"));
    channel.send({ kind: "stderr", lines: ["stderr"] });
    if (runId === "read") channel.send({ kind: "error", message: "read error" });
    channel.send(done(null));
    return runId;
  });
  const records = [];
  await assert.rejects(runAgentPrompt(launch("a"), record => {
    if (record === "bad") throw new Error("bad input");
    records.push(record);
  }, line => records.push(line)), /bad input/);
  assert.deepEqual(records, ["first", "last", "stderr"]);
  await assert.rejects(runAgentPrompt(launch("reject"), () => {}, () => {}), /failed to start/);
  await assert.rejects(runAgentPrompt(launch("read"), () => {}, () => {}), /read error/);
  assert.equal(await runAgentPrompt(launch("ok"), () => {}, () => {}), null);
});

test("streamed Markdown retains complete blocks and matches a full GFM render on every update", () => {
  // Use real GFM, syntax highlighting and JSX. Supply just the two lifecycle
  // hooks to simulate successive commits on the same component without a DOM.
  const require = createRequire(import.meta.url);
  const file = new URL("../src/agent/AgentMarkdown.tsx", import.meta.url);
  const source = readFileSync(file, "utf8").replace('from "react";', 'from "reply-hooks";');
  const { outputFiles } = buildSync({
    stdin: {
      contents: source + `
        export { sameLine };
        export const Reference = ({ content }) =>
          <div className="agentMessageContent-md"><ReactMarkdown remarkPlugins={AGENT_REMARK_PLUGINS}
            components={AGENT_MARKDOWN_COMPONENTS}>{content}</ReactMarkdown></div>;`,
      resolveDir: new URL(".", file).pathname,
      loader: "tsx",
    },
    jsx: "automatic", platform: "node", format: "cjs", bundle: true, write: false,
    tsconfigRaw: {}, external: ["react", "reply-hooks"],
  });
  const ref = { current: null };
  const effects = [];
  const hooks = { ...React, useRef: () => ref, useLayoutEffect: fn => effects.push(fn) };
  const result = {};
  new Function("module", "require", outputFiles[0].text)(result, name =>
    name === "reply-hooks" ? hooks : require(name));
  const { AgentMarkdown, Reference, sameLine } = result.exports;
  // Closing a block comment can change the classes of a line even when
  // the source row is byte-for-byte identical. Reuse only exact matches.
  const line = { lang: "ts", line: [{ content: "a", types: ["function", "name"] }] };
  assert.ok(sameLine(line, structuredClone(line)));
  assert.ok(!sameLine(line, { ...line, lang: "python" }));
  assert.ok(!sameLine(line, { ...line, line: [] }));
  for (const change of [{ content: "b" }, { types: ["comment"] }, { types: ["function", "argument"] }, { empty: true }]) {
    assert.ok(!sameLine(line, { ...line, line: [{ ...line.line[0], ...change }] }));
  }
  const check = content => {
    const render = Component => renderToStaticMarkup(React.createElement(Component, { content }));
    assert.equal(render(AgentMarkdown), render(Reference));
    for (const effect of effects.splice(0)) effect();
  };
  let text = "# Reply\n\n[reference][id]\n\n~~~ts\nconst example = '東京';\n~~~\n\n" +
    "Paragraph of **formatted** text. ".repeat(80) + "\n\n- [ ] step one\n";
  check(text);
  const prefix = ref.current.blocks[0];
  assert.ok(prefix?.children);
  for (const delta of [
    "\n  - **sub", "task**\n\n| left | right |\n|---|---|\n|a|b|\n",
    "\n~~~text\nfirst\n\n" + "middle\n\n".repeat(300), "last\n~~~\n\nNext\n", "line\n",
  ]) {
    check(text += delta);
    assert.equal(ref.current.blocks[0], prefix);
  }
  check(text + "\n[id]: https://example.test/\n");
  check(text + "\n[^1]\n\n[^1]: footnote\n");
  check(text + "\n\uFEFFtext\n");
  check("Replaced\n\n" + text.slice(30));
  check("# Final answer");
});

function syntaxFixture() {
  const renderer = createRequire(import.meta.url)("prism-react-renderer");
  const deps = { "prism-react-renderer": renderer };
  const tokens = load("codeTokens", deps);
  const workers = [], commits = [];
  class Worker {
    constructor() {
      workers.push(this);
      this.sent = [];
      this.received = [];
      this.scope = { postMessage: data => {
        this.received.push(data);
        this.onmessage({ data });
      } };
      load("codeWorker", { "./codeTokens": tokens }, this.scope);
    }
    postMessage(data) { this.sent.push(data); }
    terminate() { this.closed = true; }
    next() { this.scope.onmessage({ data: this.sent.shift() }); }
  }
  let timeout;
  const { StreamSyntax } = load("streamSyntax", {
    ...deps, "./codeTokens": tokens, "./codeWorker?worker": Worker,
  }, {
    setTimeout(fn) { return timeout = fn; },
    clearTimeout(id) { if (id === timeout) timeout = undefined; },
  });
  const syntax = new StreamSyntax((snapshot, hint) => commits.push({ snapshot, hint }));
  function check(snapshot, code) {
    const commit = commits.at(-1);
    assert.equal(commit.snapshot, snapshot);
    if (!code) return assert.equal(commit.hint, undefined);
    const { prism, language } = commit.hint;
    assert.equal(commit.hint.code, code);
    const normalize = arr => renderer.normalizeTokens(arr);
    assert.deepEqual(normalize(prism.tokenize()), normalize(tokens.tokenize({ code, language })));
  }
  return { syntax, check, commits, workers, expire: () => timeout() };
}

const sampleCode = "const flag = 1; // 東京 🔥\n".repeat(1400);
function reply(text, language = "js") {
  return { messages: [{ role: "assistant", content: "Reply\n\n~~~" + language + "\n" + text }] };
}

test("a live code block retains every token and only transfers the changed suffix", () => {
  const { syntax, check, workers, commits } = syntaxFixture();
  const first = reply(sampleCode), small = reply("const x = 1;"), unsupported = reply(sampleCode, "unknown");
  for (const snapshot of [small, unsupported]) {
    syntax.publish(snapshot);
    check(snapshot);
  }
  assert.equal(workers.length, 0);
  syntax.publish(first);
  check(first, sampleCode);
  const [worker] = workers;
  const body = sampleCode + "const x = \x60Hello, ${1 + 3}\x60; /*\nconst y = 2;";
  const next = reply(body);
  syntax.publish(reply(sampleCode + "const"));
  syntax.publish(next);
  assert.equal(worker.sent.length, 1);
  worker.next();
  assert.equal(worker.received[0].tail, "[]");
  assert.equal(worker.sent.length, 1);
  worker.next();
  check(next, body);
  assert.ok(worker.received[1].keep > 1000 && worker.received[1].tail.length < 2000);
  const closed = reply(body + " */");
  syntax.publish(closed);
  worker.next();
  check(closed, body + " */");
  assert.equal(commits.length, 5);
  syntax.publish(reply(body + " */pending"));
  const edited = reply(sampleCode, "ts");
  syntax.publish(edited);
  assert.ok(worker.closed);
  worker.next();
  check(edited, sampleCode);
  const complete = reply(sampleCode + "\n~~~\nDone.", "ts");
  syntax.publish(complete);
  workers[1].next();
  assert.equal(workers.length, 2);
  assert.ok(workers[1].closed);
  check(complete);
});

test("completion, worker failures and timeouts cannot overwrite the latest chat snapshot", () => {
  for (const failure of ["error", "timeout", "wrong-index", "bad-json", "null", "finish"]) {
    const { syntax, check, workers, commits, expire } = syntaxFixture();
    syntax.publish(reply(sampleCode));
    const [worker] = workers;
    if (failure !== "timeout") worker.next();
    syntax.publish(reply(sampleCode + "1"));
    const last = reply(sampleCode + "12");
    syntax.publish(last);
    if (failure === "finish") syntax.close();
    if (failure === "timeout") expire();
    if (failure === "error") worker.onerror(new Event("error"));
    if (failure === "null") worker.onmessage({ data: null });
    if (failure === "wrong-index") worker.onmessage({ data: { id: 2, keep: -1, tail: "[]" } });
    if (failure === "bad-json") worker.onmessage({ data: { id: 2, keep: 0, tail: "{" } });
    assert.ok(worker.closed);
    worker.next();
    if (failure === "finish") assert.equal(commits.length, 1);
    else {
      assert.equal(commits.length, 2);
      check(last);
      const again = reply(sampleCode + "123");
      syntax.publish(again);
      assert.equal(workers.length, 1);
      check(again);
    }
  }
});
