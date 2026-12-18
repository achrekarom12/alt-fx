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
| `/resume` | Open a picker for up to 20 recent conversations. Use ↑/↓ to select, Enter to resume, or Esc to cancel. With piped input, continue the most recent conversation instead. |
| `/resume list` | Show up to 20 recent conversation IDs and timestamps. |
| `/resume <id>` | Continue a specific saved conversation. |
| `/exit` | Close the CLI without deleting the conversation. |

Every other non-empty line that doesn't start with `/` sends a message to the current conversation. In an interactive terminal, a progress line shows when the agent is working, and consecutive tool calls are grouped into activity summaries with paths, queries, counts, and command failures. Replies still stream as they arrive. Piped output stays plain, with tool notices on stderr.

Press Ctrl+C to cancel an active turn. A new conversation is saved when libfx accepts its first prompt.

From the working directory, `data/app.db` stores session IDs and timestamps. `data/fx-sessions/` holds the actual transcripts and tool history, managed by libfx. Keep both together if you move or back up the CLI's data. This is a single-user CLI with no application-level access control; don't share the data directory.
