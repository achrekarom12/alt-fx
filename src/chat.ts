import { clearLine, createInterface, cursorTo, emitKeypressEvents, type Key } from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { FxAgent, FxSession, FxTurn } from "libfx";
import { createActivity } from "./activity.js";
import type { Conversation, ConversationStore } from "./conversations.js";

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
  const lines = createInterface({ input: terminalInput ?? input, output, terminal, prompt: "> ", crlfDelay: Infinity });
  const activity = terminal ? createActivity(status) : undefined;
  let picker: ReturnType<typeof pickConversation> | undefined;
  let active: AbortController | undefined;
  let session = agent.session();

  if (terminalInput) {
    const tty = input as Readable & { isRaw?: boolean; setRawMode?(enabled: boolean): void };
    const wasRaw = tty.isRaw ?? false;
    const onKey = (text: string | undefined, key: Key) => {
      if (picker) picker.key(key);
      else {
        if (active) activity?.suspend();
        terminalInput.emit("keypress", text, key);
      }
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
      picker?.cancel();
    });
  }

  lines.on("SIGINT", () => {
    if (active) active.abort();
    else lines.close();
  });

  const help = "Commands: /new, /resume [id|list], /exit\n";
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
        const id = text.slice("/resume".length).trim();
        if (id === "list") {
          const recent = store.list();
          if (!recent.length) status.write("No saved conversations.\n");
          for (const row of recent) status.write(`${row.id}  ${row.updatedAt}\n`);
        } else {
          let row: Conversation | undefined;
          if (terminal && !id) {
            const recent = store.list();
            if (!recent.length) {
              status.write("No saved conversations.\n");
            } else {
              picker = pickConversation(recent, output);
              row = await picker.selection;
              picker = undefined;
              if (!row) status.write("Resume cancelled.\n");
            }
          } else {
            row = id ? store.get(id) : store.list(1)[0];
            if (!row) status.write(id ? "Conversation not found. Try /resume list.\n" : "No saved conversations.\n");
          }
          if (row) {
            session = agent.session(row.id);
            status.write(`Resumed ${row.id}.\n`);
          }
        }
      } else if (text.startsWith("/")) {
        status.write(help);
      } else if (text) {
        active = new AbortController();
        try {
          await prompt(session, line, active, store, io, activity);
        } catch (error) {
          status.write(`Turn failed: ${error instanceof Error ? error.message : String(error)}\n`);
        } finally {
          active = undefined;
        }
      }
      if (terminal) lines.prompt();
    }
  } finally {
    lines.close();
  }
}

function pickConversation(recent: Conversation[], output: Writable) {
  let selected = 0;
  let resolve!: (row?: Conversation) => void;
  const selection = new Promise<Conversation | undefined>((done) => { resolve = done; });
  let finished = false;
  const showSelection = () => output.write(`Selected: ${selected + 1}/${recent.length}`);
  const clearSelection = () => {
    cursorTo(output, 0);
    clearLine(output, 0);
  };
  const finish = (row?: Conversation) => {
    if (finished) return;
    finished = true;
    clearSelection();
    resolve(row);
  };

  output.write("Resume a conversation (↑/↓ to select, Enter to resume, Esc to cancel):\n");
  recent.forEach((row, index) => output.write(`  ${index + 1}. ${row.id}  ${row.updatedAt}\n`));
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

async function prompt(session: FxSession, text: string, controller: AbortController, store: ConversationStore, io: ChatIO, activity?: ReturnType<typeof createActivity>) {
  const turn = session.prompt(text, { signal: controller.signal });
  const accepted = turn.accepted.then(({ sessionId }) => {
    store.record(sessionId);
  });
  const stream = renderTurn(turn, io, activity);
  try {
    const [, , result] = await Promise.all([accepted, stream, turn.result]);
    if (result.stopReason === "error") io.status.write(`Turn failed: ${result.error?.message ?? "Unknown error"}\n`);
    if (result.stopReason === "cancelled") io.status.write("Turn cancelled.\n");
  } catch (error) {
    controller.abort();
    await Promise.allSettled([stream, turn.result]);
    throw error;
  }
}

async function renderTurn(turn: FxTurn, { output, status }: ChatIO, activity?: ReturnType<typeof createActivity>) {
  let last = "";
  const endText = () => {
    if (last && !last.endsWith("\n")) output.write("\n");
    last = "";
  };
  activity?.begin();
  try {
    for await (const event of turn) {
      if (event.type === "tool_start" || event.type === "tool_end") {
        if (activity) {
          endText();
          activity.record(event);
        } else if (event.type === "tool_start") {
          status.write(`${event.name} tool called\n`);
        }
      } else if (event.type === "text_delta" && event.delta) {
        activity?.flush();
        output.write(event.delta);
        last = event.delta;
      }
    }
  } finally {
    endText();
    activity?.flush();
  }
}
