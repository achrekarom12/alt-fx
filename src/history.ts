import { stripVTControlCharacters } from "node:util";
import type { FxSession, FxStreamLine } from "libfx";

type Message = { role: "You" | "Assistant"; text: string };

// libfx replays saved events first, then follows the live session indefinitely.
// Stop after a quiet period rather than resuming a turn or sending a new prompt.
const historyIdleMs = 1_500;

async function* savedEvents(session: FxSession, signal: AbortSignal) {
  if (signal.aborted) return;
  const reader = session.stream().getReader();
  const decoder = new TextDecoder();
  const cancel = () => reader.cancel().catch(() => {});
  const stop = () => { void cancel(); };
  const timeout = setTimeout(stop, historyIdleMs);
  signal.addEventListener("abort", stop, { once: true });
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      timeout.refresh();
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as FxStreamLine | null;
          if (event && typeof event.type === "string") yield event;
        } catch {
          // Ignore malformed lines and continue reading the rest of the history.
        }
      }
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", stop);
    await cancel();
    reader.releaseLock();
  }
}

export async function* savedMessages(session: FxSession, signal: AbortSignal): AsyncGenerator<Message> {
  let reply = "";
  for await (const event of savedEvents(session, signal)) {
    if (event.type === "text_delta" && typeof event.delta === "string") {
      reply += event.delta;
    } else if (event.type === "turn_start" || event.type === "user_message" || event.type === "turn_end") {
      if (reply) yield { role: "Assistant", text: reply };
      reply = "";
      const input = event.type === "turn_start" ? event.input : event.type === "user_message" ? event.text : undefined;
      if (typeof input === "string" && input.trim()) yield { role: "You", text: input };
    }
  }
  if (reply) yield { role: "Assistant", text: reply };
}

export function readableMessage(text: string) {
  return stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
    (char) => char === "\n" || char === "\t" ? char : "");
}

export async function conversationTitle(session: FxSession, signal: AbortSignal) {
  try {
    for await (const message of savedMessages(session, signal)) {
      if (message.role !== "You") continue;
      const label = readableMessage(message.text).replace(/\s+/g, " ").trim();
      const chars = Array.from(label);
      if (chars.length) return chars.length <= 64 ? label : `${chars.slice(0, 63).join("")}…`;
    }
  } catch {
    // One unavailable conversation shouldn't prevent opening the picker.
  }
  return "Untitled conversation";
}
