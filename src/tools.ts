import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { FxAgentTool, FxToolContext } from "libfx";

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

const readFileTool: FxAgentTool = {
  name: "read_file",
  description:
    "Read a UTF-8 text file in the workspace. Use offset (1-based line) and limit to read a slice of a long file.",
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

const searchFilesTool: FxAgentTool = {
  name: "search_files",
  description:
    "Search workspace text files for a string or regular expression. Skips node_modules, .git, dist, and coverage.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Text or regular expression to find." },
      path: { type: "string", description: "File or directory to search. Defaults to the workspace root." },
      glob: { type: "string", description: "Optional glob, such as src/**/*.ts." },
      regex: { type: "boolean", description: "Treat query as a regular expression. Defaults to false." },
    },
    required: ["query"],
    additionalProperties: false,
  },
  idempotent: true,
  async execute(input: {
    query?: unknown;
    path?: unknown;
    glob?: unknown;
    regex?: unknown;
  }): Promise<ToolResult> {
    const query = requireString(input.query, "query");
    const rootInput = optionalString(input.path) ?? ".";
    const glob = optionalString(input.glob);
    if (input.regex != null && typeof input.regex !== "boolean") throw new Error("regex must be a boolean");
    const useRegex = input.regex === true;
    const matcher = useRegex ? new RegExp(query) : null;
    const globMatcher = glob ? globToRegExp(glob) : null;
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
        const hit = matcher ? matcher.test(line) : line.includes(query);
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

const writeFileTool: FxAgentTool = {
  name: "write_file",
  description:
    "Create or replace a UTF-8 text file in the workspace. Parent directories are created when missing. Prefer edit_file for small changes.",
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

const editFileTool: FxAgentTool = {
  name: "edit_file",
  description:
    "Replace one exact occurrence of old_string in a workspace file with new_string. old_string must match the file exactly once, including whitespace.",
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

const listDirectoryTool: FxAgentTool = {
  name: "list_directory",
  description: "List files and directories in the workspace. Skips node_modules, .git, dist, and coverage.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory path relative to the workspace root. Defaults to ." },
      recursive: { type: "boolean", description: "List nested files. Defaults to false." },
    },
    required: [],
    additionalProperties: false,
  },
  idempotent: true,
  async execute(input: { path?: unknown; recursive?: unknown }): Promise<ToolResult> {
    const dirInput = optionalString(input.path) ?? ".";
    if (input.recursive != null && typeof input.recursive !== "boolean") {
      throw new Error("recursive must be a boolean");
    }
    const dirPath = resolveWorkspacePath(dirInput);
    await assertRealpathInsideWorkspace(dirPath);
    const info = await stat(dirPath);
    if (!info.isDirectory()) throw new Error("Path is not a directory");
    const entries: { path: string; type: "file" | "dir" }[] = [];
    let truncated = false;

    if (input.recursive === true) {
      await walkFiles(dirPath, (absolute) => {
        if (entries.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          return true;
        }
        entries.push({ path: toWorkspacePath(absolute), type: "file" });
        return false;
      });
    } else {
      const children = await readdir(dirPath, { withFileTypes: true });
      for (const child of children) {
        if (SKIP_DIRS.has(child.name)) continue;
        if (entries.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          break;
        }
        const type = child.isDirectory() ? "dir" : child.isFile() ? "file" : null;
        if (!type) continue;
        entries.push({ path: toWorkspacePath(path.join(dirPath, child.name)), type });
      }
    }

    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { path: toWorkspacePath(dirPath), entries, truncated };
  },
};

const findFilesTool: FxAgentTool = {
  name: "find_files",
  description: "Find workspace files by glob, such as src/**/*.ts. Skips node_modules, .git, dist, and coverage.",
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
    const matcher = globToRegExp(pattern);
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

const runCommandTool: FxAgentTool = {
  name: "run_command",
  description:
    "Run a shell command in the workspace root. Use it for tests, typechecks, and other project commands. Output is truncated.",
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

export const tools: readonly FxAgentTool[] = [
  readFileTool,
  searchFilesTool,
  writeFileTool,
  editFileTool,
  listDirectoryTool,
  findFilesTool,
  runCommandTool,
];
