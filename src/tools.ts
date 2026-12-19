import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { FxAgentTool, FxToolContext } from "libfx";
import { createTaskTools } from "./tasks.js";

const ROOT = path.resolve(process.cwd());
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".fx", "data"]);
const MAX_READ_LINES = 400;
const MAX_SEARCH_MATCHES = 50;
const MAX_LIST_ENTRIES = 200;
const MAX_WALK_FILES = 5_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_COMMAND_OUTPUT = 20_000;
const COMMAND_TIMEOUT_MS = 30_000;

type ToolResult = Record<string, unknown>;

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") throw new Error("Expected a string");
  return value;
}

function optionalInteger(value: unknown, label: string, min: number): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`${label} must be an integer >= ${min}`);
  }
  return value;
}

function assertInsideWorkspace(resolved: string): void {
  const relative = path.relative(ROOT, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Path is outside the workspace");
  }
}

function resolveWorkspacePath(inputPath: string): string {
  const resolved = path.resolve(ROOT, inputPath);
  assertInsideWorkspace(resolved);
  return resolved;
}

function toWorkspacePath(absolute: string): string {
  const relative = path.relative(ROOT, absolute);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}

async function assertRealpathInsideWorkspace(absolute: string): Promise<void> {
  let current = absolute;
  for (;;) {
    try {
      const real = await realpath(current);
      assertInsideWorkspace(real);
      return;
    } catch (error) {
      if (!isEnoent(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw new Error("Path is outside the workspace");
      current = parent;
    }
  }
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/");
  let source = "^";
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    const next = normalized[i + 1];
    if (char === "*" && next === "*") {
      if (normalized[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${source}$`);
}

function normalizeGlob(pattern: string): string {
  const normalized = pattern.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.includes("/")) return normalized;
  return `**/${normalized}`;
}

async function walkFiles(
  start: string,
  visit: (absolute: string, relative: string) => Promise<boolean> | boolean,
): Promise<void> {
  const pending = [start];
  let seen = 0;

  while (pending.length > 0) {
    const dir = pending.pop();
    if (!dir) break;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      seen += 1;
      if (seen > MAX_WALK_FILES) return;
      const stop = await visit(absolute, toWorkspacePath(absolute));
      if (stop) return;
    }
  }
}

const readTool: FxAgentTool = {
  name: "read",
  description: "Read the contents of a UTF-8 text file in the workspace. Use offset (1-based line) and limit to read a slice of a long file.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace root." },
      offset: { type: "integer", minimum: 1, description: "1-based line to start at. Defaults to 1." },
      limit: {
        type: "integer",
        minimum: 1,
        description: `Maximum lines to return. Defaults to ${MAX_READ_LINES}.`,
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  idempotent: true,
  async execute(input: { path?: unknown; offset?: unknown; limit?: unknown }): Promise<ToolResult> {
    const filePath = resolveWorkspacePath(requireString(input.path, "path"));
    await assertRealpathInsideWorkspace(filePath);
    const offset = optionalInteger(input.offset, "offset", 1) ?? 1;
    const limit = Math.min(optionalInteger(input.limit, "limit", 1) ?? MAX_READ_LINES, MAX_READ_LINES);
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("Path is not a file");
    if (info.size > MAX_FILE_BYTES) {
      throw new Error(`File is larger than ${MAX_FILE_BYTES} bytes. Read a smaller slice with offset and limit.`);
    }
    const text = await readFile(filePath, "utf8");
    const lines = text.split("\n");
    const start = offset - 1;
    if (start >= lines.length) {
      return { path: toWorkspacePath(filePath), totalLines: lines.length, content: "", truncated: false };
    }
    const slice = lines.slice(start, start + limit);
    return {
      path: toWorkspacePath(filePath),
      startLine: offset,
      endLine: offset + slice.length - 1,
      totalLines: lines.length,
      truncated: start + limit < lines.length,
      content: slice.join("\n"),
    };
  },
};

const writeTool: FxAgentTool = {
  name: "write",
  description: "Create a file or overwrite an existing one with the full UTF-8 contents. Parent directories are created when missing. Prefer edit for a change inside an existing file.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace root." },
      contents: { type: "string", description: "Full file contents to write." },
    },
    required: ["path", "contents"],
    additionalProperties: false,
  },
  idempotent: true,
  writes: true,
  async execute(input: { path?: unknown; contents?: unknown }): Promise<ToolResult> {
    if (typeof input.contents !== "string") throw new Error("contents is required");
    const filePath = resolveWorkspacePath(requireString(input.path, "path"));
    await assertRealpathInsideWorkspace(filePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, input.contents, "utf8");
    return { path: toWorkspacePath(filePath), bytes: Buffer.byteLength(input.contents) };
  },
};

const editTool: FxAgentTool = {
  name: "edit",
  description:
    "Modify one section of an existing file. Replaces a single exact occurrence of old_string with new_string, including whitespace.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace root." },
      old_string: { type: "string", description: "Exact text to replace. Must occur once." },
      new_string: { type: "string", description: "Replacement text." },
    },
    required: ["path", "old_string", "new_string"],
    additionalProperties: false,
  },
  idempotent: false,
  writes: true,
  async execute(input: { path?: unknown; old_string?: unknown; new_string?: unknown }): Promise<ToolResult> {
    const oldString = requireString(input.old_string, "old_string");
    if (typeof input.new_string !== "string") throw new Error("new_string is required");
    const filePath = resolveWorkspacePath(requireString(input.path, "path"));
    await assertRealpathInsideWorkspace(filePath);
    const original = await readFile(filePath, "utf8");
    const occurrences = countOccurrences(original, oldString);
    if (occurrences === 0) return { error: "old_string was not found" };
    if (occurrences > 1) return { error: `old_string matched ${occurrences} times. Include more surrounding text.` };
    const next = original.replace(oldString, input.new_string);
    await writeFile(filePath, next, "utf8");
    return { path: toWorkspacePath(filePath), replaced: 1 };
  },
};

const grepTool: FxAgentTool = {
  name: "grep",
  description:
    "Search workspace text for a regular expression, or for literal text when literal is true. Skips node_modules, .git, dist, coverage, and data.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to find. A literal string when literal is true." },
      path: { type: "string", description: "File or directory to search. Defaults to the workspace root." },
      glob: { type: "string", description: "Optional glob, such as src/**/*.ts." },
      literal: { type: "boolean", description: "Treat pattern as plain text. Defaults to false." },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  idempotent: true,
  async execute(input: {
    pattern?: unknown;
    path?: unknown;
    glob?: unknown;
    literal?: unknown;
  }): Promise<ToolResult> {
    const pattern = requireString(input.pattern, "pattern");
    const rootInput = optionalString(input.path) ?? ".";
    const glob = optionalString(input.glob);
    if (input.literal != null && typeof input.literal !== "boolean") throw new Error("literal must be a boolean");
    const literal = input.literal === true;
    const matcher = literal ? null : new RegExp(pattern);
    const globMatcher = glob ? globToRegExp(normalizeGlob(glob)) : null;
    const searchRoot = resolveWorkspacePath(rootInput);
    await assertRealpathInsideWorkspace(searchRoot);
    const info = await stat(searchRoot);
    const matches: { path: string; line: number; text: string }[] = [];
    let truncated = false;

    const scan = async (absolute: string, relative: string) => {
      if (globMatcher && !globMatcher.test(relative)) return false;
      const fileInfo = await stat(absolute);
      if (fileInfo.size > MAX_FILE_BYTES) return false;
      const text = await readFile(absolute, "utf8");
      if (text.includes("\u0000")) return false;
      const lines = text.split("\n");
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? "";
        const hit = matcher ? matcher.test(line) : line.includes(pattern);
        if (!hit) continue;
        if (matches.length >= MAX_SEARCH_MATCHES) {
          truncated = true;
          return true;
        }
        matches.push({ path: relative, line: index + 1, text: line.slice(0, 400) });
      }
      return false;
    };

    if (info.isFile()) {
      await scan(searchRoot, toWorkspacePath(searchRoot));
    } else if (info.isDirectory()) {
      await walkFiles(searchRoot, scan);
    } else {
      throw new Error("Path is not a file or directory");
    }

    return { matches, truncated };
  },
};

const globTool: FxAgentTool = {
  name: "glob",
  description:
    "Find files by a path or filename glob, such as src/**/*.ts or *.md. A pattern with no slash matches a file name anywhere. Skips node_modules, .git, dist, coverage, and data.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob matched against paths relative to the workspace root." },
      path: { type: "string", description: "Directory to search. Defaults to the workspace root." },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  idempotent: true,
  async execute(input: { pattern?: unknown; path?: unknown }): Promise<ToolResult> {
    const pattern = requireString(input.pattern, "pattern");
    const rootInput = optionalString(input.path) ?? ".";
    const searchRoot = resolveWorkspacePath(rootInput);
    await assertRealpathInsideWorkspace(searchRoot);
    const info = await stat(searchRoot);
    if (!info.isDirectory()) throw new Error("Path is not a directory");
    const matcher = globToRegExp(normalizeGlob(pattern));
    const files: string[] = [];
    let truncated = false;
    await walkFiles(searchRoot, (_absolute, relative) => {
      if (!matcher.test(relative)) return false;
      if (files.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return true;
      }
      files.push(relative);
      return false;
    });
    files.sort((a, b) => a.localeCompare(b));
    return { files, truncated };
  },
};

const bashTool: FxAgentTool = {
  name: "bash",
  description:
    "Run a shell command in the workspace root. Use it for scripts, builds, tests, and git operations. Output is truncated.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run in the workspace root." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  idempotent: false,
  writes: true,
  async execute(input: { command?: unknown }, context: FxToolContext): Promise<ToolResult> {
    const command = requireString(input.command, "command");
    return runShell(command, context.signal);
  },
};

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) break;
    count += 1;
    from = index + needle.length;
  }
  return count;
}

function runShell(command: string, signal: AbortSignal): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("The command was cancelled"));
      return;
    }

    const child = spawn(command, {
      cwd: ROOT,
      shell: true,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let truncated = false;

    const append = (chunk: Buffer, target: "stdout" | "stderr") => {
      const next = chunk.toString("utf8");
      if (target === "stdout") stdout += next;
      else stderr += next;
      if (stdout.length + stderr.length > MAX_COMMAND_OUTPUT * 2) {
        truncated = true;
        child.kill("SIGTERM");
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk, "stderr"));

    const timeout = setTimeout(() => {
      truncated = true;
      child.kill("SIGTERM");
    }, COMMAND_TIMEOUT_MS);

    const onAbort = () => child.kill("SIGTERM");
    signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });

    child.on("close", (exitCode) => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        stdout: stdout.slice(0, MAX_COMMAND_OUTPUT),
        stderr: stderr.slice(0, MAX_COMMAND_OUTPUT),
        truncated,
        cancelled: signal.aborted,
      });
    });
  });
}

const workspaceTools: readonly FxAgentTool[] = [readTool, writeTool, editTool, grepTool, globTool, bashTool];

export function createTools(options?: { tasksFile?: string }): readonly FxAgentTool[] {
  const tasksFile = options?.tasksFile ?? path.join(ROOT, "data", "agent-tasks.json");
  return [...workspaceTools, ...createTaskTools(tasksFile)];
}

export const tools = createTools();
