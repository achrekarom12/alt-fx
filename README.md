# alt-fx

A local, interactive Coding CLI using libfx. Requires Node.js 24+ and pnpm.

```sh
pnpm install
cp -n .env.example .env
pnpm start
```

Set `AI_GATEWAY_API_KEY` in `.env` before starting. Set `EXA_API_KEY` to enable `web_search`, which sends public search queries to Exa and returns URLs and excerpts. Chat still runs without Exa configured.

| Command | Action |
| --- | --- |
| `/new` | Start a fresh conversation without deleting the previous one. |
| `/resume` | Pick from up to 20 recent chats by their first message. Use ↑/↓ to select, Enter to resume, or Esc to cancel. With piped input, continue the most recent chat. |
| `/resume list` | Show numbered first-message previews and timestamps for recent chats. |
| `/resume <number>` | Continue a chat by its number in the recent list. |
| `/exit` | Close the CLI without deleting the conversation. |

Every other non-empty line that doesn't start with `/` sends a message to the current conversation. In an interactive terminal, a live timer shows elapsed time while the agent is thinking or running tools. Each tool appears as soon as it starts, then gets a result line with its duration and any relevant counts or errors. Replies stream as they arrive, and a final line shows the total turn time and tool count. When piped, replies stay on stdout and activity goes to stderr without cursor controls.

When the agent creates, updates, or lists tasks, the activity log shows their names, IDs, and statuses: Pending, In progress, Completed, or Cancelled.

Resuming a chat replays its saved user and assistant messages, without rerunning tools. With piped input, replay goes to stderr so stdout still contains only new replies.

Press Ctrl+C to cancel an active turn. The next prompt opens when the turn finishes. A new conversation is saved when libfx accepts its first prompt.

From the working directory, `data/app.db` stores session IDs and timestamps. `data/fx-sessions/` holds the actual transcripts and tool history, managed by libfx. Keep both together if you move or back up the CLI's data. This is a single-user CLI with no application-level access control; don't share the data directory.
