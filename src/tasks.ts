import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FxAgentTool, FxToolContext } from "libfx";

const STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
const MAX_TASKS = 50;
const MAX_ID_LENGTH = 64;
const MAX_SUBJECT_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2_000;

type TaskStatus = (typeof STATUSES)[number];
type Task = {
  id: string;
  subject: string;
  description: string;
  status: TaskStatus;
};
type Store = { sessions: Record<string, Task[]> };
type ToolResult = Record<string, unknown>;

function isTaskStatus(value: string): value is TaskStatus {
  return (STATUSES as readonly string[]).includes(value);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required`);
  return value.trim();
}

function optionalString(value: unknown, label: string, max: number): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  const text = value.trim();
  if (text.length > max) throw new Error(`${label} must be at most ${max} characters`);
  return text;
}

function parseId(value: unknown): string {
  const id = requireString(value, "id");
  if (id.length > MAX_ID_LENGTH || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
    throw new Error("id must be 1–64 characters of letters, digits, '_' or '-', starting with a letter or digit");
  }
  return id;
}

function parseStatus(value: unknown): TaskStatus | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string" || !isTaskStatus(value)) {
    throw new Error("status must be pending, in_progress, completed, or cancelled");
  }
  return value;
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function createTaskTools(tasksFile: string): readonly FxAgentTool[] {
  let chain: Promise<unknown> = Promise.resolve();
  let cache: Store | undefined;

  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const result = chain.then(run, run);
    chain = result.then(() => undefined, () => undefined);
    return result;
  };

  const load = async (): Promise<Store> => {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(await readFile(tasksFile, "utf8")) as Store;
      cache = parsed?.sessions && typeof parsed.sessions === "object" ? { sessions: parsed.sessions } : { sessions: {} };
    } catch (error) {
      if (!isEnoent(error)) throw error;
      cache = { sessions: {} };
    }
    return cache;
  };

  const save = async (store: Store) => {
    cache = store;
    await mkdir(path.dirname(tasksFile), { recursive: true });
    await writeFile(tasksFile, JSON.stringify(store), "utf8");
  };

  const tasksFor = (store: Store, sessionId: string): Task[] => {
    const tasks = store.sessions[sessionId];
    if (tasks) return tasks;
    const created: Task[] = [];
    store.sessions[sessionId] = created;
    return created;
  };

  const taskWrite: FxAgentTool = {
    name: "task_write",
    description:
      "Record the steps of a complex or multi-hop request before doing the work. Each task needs a stable id, a short subject, and what done looks like. Writing an existing id refreshes its text and keeps its status. Skip this for a single lookup or a one-step change.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TASKS,
          description: "Steps to add or refresh, in the order they should be done.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Stable id, unique in this conversation. Reuse it to update the same task." },
              subject: { type: "string", description: "Short name of the step." },
              description: { type: "string", description: "What finishing this step produces." },
            },
            required: ["id", "subject"],
            additionalProperties: false,
          },
        },
      },
      required: ["tasks"],
      additionalProperties: false,
    },
    idempotent: true,
    writes: true,
    async execute(input: { tasks?: unknown }, context: FxToolContext): Promise<ToolResult> {
      if (!Array.isArray(input.tasks) || input.tasks.length === 0) throw new Error("tasks must be a non-empty array");
      if (input.tasks.length > MAX_TASKS) throw new Error(`tasks accepts at most ${MAX_TASKS} items`);
      const incoming = input.tasks.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("each task must be an object");
        const task = item as { id?: unknown; subject?: unknown; description?: unknown };
        const subject = requireString(task.subject, "subject");
        if (subject.length > MAX_SUBJECT_LENGTH) throw new Error(`subject must be at most ${MAX_SUBJECT_LENGTH} characters`);
        return {
          id: parseId(task.id),
          subject,
          description: optionalString(task.description, "description", MAX_DESCRIPTION_LENGTH) ?? "",
        };
      });
      const ids = new Set<string>();
      for (const task of incoming) {
        if (ids.has(task.id)) throw new Error(`duplicate task id ${task.id}`);
        ids.add(task.id);
      }

      return exclusive(async () => {
        const store = await load();
        const tasks = tasksFor(store, context.sessionId);
        let created = 0;
        let updated = 0;
        for (const item of incoming) {
          const existing = tasks.find((task) => task.id === item.id);
          if (existing) {
            existing.subject = item.subject;
            existing.description = item.description;
            updated += 1;
          } else {
            if (tasks.length >= MAX_TASKS) throw new Error(`a conversation can hold at most ${MAX_TASKS} tasks`);
            tasks.push({ ...item, status: "pending" });
            created += 1;
          }
        }
        await save(store);
        return { created, updated, tasks };
      });
    },
  };

  const taskUpdate: FxAgentTool = {
    name: "task_update",
    description:
      "Update one task while working a multi-step request. Set it in_progress before starting, completed when the step is done, or cancelled if it should not be done. Only one task may be in_progress.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Id of the task to update." },
        status: {
          type: "string",
          enum: [...STATUSES],
          description: "pending, in_progress, completed, or cancelled.",
        },
        subject: { type: "string", description: "Replacement subject." },
        description: { type: "string", description: "Replacement description." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    idempotent: true,
    writes: true,
    async execute(input: {
      id?: unknown;
      status?: unknown;
      subject?: unknown;
      description?: unknown;
    }, context: FxToolContext): Promise<ToolResult> {
      const id = parseId(input.id);
      const status = parseStatus(input.status);
      const subject = optionalString(input.subject, "subject", MAX_SUBJECT_LENGTH);
      const description = optionalString(input.description, "description", MAX_DESCRIPTION_LENGTH);
      if (!status && subject == null && description == null) {
        throw new Error("provide status, subject, or description");
      }

      return exclusive(async () => {
        const store = await load();
        const tasks = tasksFor(store, context.sessionId);
        const task = tasks.find((item) => item.id === id);
        if (!task) return { error: `task ${id} was not found` };
        if (status === "in_progress") {
          const active = tasks.find((item) => item.status === "in_progress" && item.id !== id);
          if (active) return { error: `task ${active.id} is already in_progress. Finish or cancel it first.` };
        }
        if (status) task.status = status;
        if (subject != null) task.subject = subject;
        if (description != null) task.description = description;
        await save(store);
        return { task };
      });
    },
  };

  const listTasks: FxAgentTool = {
    name: "list_tasks",
    description:
      "List this conversation's tasks in the order they were added. Use it to see which steps of a multi-hop request are still open.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [...STATUSES],
          description: "When set, only tasks in this status are returned.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    idempotent: true,
    async execute(input: { status?: unknown }, context: FxToolContext): Promise<ToolResult> {
      const status = parseStatus(input.status);
      return exclusive(async () => {
        const store = await load();
        const all = tasksFor(store, context.sessionId);
        const tasks = status ? all.filter((task) => task.status === status) : all;
        const open = all.filter((task) => task.status === "pending" || task.status === "in_progress").length;
        return { tasks, open };
      });
    },
  };

  return [taskWrite, taskUpdate, listTasks];
}
