import { clearLine, cursorTo } from "node:readline";
import type { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { FxTurnEvent } from "libfx";

type ToolEvent = Extract<FxTurnEvent, { type: "tool_start" | "tool_end" }>;
type Fields = Record<string, unknown>;
type Entry = {
  group: string;
  label: string;
  detail: string;
  outcome: "pending" | "ok" | "error" | "cancelled";
};

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function preview(value: unknown, limit = 100): string {
  if (typeof value !== "string") return "";
  const clean = stripVTControlCharacters(value).replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  const chars = Array.from(clean.slice(0, limit * 2));
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : clean;
}

function describe(name: string, input: Fields): Entry {
  const path = preview(input.path);
  const query = preview(input.query);
  const descriptions: Record<string, [string, string, string]> = {
    read_file: ["Read files", "Read", path],
    list_directory: ["Listed directories", "Listed", path || "."],
    find_files: ["Matched file patterns", "Matched", preview(input.pattern)],
    search_files: ["Searched files", "Searched", query],
    web_search: ["Searched the web", "Searched the web for", query],
    write_file: ["Wrote files", "Wrote", path],
    edit_file: ["Edited files", "Edited", path],
    run_command: ["Ran commands", "Ran", preview(input.command)],
  };
  const [group, label, detail] = Object.hasOwn(descriptions, name)
    ? descriptions[name]!
    : ["Used tools", "Used", preview(name, 60)];
  return { group, label, detail, outcome: "pending" };
}

function resultFields(content?: string): Fields {
  if (!content || !content.trimStart().startsWith("{")) return {};
  try { return fields(JSON.parse(content)); } catch { return {}; }
}

function count(items: unknown, singular: string, plural = `${singular}s`): string {
  return Array.isArray(items) ? `${items.length} ${items.length === 1 ? singular : plural}` : "";
}

function complete(entry: Entry, event: Extract<ToolEvent, { type: "tool_end" }>) {
  const result = resultFields(event.content);
  entry.detail ||= preview(result.path);
  const failedExit = event.name === "run_command" && typeof result.exitCode === "number" && result.exitCode !== 0;
  const interrupted = event.name === "run_command" && result.exitCode === null;
  entry.outcome = result.cancelled === true ? "cancelled" :
    event.isError || result.error || failedExit || interrupted ? "error" : "ok";

  let note = "";
  if (entry.outcome === "cancelled") {
    entry.label = "Cancelled command";
  } else if (failedExit || interrupted) {
    entry.label = interrupted ? "Command stopped:" : `Exited ${result.exitCode}`;
    note = preview(typeof result.stderr === "string" ? result.stderr.trim().split(/\r?\n/, 1)[0] : "", 90);
  } else if (entry.outcome === "error") {
    entry.label = `Failed: ${preview(event.name, 60) || "tool"}`;
    note = preview(result.error ?? (event.isError && !event.content?.trimStart().startsWith("{") ? event.content : undefined), 90);
  } else {
    switch (event.name) {
      case "list_directory": note = count(result.entries, "entry", "entries"); break;
      case "find_files": note = count(result.files, "file"); break;
      case "search_files": note = count(result.matches, "match", "matches"); break;
      case "web_search": note = count(result.results, "source"); break;
      case "write_file": if (typeof result.bytes === "number") note = `${result.bytes} bytes`; break;
    }
  }
  if (result.truncated === true) note = [note, "truncated"].filter(Boolean).join(" · ");
  if (note) entry.detail = [entry.detail, note].filter(Boolean).join(" · ");
}

export function createActivity(status: Writable) {
  const tty = status as Writable & { isTTY?: boolean; columns?: number };
  const live = tty.isTTY && process.env.TERM !== "dumb";
  const color = live && !process.env.NO_COLOR;
  const entries = new Map<string, Entry>();
  let progress: string | undefined;
  let suspended = false;

  function clearProgress() {
    if (!progress) return;
    cursorTo(status, 0);
    clearLine(status, 0);
    progress = undefined;
  }

  function working(message = "Working…") {
    if (!live || suspended || progress === message) return;
    clearProgress();
    progress = message;
    status.write(`• ${message}`.slice(0, Math.max(0, (tty.columns ?? 80) - 1)));
  }

  function record(event: ToolEvent) {
    if (event.type === "tool_start") {
      entries.set(event.id, describe(event.name, fields(event.input)));
      working("Running tools…");
    } else {
      const entry = entries.get(event.id) ?? describe(event.name, {});
      complete(entry, event);
      entries.set(event.id, entry);
      if (![...entries.values()].some((item) => item.outcome === "pending")) working();
    }
  }

  function flush() {
    clearProgress();
    if (!entries.size) return;
    const items = [...entries.values()];
    const groups = [...new Set(items.map(({ group }) => group))];
    const mark = items.some(({ outcome }) => outcome === "error") ? " ×" :
      items.every(({ outcome }) => outcome === "ok") ? " ✓" : "";
    const title = `• ${groups.map((group, index) => index === 0 ? group : group.toLowerCase()).join(", ")}${mark}`;
    const rows = items.map(({ label, detail, outcome }, i) => {
      const branch = i === items.length - 1 ? "└" : "├";
      return `${branch} ${label}${detail ? ` ${detail}` : ""}${outcome === "pending" ? " · no result" : ""}`;
    });
    status.write(`\n${color ? `\x1b[1m${title}\x1b[0m` : title}\n${color ? `\x1b[2m${rows.join("\n")}\x1b[0m` : rows.join("\n")}\n\n`);
    entries.clear();
  }

  return {
    begin() { suspended = false; working(); },
    suspend() { suspended = true; clearProgress(); },
    record,
    flush,
  };
}
