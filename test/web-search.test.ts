import assert from "node:assert/strict";
import { test } from "node:test";
import { createWebSearchTool } from "../src/web-search.js";

const controller = new AbortController();
const context = { signal: controller.signal, sessionId: "session", executionId: "execution" };

test("web search authenticates with Exa and returns bounded source excerpts", async () => {
  const tool = createWebSearchTool("mock-key", async (url, init) => {
    assert.equal(url, "https://api.exa.ai/search");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("x-api-key"), "mock-key");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.query, "SQLite docs");
    assert.equal(body.numResults, 5);
    assert.equal(body.contents.text.maxCharacters, 800);
    return Response.json({ results: Array.from({ length: 6 }, () => ({
      url: "https://example.com/sqlite",
      title: "SQLite docs",
      text: "x".repeat(900),
    })) });
  });
  const result = await tool.execute({ query: " SQLite docs " }, context);
  assert.deepEqual(result.results, Array.from({ length: 5 }, () => ({
    url: "https://example.com/sqlite",
    title: "SQLite docs",
    publishedDate: undefined,
    excerpt: "x".repeat(800),
  })));
});

test("web search rejects empty queries and does not surface Exa's error body", async () => {
  let calls = 0;
  const tool = createWebSearchTool("mock-key", async () => {
    calls++;
    return new Response("private error detail", { status: 401 });
  });
  await assert.rejects(async () => tool.execute({ query: " " }, context), /query must contain/);
  assert.equal(calls, 0);
  await assert.rejects(async () => tool.execute({ query: "SQLite docs" }, context), {
    message: "Exa search failed (HTTP 401)",
  });
});

test("web search forwards turn cancellation to the request", async () => {
  const abort = new AbortController();
  const tool = createWebSearchTool("mock-key", async (_url, init) => {
    abort.abort();
    init?.signal?.throwIfAborted();
    throw new Error("The request was not cancelled");
  });
  await assert.rejects(async () => tool.execute({ query: "SQLite" }, { ...context, signal: abort.signal }), {
    name: "AbortError",
  });
});
