import { clearLine, cursorTo } from "node:readline";
import type { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { FxTurnEvent } from "libfx";

type ToolEvent = Extract<FxTurnEvent, { type: "tool_start" | "tool_end" }>;
type Fields = Record<string, unknown>;
type Entry = { name: string; detail: string; startedAt: number };
type Outcome = "Done" | "Cancelled" | "Failed";

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function preview(value: unknown, limit = 100): string {
  if (typeof value !== "string") return "";
  const clean = stripVTControlCharacters(value).replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  const chars = Array.from(clean.slice(0, limit * 2));
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : clean;
}

function describe(name: string, input: Fields): string {
  switch (name) {
    case "read": case "write": case "edit": return preview(input.path);
    case "glob": case "grep": return preview(input.pattern);
    case "web_search": return preview(input.query);
    case "bash": return preview(input.command);
    case "task_update": return preview(input.id, 40);
    default: return "";
  }
}

function resultFields(content?: string): Fields {
  if (!content || !content.trimStart().startsWith("{")) return {};
  try { return fields(JSON.parse(content)); } catch { return {}; }
}

function count(items: unknown, singular: string, plural = `${singular}s`): string {
  return Array.isArray(items) ? `${items.length} ${items.length === 1 ? singular : plural}` : "";
}

function taskStatus(status: unknown) {
  switch (status) {
    case "pending": return ["○", "Pending", 2] as const;
    case "in_progress": return ["◐", "In progress", 36] as const;
    case "completed": return ["✓", "Completed", 32] as const;
    case "cancelled": return ["–", "Cancelled", 33] as const;
    default: return undefined;
  }
}

function complete(event: Extract<ToolEvent, { type: "tool_end" }>) {
  const result = resultFields(event.content);
  const failedExit = event.name === "bash" && typeof result.exitCode === "number" && result.exitCode !== 0;
  const stopped = event.name === "bash" && result.exitCode === null;
  let label = "done";
  let note = "";
  let tasks: unknown[] = [];
  if (result.cancelled === true) {
    label = "cancelled";
  } else if (failedExit || stopped) {
    label = stopped ? "stopped" : `exit ${result.exitCode}`;
    note = preview(typeof result.stderr === "string" ? result.stderr.trim().split(/\r?\n/, 1)[0] : "", 90);
  } else if (event.isError || result.error) {
    label = "failed";
    note = preview(result.error ?? (event.isError && !event.content?.trimStart().startsWith("{") ? event.content : undefined), 90);
  } else {
    switch (event.name) {
      case "glob": note = count(result.files, "file"); break;
      case "grep": note = count(result.matches, "match", "matches"); break;
      case "web_search": note = count(result.results, "source"); break;
      case "write": if (typeof result.bytes === "number") note = `${result.bytes} bytes`; break;
      case "task_write": case "list_tasks":
        if (Array.isArray(result.tasks)) {
          tasks = result.tasks;
          note = count(tasks, "task");
        }
        break;
      case "task_update": tasks = [result.task]; break;
    }
  }
  return { label, note, tasks, path: preview(result.path), truncated: result.truncated === true };
}

function duration(ms: number): string {
  if (ms < 1000) return `${Math.floor(ms)}ms`;
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function createActivity(status: Writable, terminal: boolean) {
  const tty = status as Writable & { isTTY?: boolean; columns?: number };
  const live = terminal && tty.isTTY && process.env.TERM !== "dumb";
  const color = live && !process.env.NO_COLOR;
  const startedAt = performance.now();
  const pending = new Map<string, Entry>();
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frame = 0;
  let toolCount = 0;
  let visible = false;
  let streaming = false;
  let cancelling = false;

  function paint(text: string, code: number) {
    return color ? `\x1b[${code}m${text}\x1b[0m` : text;
  }

  function clearProgress() {
    if (!visible) return;
    cursorTo(status, 0);
    clearLine(status, 0);
    visible = false;
  }

  function refresh() {
    if (!live || streaming) return;
    clearProgress();
    const elapsed = Math.floor((performance.now() - startedAt) / 1000);
    const state = cancelling ? "Cancelling" : pending.size ? `Running ${pending.size} ${pending.size === 1 ? "tool" : "tools"}` : "Working";
    const line = `${frames[frame++ % frames.length]} ${elapsed}s · ${state}${cancelling ? "" : " · Ctrl+C to cancel"}`;
    const width = Math.max(0, (tty.columns ?? 80) - 1);
    if (!width) return;
    status.write(paint(line.slice(0, width), 2));
    visible = true;
  }

  function row(mark: string, name: string, details: string[], code: number) {
    const detail = details.filter(Boolean).join(" · ");
    status.write(`  ${paint(mark, code)} ${paint(name, 1)}${detail ? `  ${detail}` : ""}\n`);
  }

  function taskRow(value: unknown) {
    const task = fields(value);
    const state = taskStatus(task.status);
    const id = preview(task.id, 64);
    if (!id || !state) return;
    const [mark, label, code] = state;
    const subject = preview(task.subject, 200);
    const title = subject && subject !== id ? `${subject} (${id})` : id;
    status.write(`    ${paint(mark, code)} ${title} · ${paint(label, code)}\n`);
  }

  refresh();
  const timer = live ? setInterval(refresh, 120).unref() : undefined;

  return {
    text() {
      streaming = true;
      clearProgress();
    },
    cancel() {
      cancelling = true;
      refresh();
    },
    record(event: ToolEvent) {
      streaming = false;
      clearProgress();
      const name = preview(event.name, 60) || "tool";
      if (event.type === "tool_start") {
        const detail = describe(event.name, fields(event.input));
        pending.set(event.id, { name, detail, startedAt: performance.now() });
        toolCount++;
        row("▸", name, [detail, "started"], 36);
      } else {
        const entry = pending.get(event.id);
        if (!entry) toolCount++;
        pending.delete(event.id);
        const result = complete(event);
        const mark = result.label === "done" ? ["✓", 32] as const :
          result.label === "cancelled" ? ["–", 33] as const : ["×", 31] as const;
        row(mark[0], name, [entry?.detail || result.path, result.label,
          entry ? duration(performance.now() - entry.startedAt) : "", result.note, result.truncated ? "truncated" : ""], mark[1]);
        for (const task of result.tasks) taskRow(task);
      }
      refresh();
    },
    finish(outcome: Outcome, error?: unknown) {
      if (timer) clearInterval(timer);
      clearProgress();
      for (const { name, detail, startedAt } of pending.values()) {
        row("–", name, [detail, "no result", duration(performance.now() - startedAt)], 33);
      }
      pending.clear();
      const summary = [duration(performance.now() - startedAt), `${toolCount} ${toolCount === 1 ? "tool" : "tools"}`];
      if (error !== undefined) summary.push(preview(error instanceof Error ? error.message : String(error), 180));
      row(outcome === "Done" ? "•" : outcome === "Cancelled" ? "–" : "×", outcome, summary,
        outcome === "Done" ? 36 : outcome === "Cancelled" ? 33 : 31);
    },
  };
}
