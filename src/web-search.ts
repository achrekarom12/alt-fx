import type { FxAgentHostTool } from "libfx";

const MAX_RESULTS = 5;
const MAX_QUERY_LENGTH = 1_000;
const MAX_EXCERPT_LENGTH = 800;

type ExaResult = { url?: unknown; title?: unknown; publishedDate?: unknown; text?: unknown };

export function createWebSearchTool(apiKey: string, request = fetch) {
  return {
    name: "web_search",
    description: "Search the public web with Exa for current information. Returns source URLs and excerpts.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", minLength: 1, maxLength: MAX_QUERY_LENGTH } },
      required: ["query"],
      additionalProperties: false,
    },
    idempotent: true,
    async execute({ query }, { signal }) {
      if (typeof query !== "string" || !query.trim() || query.trim().length > MAX_QUERY_LENGTH) {
        throw new Error(`query must contain 1–${MAX_QUERY_LENGTH} characters`);
      }

      const response = await request("https://api.exa.ai/search", {
        method: "POST",
        headers: { "x-api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify({
          query: query.trim(),
          type: "auto",
          numResults: MAX_RESULTS,
          contents: { text: { maxCharacters: MAX_EXCERPT_LENGTH } },
        }),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Exa search failed (HTTP ${response.status})`);
      }

      const data = (await response.json()) as { results?: ExaResult[] } | null;
      if (!Array.isArray(data?.results)) throw new Error("Invalid Exa search response");
      return {
        results: data.results.slice(0, MAX_RESULTS).flatMap((result) => {
          if (typeof result?.url !== "string" || result.url.length > 1_000 || !/^https?:\/\//i.test(result.url)) {
            return [];
          }
          return [{
            url: result.url,
            title: typeof result.title === "string" ? result.title.slice(0, 200) : undefined,
            publishedDate: typeof result.publishedDate === "string" ? result.publishedDate.slice(0, 40) : undefined,
            excerpt: typeof result.text === "string" ? result.text.slice(0, MAX_EXCERPT_LENGTH) : undefined,
          }];
        }),
      };
    },
  } satisfies FxAgentHostTool<{ query?: unknown }>;
}
