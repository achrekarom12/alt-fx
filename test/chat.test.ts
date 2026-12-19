import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { FxAgent, FxStreamLine, FxTurn, FxTurnEvent } from "libfx";
import { runChat } from "../src/chat.js";
import { openConversations } from "../src/conversations.js";
import { createTaskTools } from "../src/tasks.js";

function mockAgent(
  events?: FxTurnEvent[] | ((signal: AbortSignal | undefined) => AsyncIterable<FxTurnEvent>),
  histories = new Map<string, FxStreamLine[]>(),
) {
  const calls: [string, string][] = [];
  let count = 0;
  const agent: Pick<FxAgent, "session"> = {
    session(existing) {
      let id = existing ?? null;
      return {
        get id() { return id; },
        prompt(text, options): FxTurn {
          const sessionId = id ??= `session-${++count}`;
          calls.push([sessionId, String(text)]);
          const history = histories.get(sessionId) ?? [];
          histories.set(sessionId, history);
          const messageId = `message-${history.length}`;
          const result = { messageId, stopReason: "end_turn" } as const;
          history.push({ type: "turn_start", sessionId, messageId, input: String(text) });
          return {
            messageId,
            accepted: Promise.resolve({ sessionId, messageId }),
            result: Promise.resolve(result),
            readable: new ReadableStream(),
            async *[Symbol.asyncIterator]() {
              for await (const event of (typeof events === "function" ? events(options?.signal) : events) ?? [
                { type: "text_delta", delta: "line  1\n" },
                { type: "text_delta", delta: "  line 2" },
              ] as const) {
                history.push({ ...event, messageId });
                yield event;
              }
              history.push({ type: "turn_end", ...result });
            },
          };
        },
        stream() {
          const bytes = new TextEncoder().encode((histories.get(id ?? "") ?? []).map((event) => `${JSON.stringify(event)}\n`).join(""));
          return new ReadableStream({ start(controller) {
            // Exercise arbitrary byte boundaries in the saved NDJSON.
            for (let i = 0; i < bytes.length; i += 23) controller.enqueue(bytes.subarray(i, i + 23));
            controller.close();
          } });
        },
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
  const histories = new Map<string, FxStreamLine[]>();

  async function chat(lines: string) {
    const store = openConversations(filename);
    const { agent, calls } = mockAgent(undefined, histories);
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

  const second = await chat("/resume list\n/resume\nlatest\n/resume missing\n/resume 2\nolder\n/exit\n");
  assert.deepEqual(second.calls, [["session-2", "latest"], ["session-1", "older"]]);
  assert.equal(second.output, "line  1\n  line 2\n".repeat(2), "stdout contains only new replies");
  assert.match(second.status, /1\. three  \d{4}-[^\n]+\n  2\. one  \d{4}-/);
  assert.match(second.status, /You:\n    three\n\n  Assistant:\n    line  1\n      line 2/);
  assert.match(second.status, /You:\n    one\n\n  Assistant:[\s\S]*You:\n    two\n\n  Assistant:/);
  assert.match(second.status, /Conversation not found/);
  assert.doesNotMatch(second.status, /session-\d/);
});

test("terminal /resume opens a picker and only switches sessions on Enter", { timeout: 2_000 }, async (t) => {
  const store = openConversations(":memory:");
  const input = new PassThrough();
  const output = capture();
  const status = capture();
  const history = (sessionId: string, firstMessage: string): FxStreamLine[] => [
    { type: "turn_start", sessionId, messageId: "first", input: firstMessage },
    { type: "text_delta", messageId: "first", delta: "Saved " },
    { type: "text_delta", messageId: "first", delta: "reply." },
    { type: "tool_end", messageId: "first", name: "read", id: "read", isError: false, content: "Do not replay tool output" },
    { type: "turn_end", messageId: "first", stopReason: "end_turn" },
  ];
  const { agent, calls } = mockAgent(undefined, new Map([
    ["older", history("older", "Fix the \x1b[31mparser\x1b[0m")],
    ["newest", history("newest", "Review the tests")],
  ]));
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
  assert.match(output.text(), /1\. Review the tests[^\n]*\n  2\. Fix the parser/);
  assert.doesNotMatch(output.text(), /newest|older|Saved reply/);
  assert.match(output.text(), /Selected: 1\/2/);
  assert.doesNotMatch(status.text(), /Resumed/);
  await send("\x1b[B");
  assert.match(output.text(), /Selected: 2\/2$/);
  await send("\x1b[A");
  assert.match(output.text(), /Selected: 1\/2$/);
  await send("\x1b[B\r");
  assert.match(status.text(), /Resumed conversation\./);
  assert.match(output.text(), /You:\n    Fix the parser\n\n  Assistant:\n    Saved reply\./);
  assert.doesNotMatch(output.text(), /Do not replay tool output/);

  await send("/resume\r");
  await send("\x03");
  assert.match(status.text(), /Resume cancelled\./);
  await send("follow-up\r");
  assert.deepEqual(calls, [["older", "follow-up"]]);
  await send("/exit\r");
  await chat;
});

const toolEvents: FxTurnEvent[] = [
  { type: "tool_start", id: "read", name: "read", input: { path: "src/chat.ts" } },
  { type: "tool_start", id: "cmd", name: "bash", input: { command: "pnpm test" } },
  { type: "tool_end", id: "cmd", name: "bash", isError: false, content: JSON.stringify({ exitCode: 1, stderr: "\x1b[31mOne test failed\x1b[0m\nmore output" }) },
  { type: "tool_end", id: "read", name: "read", isError: false, content: JSON.stringify({ content: "file contents are not an activity preview" }) },
  { type: "text_delta", delta: "I’ll revise the draft." },
  { type: "tool_start", id: "write", name: "write", input: { path: "essays/ai.md", contents: "draft text" } },
  { type: "tool_end", id: "write", name: "write", isError: false, content: JSON.stringify({ bytes: 123 }) },
  { type: "text_delta", delta: "Draft " },
  { type: "text_delta", delta: "saved." },
];

test("interactive chat shows starts and results for overlapping tools without breaking streamed replies", { timeout: 2_000 }, async (t) => {
  const input = new PassThrough();
  const store = openConversations(":memory:");
  const transcript = capture();
  const { agent } = mockAgent([
    ...toolEvents,
    { type: "text_delta", delta: "\n" },
    { type: "text_delta", delta: "\n  second line\nthird" },
    { type: "text_delta", delta: " line\n" },
  ]);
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
  assert.match(output, /▸ read  src\/chat\.ts · started[^\n]*\n[^\n]*▸ bash  pnpm test · started/);
  assert.match(output, /× bash  pnpm test · exit 1 · \d+ms · One test failed[^\n]*\n[^\n]*✓ read  src\/chat\.ts · done · \d+ms/);
  assert.match(output, /  I’ll revise the draft\.\n  ▸ write  essays\/ai\.md · started/);
  assert.match(output, /✓ write  essays\/ai\.md · done · \d+ms · 123 bytes/);
  assert.match(output, /  Draft saved\.\n\n    second line\n  third line\n  • Done  \d+ms · 3 tools\n\n› /);
  assert.doesNotMatch(raw, /more output|file contents are not|draft text/);
});

test("a slow tool is visible before it returns, and Ctrl+C clears the live timer", { timeout: 5_000 }, async (t) => {
  const input = new PassThrough();
  const store = openConversations(":memory:");
  const transcript = capture();
  Object.assign(transcript.stream, { isTTY: true, columns: 80 });
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { agent } = mockAgent(async function* (signal) {
    yield { type: "tool_start", id: "slow", name: "bash", input: { command: "pnpm test" } };
    await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
    signal!.throwIfAborted();
  });
  const chat = runChat(agent, store, { input, output: transcript.stream, status: transcript.stream, terminal: true });
  t.after(async () => {
    if (!input.writableEnded) input.end("\x03");
    try { await chat; } finally { store.close(); }
  });

  input.write("run tests\r");
  await setImmediate();
  assert.match(transcript.text(), /pnpm test · started/);
  assert.doesNotMatch(transcript.text(), /no result|Cancelled/);
  now = 1270;
  if (process.env.TERM !== "dumb") {
    const before = transcript.text().length;
    t.mock.timers.tick(120);
    assert.match(transcript.text().slice(before), /\x1b\[2K.*1s · Running 1 tool/);
  }

  input.write("\x03");
  await setImmediate();
  assert.match(stripVTControlCharacters(transcript.text()), /pnpm test · no result · 1\.2s\n  – Cancelled  1\.2s · 1 tool\n/);
  const after = transcript.text();
  t.mock.timers.tick(120);
  assert.equal(transcript.text(), after);
  input.end("/exit\r");
  await chat;
});

test("piped chat keeps replies on stdout and plain tool activity on stderr", async () => {
  const store = openConversations(":memory:");
  const output = capture();
  const status = capture();
  try {
    await runChat(mockAgent(toolEvents).agent, store, {
      input: Readable.from(["draft an essay\n/exit\n"]), output: output.stream, status: status.stream, terminal: false,
    });
    assert.equal(output.text(), "I’ll revise the draft.Draft saved.\n");
    assert.match(status.text(), /▸ read[^\n]*started\n[\s\S]*▸ bash[^\n]*started\n[\s\S]*▸ write[^\n]*started\n/);
    assert.match(status.text(), /• Done  \d+ms · 3 tools\n$/);
    assert.doesNotMatch(status.text(), /\x1b/);
  } finally {
    store.close();
  }
});

test("task activity shows the saved plan, individual status changes, and filtered lists", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alt-fx-task-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tools = createTaskTools(path.join(dir, "tasks.json"));
  const { agent } = mockAgent(async function* (signal) {
    const calls = [
      ["task_write", { tasks: [
        { id: "find", subject: "Find the \x1b[31mhandler\x1b[0m\nfirst", description: "Internal task details" },
        { id: "edit", subject: "Edit the handler" },
        { id: "verify", subject: "Verify the change" },
      ] }],
      ["task_update", { id: "find", status: "in_progress" }],
      ["task_update", { id: "edit", status: "in_progress" }], // Refused: find is still active.
      ["task_update", { id: "find", status: "completed" }],
      ["task_update", { id: "edit", status: "cancelled" }],
      ["list_tasks", { status: "pending" }],
    ] as const;
    for (const [index, [name, input]] of calls.entries()) {
      const id = String(index);
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool?.execute && signal);
      yield { type: "tool_start", id, name, input };
      const result = await tool.execute(input, { executionId: id, sessionId: "session-1", signal });
      yield { type: "tool_end", id, name, isError: false, content: JSON.stringify(result) };
    }
    yield { type: "text_delta", delta: "Plan recorded." };
  });
  const store = openConversations(":memory:");
  t.after(() => store.close());
  const output = capture();
  const status = capture();
  await runChat(agent, store, {
    input: Readable.from(["make a plan\n/exit\n"]), output: output.stream, status: status.stream, terminal: false,
  });

  const log = status.text();
  assert.deepEqual(log.split("\n").filter((line) => line.startsWith("    ")), [
    "    ○ Find the handler first (find) · Pending",
    "    ○ Edit the handler (edit) · Pending",
    "    ○ Verify the change (verify) · Pending",
    "    ◐ Find the handler first (find) · In progress",
    "    ✓ Find the handler first (find) · Completed",
    "    – Edit the handler (edit) · Cancelled",
    "    ○ Verify the change (verify) · Pending",
  ]);
  assert.match(log, /× task_update  edit · failed · [^\n]+find is already in_progress/);
  assert.doesNotMatch(log, /\x1b|Internal task details/);
  assert.equal(output.text(), "Plan recorded.\n");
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
