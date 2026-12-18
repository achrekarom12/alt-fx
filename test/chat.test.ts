import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { FxAgent, FxTurn, FxTurnEvent } from "libfx";
import { runChat } from "../src/chat.js";
import { openConversations } from "../src/conversations.js";

function mockAgent(events?: FxTurnEvent[]) {
  const calls: [string, string][] = [];
  let count = 0;
  const agent: Pick<FxAgent, "session"> = {
    session(existing) {
      let id = existing ?? null;
      return {
        get id() { return id; },
        prompt(text): FxTurn {
          const sessionId = id ??= `session-${++count}`;
          calls.push([sessionId, String(text)]);
          return {
            messageId: "test",
            accepted: Promise.resolve({ sessionId, messageId: "test" }),
            result: Promise.resolve({ messageId: "test", stopReason: "end_turn" }),
            readable: new ReadableStream(),
            async *[Symbol.asyncIterator]() {
              yield* events ?? [
                { type: "text_delta", delta: "line  1\n" },
                { type: "text_delta", delta: "  line 2" },
              ];
            },
          };
        },
        stream() { throw new Error("Unexpected stream call"); },
        cancel() { throw new Error("Unexpected cancel call"); },
        steer() { throw new Error("Unexpected steer call"); },
        resume() { throw new Error("Unexpected resume call"); },
        checkpoint() { throw new Error("Unexpected checkpoint call"); },
      };
    },
  };
  return { agent, calls };
}

function capture() {
  let value = "";
  const stream = new Writable({ write(chunk, _encoding, done) { value += chunk; done(); } });
  return { stream, text: () => value };
}

test("chat keeps turns together, can switch sessions, and resumes from the reopened index", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alt-fx-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = path.join(dir, "app.db");

  async function chat(lines: string) {
    const store = openConversations(filename);
    const { agent, calls } = mockAgent();
    const output = capture();
    const status = capture();
    try {
      await runChat(agent, store, {
        input: Readable.from([lines]),
        output: output.stream,
        status: status.stream,
        terminal: false,
      });
      return { calls, output: output.text(), status: status.text(), rows: store.list() };
    } finally {
      store.close();
    }
  }

  const first = await chat("one\ntwo\n/new\nthree\n/new\n/exit\nignored\n");
  assert.deepEqual(first.calls, [["session-1", "one"], ["session-1", "two"], ["session-2", "three"]]);
  assert.equal(first.output, "line  1\n  line 2\n".repeat(3));
  assert.equal(first.rows.length, 2);

  const second = await chat("/resume list\n/resume\nlatest\n/resume missing\n/resume session-1\nolder\n/exit\n");
  assert.deepEqual(second.calls, [["session-2", "latest"], ["session-1", "older"]]);
  assert.match(second.status, /session-1  \d{4}-/);
  assert.match(second.status, /Conversation not found/);
});

test("terminal /resume opens a picker and only switches sessions on Enter", { timeout: 2_000 }, async (t) => {
  const store = openConversations(":memory:");
  const input = new PassThrough();
  const output = capture();
  const status = capture();
  const { agent, calls } = mockAgent();
  const chat = runChat(agent, store, { input, output: output.stream, status: status.stream, terminal: true });
  t.after(async () => {
    input.end();
    try { await chat; } finally { store.close(); }
  });
  async function send(keys: string) {
    input.write(keys);
    await setImmediate();
  }

  await send("/resume\r");
  assert.match(status.text(), /No saved conversations/);
  store.record("older", "2026-01-01");
  store.record("newest", "2026-01-02");

  await send("/resume\r");
  assert.match(output.text(), /1\. newest[^\n]*\n  2\. older/);
  assert.match(output.text(), /Selected: 1\/2/);
  assert.doesNotMatch(status.text(), /Resumed/);
  await send("\x1b[B");
  assert.match(output.text(), /Selected: 2\/2$/);
  await send("\x1b[A");
  assert.match(output.text(), /Selected: 1\/2$/);
  await send("\x1b[B\r");
  assert.match(status.text(), /Resumed older\./);

  await send("/resume\r");
  await send("\x03");
  assert.match(status.text(), /Resume cancelled\./);
  await send("follow-up\r");
  assert.deepEqual(calls, [["older", "follow-up"]]);
  await send("/exit\r");
  await chat;
});

const toolEvents: FxTurnEvent[] = [
  { type: "tool_start", id: "read", name: "read_file", input: { path: "src/chat.ts" } },
  { type: "tool_start", id: "cmd", name: "run_command", input: { command: "pnpm test" } },
  { type: "tool_end", id: "cmd", name: "run_command", isError: false, content: JSON.stringify({ exitCode: 1, stderr: "\x1b[31mOne test failed\x1b[0m\nmore output" }) },
  { type: "tool_end", id: "read", name: "read_file", isError: false, content: JSON.stringify({ content: "file contents are not an activity preview" }) },
  { type: "text_delta", delta: "I’ll revise the draft." },
  { type: "tool_start", id: "write", name: "write_file", input: { path: "essays/ai.md", contents: "draft text" } },
  { type: "tool_end", id: "write", name: "write_file", isError: false, content: JSON.stringify({ bytes: 123 }) },
  { type: "text_delta", delta: "Draft " },
  { type: "text_delta", delta: "saved." },
];

test("interactive chat groups tools in order, reports failures, and separates streamed replies", { timeout: 2_000 }, async (t) => {
  const input = new PassThrough();
  const store = openConversations(":memory:");
  const transcript = capture();
  const { agent } = mockAgent(toolEvents);
  Object.assign(transcript.stream, { isTTY: true, columns: 80 });
  const chat = runChat(agent, store, { input, output: transcript.stream, status: transcript.stream, terminal: true });
  t.after(async () => {
    input.end();
    try { await chat; } finally { store.close(); }
  });
  input.write("draft an essay\r");
  await setImmediate();
  input.end("/exit\r");
  await chat;

  const raw = transcript.text();
  const output = stripVTControlCharacters(raw);
  assert.match(raw, /Working…\x1b\[1G\x1b\[2K/);
  assert.match(output, /• Read files, ran commands ×\n├ Read src\/chat\.ts\n└ Exited 1 pnpm test · One test failed\n\nI’ll revise the draft\.\n/);
  assert.match(output, /• Wrote files ✓\n└ Wrote essays\/ai\.md · 123 bytes\n\nDraft saved\.\n/);
  assert.doesNotMatch(raw, /\x1b\[31m|more output|file contents are not|draft text|tool called/);
});

test("piped chat keeps plain reply output and existing tool notices", async () => {
  const store = openConversations(":memory:");
  const output = capture();
  const status = capture();
  try {
    await runChat(mockAgent(toolEvents).agent, store, {
      input: Readable.from(["draft an essay\n/exit\n"]), output: output.stream, status: status.stream, terminal: false,
    });
    assert.equal(output.text(), "I’ll revise the draft.Draft saved.\n");
    assert.match(status.text(), /read_file tool called\nrun_command tool called\nwrite_file tool called\n$/);
  } finally {
    store.close();
  }
});

test("record preserves creation time and orders sessions by last activity", () => {
  const store = openConversations(":memory:");
  try {
    store.record("a", "2026-01-01");
    store.record("b", "2026-01-02");
    store.record("a", "2026-01-03");
    assert.deepEqual({ ...store.get("a") }, { id: "a", createdAt: "2026-01-01", updatedAt: "2026-01-03" });
    assert.deepEqual(store.list().map(({ id }) => id), ["a", "b"]);
  } finally {
    store.close();
  }
});
