import { clearLine, createInterface, cursorTo, emitKeypressEvents, type Key } from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { FxAgent, FxSession, FxTurn } from "libfx";
import { createActivity } from "./activity.js";
import type { Conversation, ConversationStore } from "./conversations.js";
import { conversationTitle, readableMessage, savedMessages } from "./history.js";

const margin = "  ";
type TitledConversation = Conversation & { title: string };

type ChatIO = {
  input: Readable;
  output: Writable;
  status: Writable;
  terminal: boolean;
};

export async function runChat(agent: Pick<FxAgent, "session">, store: ConversationStore, io: ChatIO) {
  const { input, output, status, terminal } = io;
  // Route terminal keys before readline so picker arrows never touch prompt history.
  const terminalInput = terminal ? new PassThrough() : undefined;
  const lines = createInterface({ input: terminalInput ?? input, output, terminal, prompt: `› `, crlfDelay: Infinity });
  let picker: ReturnType<typeof pickConversation> | undefined;
  let active: { controller: AbortController; activity: ReturnType<typeof createActivity> } | undefined;
  let loadingHistory: AbortController | undefined;
  let session = agent.session();

  async function loadHistory<T>(read: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    loadingHistory = controller;
    try {
      const value = await read(controller.signal);
      return controller.signal.aborted ? undefined : value;
    } finally {
      loadingHistory = undefined;
    }
  }

  const interrupt = () => {
    if (loadingHistory) loadingHistory.abort();
    else if (!active) lines.close();
    else {
      active.activity.cancel();
      active.controller.abort();
    }
  };

  if (terminalInput) {
    const tty = input as Readable & { isRaw?: boolean; setRawMode?(enabled: boolean): void };
    const wasRaw = tty.isRaw ?? false;
    const onKey = (text: string | undefined, key: Key) => {
      if (picker) picker.key(key);
      else if (active || loadingHistory) {
        // Keep input echo from overwriting activity, replies, or replayed history.
        if ((key.ctrl && key.name === "c") || (loadingHistory && key.name === "escape")) interrupt();
      } else terminalInput.emit("keypress", text, key);
    };
    const onEnd = () => terminalInput.end();
    emitKeypressEvents(input, lines);
    input.on("keypress", onKey);
    input.once("end", onEnd);
    tty.setRawMode?.(true);
    input.resume();
    lines.once("close", () => {
      input.off("keypress", onKey);
      input.off("end", onEnd);
      input.pause();
      tty.setRawMode?.(wasRaw);
      loadingHistory?.abort();
      picker?.cancel();
    });
  }

  lines.on("SIGINT", interrupt);

  const help = "Commands: /new, /resume, /exit\n";
  if (terminal) status.write("alt-fx · Local Agent Harness\n");
  status.write(help);
  if (terminal) lines.prompt();

  try {
    for await (const line of lines) {
      const text = line.trim();
      if (text === "/exit") break;
      if (text === "/new") {
        session = agent.session();
        status.write("Started a new conversation.\n");
      } else if (/^\/resume(?:\s|$)/.test(text)) {
        const selection = text.slice("/resume".length).trim();
        let row: Conversation | undefined;
        if (selection === "list" || (terminal && !selection)) {
          const recent = store.list();
          if (!recent.length) status.write("No saved conversations.\n");
          else {
            const titled = await loadHistory((signal) => Promise.all(recent.map(async (item) => ({
              ...item, title: await conversationTitle(agent.session(item.id), signal),
            }))));
            if (titled && selection === "list") writeConversationList(titled, status);
            else if (titled) {
              picker = pickConversation(titled, output);
              row = await picker.selection;
              picker = undefined;
            }
            if (!titled || (selection !== "list" && !row)) status.write("Resume cancelled.\n");
          }
        } else {
          if (!selection) row = store.list(1)[0];
          else if (/^\d+$/.test(selection)) row = store.list()[Number(selection) - 1];
          else row = store.get(selection); // Keep existing /resume <id> shortcuts working.
          if (!row) status.write(selection ? "Conversation not found. Try /resume list.\n" : "No saved conversations.\n");
        }
        if (row) {
          session = agent.session(row.id);
          status.write("Resumed conversation.\n");
          await loadHistory((signal) => replayConversation(session, terminal ? output : status, signal));
        }
      } else if (text.startsWith("/")) {
        status.write(help);
      } else if (text) {
        const controller = new AbortController();
        const activity = createActivity(status, terminal);
        active = { controller, activity };
        try {
          const result = await prompt(session, line, controller, store, io, activity);
          if (result.stopReason === "error") activity.finish("Failed", result.error?.message ?? "Unknown error");
          else if (result.stopReason === "cancelled") activity.finish("Cancelled");
          else activity.finish("Done");
        } catch (error) {
          if (controller.signal.aborted && error instanceof Error && error.name === "AbortError") activity.finish("Cancelled");
          else activity.finish("Failed", error);
        } finally {
          active = undefined;
        }
        if (terminal) output.write("\n");
      }
      if (terminal) lines.prompt();
    }
  } finally {
    lines.close();
  }
}

function writeConversationList(recent: TitledConversation[], output: Writable) {
  recent.forEach((row, index) => output.write(`  ${index + 1}. ${row.title}  ${row.updatedAt}\n`));
}

async function replayConversation(session: FxSession, output: Writable, signal: AbortSignal) {
  let shown = false;
  try {
    for await (const message of savedMessages(session, signal)) {
      if (signal.aborted) break;
      const text = readableMessage(message.text).replace(/\n+$/, "");
      if (!text) continue;
      if (!shown) output.write("\n");
      shown = true;
      output.write(`${margin}${message.role}:\n${text.replace(/^(?=.)/gm, margin.repeat(2))}\n\n`);
    }
    if (!shown && !signal.aborted) output.write("No previous messages available.\n");
  } catch {
    if (!signal.aborted) output.write("Could not finish loading previous messages.\n");
  }
}

function pickConversation(recent: TitledConversation[], output: Writable) {
  let selected = 0;
  let resolve!: (row?: TitledConversation) => void;
  const selection = new Promise<TitledConversation | undefined>((done) => { resolve = done; });
  let finished = false;
  const showSelection = () => output.write(`Selected: ${selected + 1}/${recent.length}`);
  const clearSelection = () => {
    cursorTo(output, 0);
    clearLine(output, 0);
  };
  const finish = (row?: TitledConversation) => {
    if (finished) return;
    finished = true;
    clearSelection();
    resolve(row);
  };

  output.write("Resume a conversation (↑/↓ to select, Enter to resume, Esc to cancel):\n");
  writeConversationList(recent, output);
  showSelection();

  return {
    selection,
    cancel: () => finish(),
    key(key: Key) {
      if (finished) return;
      if (key.name === "escape" || (key.ctrl && key.name === "c")) finish();
      else if (key.name === "return" || key.name === "enter") finish(recent[selected]);
      else if (key.name === "up" || key.name === "down") {
        selected = Math.max(0, Math.min(recent.length - 1, selected + (key.name === "up" ? -1 : 1)));
        clearSelection();
        showSelection();
      }
    },
  };
}

async function prompt(session: FxSession, text: string, controller: AbortController, store: ConversationStore, io: ChatIO, activity: ReturnType<typeof createActivity>) {
  const turn = session.prompt(text, { signal: controller.signal });
  const accepted = turn.accepted.then(({ sessionId }) => {
    store.record(sessionId);
  });
  const stream = renderTurn(turn, io, activity);
  try {
    const [, , result] = await Promise.all([accepted, stream, turn.result]);
    return result;
  } catch (error) {
    controller.abort();
    await Promise.allSettled([stream, turn.result]);
    throw error;
  }
}

async function renderTurn(turn: FxTurn, { output, terminal }: ChatIO, activity: ReturnType<typeof createActivity>) {
  let atLineStart = true;
  const endText = () => {
    if (!atLineStart) output.write("\n");
    atLineStart = true;
  };
  try {
    for await (const event of turn) {
      if (event.type === "tool_start" || event.type === "tool_end") {
        if (terminal) endText();
        activity.record(event);
      } else if (event.type === "text_delta" && event.delta) {
        activity.text();
        // Indent logical lines, not chunks: a delta can start partway through a line.
        const text = terminal ? event.delta.replace(/(^|\n)(?=[^\r\n])/g, (boundary) =>
          boundary || atLineStart ? `${boundary}${margin}` : boundary) : event.delta;
        output.write(text);
        atLineStart = event.delta.endsWith("\n");
      }
    }
  } finally {
    endText();
  }
}
