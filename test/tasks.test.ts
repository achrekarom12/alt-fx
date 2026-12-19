import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { FxToolContext } from "libfx";
import { createTools } from "../src/tools.js";

function context(sessionId: string): FxToolContext {
  return { signal: new AbortController().signal, executionId: "exec", sessionId };
}

test("task tools keep a per-session plan and allow one active task", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alt-fx-tasks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tools = createTools({ tasksFile: path.join(dir, "agent-tasks.json") });
  const call = async (name: string, input: Record<string, unknown>, ctx: FxToolContext) => {
    const found = tools.find((item) => item.name === name);
    assert.ok(found?.execute);
    const result = await found.execute(input, ctx);
    assert.ok(result && typeof result === "object" && !Array.isArray(result));
    return result as Record<string, unknown>;
  };

  const first = context("session-a");
  const written = await call("task_write", {
    tasks: [
      { id: "find", subject: "Find the handler", description: "Locate the chat entrypoint" },
      { id: "edit", subject: "Edit the handler", description: "Apply the change" },
    ],
  }, first);
  assert.deepEqual(written, {
    created: 2,
    updated: 0,
    tasks: [
      { id: "find", subject: "Find the handler", description: "Locate the chat entrypoint", status: "pending" },
      { id: "edit", subject: "Edit the handler", description: "Apply the change", status: "pending" },
    ],
  });

  const again = await call("task_write", {
    tasks: [{ id: "find", subject: "Find the handler", description: "Locate the chat entrypoint" }],
  }, first);
  assert.equal(again.created, 0);
  assert.equal(again.updated, 1);
  assert.equal((again.tasks as { id: string; status: string }[])[0]?.status, "pending");

  const started = await call("task_update", { id: "find", status: "in_progress" }, first);
  assert.equal((started.task as { status: string }).status, "in_progress");
  const blocked = await call("task_update", { id: "edit", status: "in_progress" }, first);
  assert.match(String(blocked.error), /find is already in_progress/);

  await call("task_update", { id: "find", status: "completed" }, first);
  const listed = await call("list_tasks", {}, first);
  assert.equal(listed.open, 1);
  assert.deepEqual((listed.tasks as { id: string; status: string }[]).map((task) => [task.id, task.status]), [
    ["find", "completed"],
    ["edit", "pending"],
  ]);

  const other = await call("list_tasks", {}, context("session-b"));
  assert.deepEqual(other.tasks, []);
  assert.equal(other.open, 0);
});
