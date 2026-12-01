import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { FetchFunction } from "@earendil-works/pi-ai";
import type { GatewayConfig } from "./config.ts";
import {
  DEFAULTS,
  LIMITS,
  anthropicListHeaders,
  baseUrlFor,
  buildModel,
  catalogCandidates,
  discoverModels,
  discoveryHeaders,
  fallbackModels,
  fetchModelList,
  findCatalogModel,
  globMatch,
  isIncluded,
  matchCatalog,
  mergeModelLists,
  modelsFromList,
  parseModelEntry,
  parseModelList,
  rebindModels,
  selectApi,
  separatorVariants,
  stripVendorPrefix,
} from "./discovery.ts";
import type { CatalogIndex, CatalogMatch } from "./discovery.ts";

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    id: "gateway",
    baseUrl: "https://gw.example.com",
    apiKeyEnv: "INFERENCE_GATEWAY_API_KEY",
    authHeaders: {},
    defaultApi: "openai-responses",
    headers: {},
    modelsPath: "/v1/models",
    include: [],
    exclude: [],
    models: {},
    fallbackModels: [],
    ...overrides,
  };
}

/** Real catalog ids, so these tests keep asserting something true after a pi bump. */
const ANTHROPIC_ID = getBuiltinModels("anthropic")[0].id;
const OPENAI_ID = getBuiltinModels("openai")[0].id;

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(respond: (call: Call) => Response | Promise<Response>): { calls: Call[]; fetch: FetchFunction } {
  const calls: Call[] = [];
  const fetch: FetchFunction = async (input, init) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetch };
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

describe("parseModelList shapes", () => {
  it("parses the OpenAI list shape", () => {
    const { entries, dropped } = parseModelList({
      object: "list",
      data: [
        { id: "claude-sonnet-5", object: "model", created: 0, owned_by: "anthropic" },
        { id: "gpt-6-luna", object: "model", created: 0, owned_by: "openai" },
      ],
    });
    assert.equal(dropped, 0);
    assert.deepEqual(
      entries.map((entry) => [entry.id, entry.owners]),
      [
        ["claude-sonnet-5", ["anthropic"]],
        ["gpt-6-luna", ["openai"]],
      ],
    );
  });

  it("parses a {models:[...]} body", () => {
    const { entries } = parseModelList({ models: [{ id: "a" }, { name: "b" }] });
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["a", "b"],
    );
  });

  it("parses a bare array of objects or strings (agentgateway-style)", () => {
    const { entries } = parseModelList(["m1", { id: "m2" }, { model: "m3" }]);
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["m1", "m2", "m3"],
    );
  });

  it("rejects a body without a list", () => {
    assert.throws(() => parseModelList({ object: "list" }), /no `data` or `models` array/);
    assert.throws(() => parseModelList("models"), /no `data` or `models` array/);
    assert.throws(() => parseModelList(null), /no `data` or `models` array/);
  });

  it("keeps vendor/model ids verbatim", () => {
    const { entries } = parseModelList({ data: [{ id: "anthropic/claude-sonnet-5" }, { id: "vertex_ai/gemini-x" }] });
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["anthropic/claude-sonnet-5", "vertex_ai/gemini-x"],
    );
  });
});

describe("parseModelEntry LiteLLM-style fields", () => {
  it("reads flat LiteLLM model-info fields", () => {
    const entry = parseModelEntry({
      id: "claude-x",
      owned_by: "openai",
      litellm_provider: "vertex_ai-anthropic_models",
      max_input_tokens: 200000,
      max_output_tokens: 64000,
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      cache_read_input_token_cost: 3e-7,
      cache_creation_input_token_cost: 0.00000375,
      supports_vision: true,
      supports_reasoning: true,
      supported_endpoints: ["/v1/messages", "/v1/chat/completions"],
    });
    assert.ok(entry);
    assert.deepEqual(entry.owners, ["openai", "vertex_ai-anthropic_models"]);
    assert.equal(entry.contextWindow, 200000);
    assert.equal(entry.maxTokens, 64000);
    assert.deepEqual(entry.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    assert.equal(entry.vision, true);
    assert.equal(entry.reasoning, true);
    assert.deepEqual(entry.endpoints, ["/v1/messages", "/v1/chat/completions"]);
  });

  it("reads LiteLLM /model/info entries (model_name + nested model_info)", () => {
    const entry = parseModelEntry({
      model_name: "team-claude",
      litellm_params: { model: "anthropic/claude-sonnet-5" },
      model_info: { litellm_provider: "anthropic", max_tokens: 8192, supports_vision: false },
    });
    assert.ok(entry);
    assert.equal(entry.id, "team-claude");
    assert.deepEqual(entry.owners, ["anthropic"]);
    assert.equal(entry.maxTokens, 8192);
    assert.equal(entry.vision, false);
  });

  it("reads context_window / context_length / input_modalities / display_name", () => {
    assert.equal(parseModelEntry({ id: "a", context_window: 1000 })?.contextWindow, 1000);
    assert.equal(parseModelEntry({ id: "a", context_length: "2000" })?.contextWindow, 2000);
    assert.equal(parseModelEntry({ id: "a", input_modalities: ["text", "image"] })?.vision, true);
    assert.equal(parseModelEntry({ id: "a", input_modalities: ["text"] })?.vision, false);
    assert.equal(parseModelEntry({ id: "a", display_name: "Model A" })?.name, "Model A");
  });

  it("reads explicit api and endpoint hints", () => {
    assert.equal(parseModelEntry({ id: "a", api: "openai-completions" })?.api, "openai-completions");
    assert.equal(parseModelEntry({ id: "a", api: "google-vertex" })?.api, undefined);
    assert.deepEqual(parseModelEntry({ id: "a", endpoint: "/v1/responses" })?.endpoints, ["/v1/responses"]);
    assert.deepEqual(parseModelEntry({ id: "a", inference_endpoint: "/v1/messages" })?.endpoints, ["/v1/messages"]);
    assert.deepEqual(parseModelEntry({ id: "a", endpoints: ["/v1/chat/completions", 3] })?.endpoints, [
      "/v1/chat/completions",
    ]);
  });
});

describe("sanitisation", () => {
  it("drops ids that are empty, too long, non-string, or contain whitespace/control characters", () => {
    const { entries, dropped } = parseModelList({
      data: [
        { id: "" },
        { id: "x".repeat(LIMITS.maxIdLength + 1) },
        { id: "x".repeat(LIMITS.maxIdLength) },
        { id: 42 },
        { id: "a b" },
        { id: "a\u0000b" },
        { id: "a\u001bb" },
        { id: "ok" },
        null,
        [],
      ],
    });
    assert.deepEqual(
      entries.map((entry) => entry.id.length),
      [LIMITS.maxIdLength, 2],
    );
    assert.equal(dropped, 8);
  });

  it("keeps the first of duplicate ids", () => {
    const { entries, dropped } = parseModelList({ data: [{ id: "a", owned_by: "x" }, { id: "a", owned_by: "y" }] });
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].owners, ["x"]);
    assert.equal(dropped, 1);
  });

  it(`caps the list at ${LIMITS.maxModels} models`, () => {
    const data = Array.from({ length: LIMITS.maxModels + 5 }, (_, index) => ({ id: `m${index}` }));
    const { entries, dropped } = parseModelList({ data });
    assert.equal(entries.length, LIMITS.maxModels);
    assert.equal(dropped, 5);
  });

  it("accepts only positive bounded integers for token counts", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, LIMITS.maxTokenCount + 1, "12abc", true, null]) {
      assert.equal(parseModelEntry({ id: "a", context_window: bad })?.contextWindow, undefined, String(bad));
    }
    assert.equal(parseModelEntry({ id: "a", context_window: LIMITS.maxTokenCount })?.contextWindow, LIMITS.maxTokenCount);
  });

  it("accepts only finite, non-negative, bounded prices", () => {
    for (const bad of [-1, Number.NaN, Infinity, "abc", 1]) {
      assert.equal(parseModelEntry({ id: "a", input_cost_per_token: bad })?.cost, undefined, String(bad));
    }
    assert.deepEqual(parseModelEntry({ id: "a", input_cost_per_token: "0.000001" })?.cost, { input: 1 });
    assert.deepEqual(parseModelEntry({ id: "a", input_cost_per_token: 0 })?.cost, { input: 0 });
  });

  it("drops names with control characters", () => {
    assert.equal(parseModelEntry({ id: "a", display_name: "x\u0007y" })?.name, undefined);
  });
});

describe("fetchModelList", () => {
  it("GETs with redirect: error, the given headers and an abort signal", async () => {
    const { calls, fetch } = stubFetch(() => json({ data: [] }));
    await fetchModelList({ url: "https://gw.example.com/v1/models", headers: { authorization: "Bearer t" }, fetch });
    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url, "https://gw.example.com/v1/models");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer t");
    assert.equal(headers.get("accept"), "application/json");
  });

  it("turns a redirect into an error", async () => {
    // A real fetch with redirect: "error" throws a TypeError; a stub that returns the 3xx must fail too.
    const thrown = stubFetch(() => {
      throw new TypeError("fetch failed: unexpected redirect");
    });
    await assert.rejects(fetchModelList({ url: "https://gw.example.com/v1/models", headers: {}, fetch: thrown.fetch }), /request failed/);
    const returned = stubFetch(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } }));
    await assert.rejects(fetchModelList({ url: "https://gw.example.com/v1/models", headers: {}, fetch: returned.fetch }), /HTTP 302/);
  });

  it("rejects non-2xx responses; a text/plain body is shown with the request's credentials redacted", async () => {
    const { fetch } = stubFetch(() => new Response("denied for x-key-123456 here", { status: 401 }));
    await assert.rejects(fetchModelList({ url: "https://gw.example.com/v1/models", headers: { "x-api-key": "x-key-123456" }, fetch }), {
      message: "model list request returned HTTP 401: denied for [redacted] here",
    });
  });

  it("rejects a body declared over the size limit", async () => {
    const { fetch } = stubFetch(
      () => new Response("{}", { status: 200, headers: { "content-length": String(LIMITS.maxBodyBytes + 1) } }),
    );
    await assert.rejects(fetchModelList({ url: "https://gw.example.com/v1/models", headers: {}, fetch }), /over the/);
  });

  it("rejects a streamed body that grows over the size limit", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(32);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        if (sent > LIMITS.maxBodyBytes * 4) controller.close();
      },
    });
    const { fetch } = stubFetch(() => new Response(stream, { status: 200 }));
    await assert.rejects(fetchModelList({ url: "https://gw.example.com/v1/models", headers: {}, fetch }), /exceeds/);
    assert.ok(sent <= LIMITS.maxBodyBytes + 2 * chunk.byteLength, `read ${sent} bytes before giving up`);
  });

  it("times out", async () => {
    const { fetch } = stubFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          call.init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    await assert.rejects(
      fetchModelList({ url: "https://gw.example.com/v1/models", headers: {}, fetch, timeoutMs: 20 }),
      /timed out after 20 ms/,
    );
  });

  it("honours the caller's signal", async () => {
    const controller = new AbortController();
    const { fetch } = stubFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          call.init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const pending = fetchModelList({ url: "https://gw.example.com/v1/models", headers: {}, fetch, signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, /request failed/);
  });

  it("rejects invalid JSON", async () => {
    const { fetch } = stubFetch(() => new Response("<html>", { status: 200 }));
    await assert.rejects(fetchModelList({ url: "https://gw.example.com/v1/models", headers: {}, fetch }), /not valid JSON/);
  });
});

describe("discovery error bodies without a content-type", () => {
  const TOKEN = "tok-untyped-0123456789"; // gitleaks:allow (test fixture)
  /** A byte body sets no content-type, unlike a string body (text/plain). */
  const untyped = (status: number, body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): FetchFunction =>
    async () => {
      const response = new Response(typeof body === "string" ? new TextEncoder().encode(body) : body, { status, headers });
      assert.equal(response.headers.get("content-type"), headers["content-type"] ?? null);
      return response;
    };
  const http = (status: number, detail?: string) => ({
    message: `model list request returned HTTP ${status}${detail === undefined ? "" : `: ${detail}`}`,
  });

  it("shows a short plain body", async () => {
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: untyped(401, "invalid API key") }), http(401, "invalid API key"));
  });

  it("treats an empty content-type like a missing one", async () => {
    const fetch = untyped(401, "invalid API key", { "content-type": "" });
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch }), http(401, "invalid API key"));
  });

  it("redacts the credential", async () => {
    const fetch = untyped(401, `invalid API key ${TOKEN}`);
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch }), http(401, "invalid API key [redacted]"));
  });

  it("truncates a long body without keeping a credential prefix", async () => {
    for (let offset = 480; offset <= 512; offset++) {
      const body = `${" ".repeat(offset - 1)}a${TOKEN}${"b".repeat(600)}`;
      await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: untyped(401, body) }), (error: Error) => {
        for (let length = 1; length <= TOKEN.length; length++) {
          assert.ok(!error.message.includes(`a${TOKEN.slice(0, length)}`), `offset ${offset}: prefix of length ${length} kept`);
        }
        return true;
      });
    }
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: untyped(500, "x".repeat(5000)) }), (error: Error) => {
      assert.match(error.message, /^model list request returned HTTP 500: x{200}…$/);
      return true;
    });
  });

  it("keeps a multi-byte character cut by the read limit from hiding the body", async () => {
    // One ASCII byte first, so the 512-byte cut lands inside a two-byte "é".
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: untyped(500, `a${"é".repeat(600)}`) }), (error: Error) => {
      assert.match(error.message, /^model list request returned HTTP 500: aé{199}…$/);
      return true;
    });
  });

  it("omits the body when a credential is shorter than 8 characters", async () => {
    await assert.rejects(discoverModels(config(), { token: "k9z", fetch: untyped(401, "token k9z rejected") }), http(401, "(body omitted)"));
  });

  it("still does not echo JSON or HTML bodies", async () => {
    const json = untyped(401, `{"error":"invalid API key"}`, { "content-type": "application/json" });
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: json }), http(401));
    const html = untyped(502, "<html>bad</html>", { "content-type": "text/html" });
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: html }), http(502));
  });

  it("adds nothing for a BOM-less UTF-16 body that contains the credential", async () => {
    const utf16 = new Uint8Array(Buffer.from(`invalid API key ${TOKEN}`, "utf16le"));
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: untyped(401, utf16) }), http(401));
  });

  it("adds nothing for an empty or non-UTF-8 body", async () => {
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: untyped(401, "") }), http(401));
    const binary = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe, 0x41]);
    await assert.rejects(discoverModels(config(), { token: TOKEN, fetch: untyped(401, binary) }), http(401));
  });
});

describe("selectApi precedence", () => {
  const entry = (fields: Record<string, unknown>) => {
    const parsed = parseModelEntry({ id: "custom-model", ...fields });
    assert.ok(parsed);
    return parsed;
  };

  it("1. config override beats everything", () => {
    const cfg = config({ models: { "custom-model": { api: "openai-completions" } } });
    assert.equal(selectApi(entry({ api: "anthropic-messages", owned_by: "anthropic" }), cfg), "openai-completions");
  });

  it("2. gateway `api` hint beats endpoints and owner", () => {
    assert.equal(
      selectApi(entry({ api: "openai-completions", supported_endpoints: ["/v1/messages"], owned_by: "anthropic" }), config()),
      "openai-completions",
    );
  });

  it("2. endpoints: messages for Anthropic owners, else responses, else chat", () => {
    const all = ["/v1/messages", "/v1/responses", "/v1/chat/completions"];
    assert.equal(selectApi(entry({ supported_endpoints: all, owned_by: "anthropic" }), config()), "anthropic-messages");
    assert.equal(selectApi(entry({ supported_endpoints: all, owned_by: "openai" }), config()), "openai-responses");
    assert.equal(selectApi(entry({ supported_endpoints: all }), config()), "openai-responses");
    assert.equal(selectApi(entry({ supported_endpoints: ["/v1/chat/completions"], owned_by: "anthropic" }), config()), "openai-completions");
    assert.equal(selectApi(entry({ supported_endpoints: ["/v1/messages"] }), config()), "anthropic-messages");
    assert.equal(selectApi(entry({ endpoint: "/v1/chat/completions" }), config()), "openai-completions");
    assert.equal(selectApi(entry({ inference_endpoint: "/v1/responses/" }), config()), "openai-responses");
  });

  it("2. endpoints beat owner", () => {
    assert.equal(selectApi(entry({ endpoints: ["/v1/chat/completions"], owned_by: "openai" }), config()), "openai-completions");
  });

  it("5. owner: anthropic variants → messages, openai/azure → responses", () => {
    for (const owner of ["anthropic", "Anthropic", "vertex_ai-anthropic_models"]) {
      assert.equal(selectApi(entry({ owned_by: owner }), config({ defaultApi: "openai-completions" })), "anthropic-messages", owner);
    }
    assert.equal(selectApi(entry({ litellm_provider: "anthropic" }), config({ defaultApi: "openai-completions" })), "anthropic-messages");
    for (const owner of ["openai", "azure", "openai-internal"]) {
      assert.equal(selectApi(entry({ provider: owner }), config({ defaultApi: "openai-completions" })), "openai-responses", owner);
    }
  });

  it("3 before 5: the pi catalog beats the owner (agentgateway reports owned_by openai for Claude)", () => {
    const parsed = parseModelEntry({ id: ANTHROPIC_ID, owned_by: "openai" });
    assert.ok(parsed);
    assert.equal(selectApi(parsed, config()), "anthropic-messages");
    const gpt = parseModelEntry({ id: OPENAI_ID, owned_by: "anthropic" });
    assert.ok(gpt);
    assert.equal(selectApi(gpt, config()), "openai-responses");
  });

  it("4 before 5: a claude- id beats an openai owner", () => {
    assert.equal(selectApi(entry({ id: "claude-future-9", owned_by: "openai" }), config()), "anthropic-messages");
  });

  it("5 before 6: an owner beats an other-provider catalog hit", () => {
    const gemini = parseModelEntry({ id: getBuiltinModels("google")[0].id, owned_by: "openai" });
    assert.ok(gemini);
    assert.equal(selectApi(gemini, config()), "openai-responses");
  });

  it("3. pi catalog: anthropic id → messages, openai id → responses, also after a vendor prefix", () => {
    const cfg = config({ defaultApi: "openai-completions" });
    for (const [id, api] of [
      [ANTHROPIC_ID, "anthropic-messages"],
      [`anthropic/${ANTHROPIC_ID}`, "anthropic-messages"],
      [OPENAI_ID, "openai-responses"],
      [`openai/${OPENAI_ID}`, "openai-responses"],
    ]) {
      const parsed = parseModelEntry({ id, owned_by: "system" });
      assert.ok(parsed);
      assert.equal(selectApi(parsed, cfg), api, id);
    }
  });

  it("5. ambiguous owners (hosts, aggregators, placeholders) are no signal", () => {
    const cfg = config({ defaultApi: "openai-completions" });
    for (const owner of ["vertex", "bedrock", "azure_ai", "openrouter", "system", "library", ""]) {
      assert.equal(selectApi(entry({ owned_by: owner }), cfg), "openai-completions", JSON.stringify(owner));
    }
    // ...so a Claude id the proxy reports as owned_by "vertex" still reaches the catalog rule.
    const claude = parseModelEntry({ id: ANTHROPIC_ID, owned_by: "vertex" });
    assert.ok(claude);
    assert.equal(selectApi(claude, cfg), "anthropic-messages");
  });

  it("4. a claude- id unknown to pi's anthropic catalog → messages, also after a vendor prefix", () => {
    const cfg = config({ defaultApi: "openai-completions" });
    for (const id of ["claude-future-9", "anthropic/claude-future-9", "a/b/claude-future-9"]) {
      const parsed = parseModelEntry({ id, owned_by: "vertex" });
      assert.ok(parsed);
      assert.equal(selectApi(parsed, cfg), "anthropic-messages", id);
    }
  });

  it("4 before 6: a Claude id only in an aggregator catalog still → messages", () => {
    // Aggregators (github-copilot, opencode, ...) list Claude ids with dotted versions that pi's
    // anthropic catalog spells differently; rule 6 would send these to chat completions.
    const aggregatorOnly = getBuiltinProviders()
      .flatMap((provider) => getBuiltinModels(provider).map((model) => model.id))
      .find((id) => stripVendorPrefix(id).startsWith("claude-") && findCatalogModel(id)?.source !== "anthropic");
    assert.ok(aggregatorOnly, "pi's catalog no longer lists a Claude id outside `anthropic`; drop this case");
    const parsed = parseModelEntry({ id: aggregatorOnly, owned_by: "vertex" });
    assert.ok(parsed);
    assert.equal(selectApi(parsed, config({ defaultApi: "openai-responses" })), "anthropic-messages");
  });

  it("6. pi catalog under any other provider → chat completions, never a native API", () => {
    const gemini = getBuiltinModels("google")[0];
    assert.equal(gemini.api, "google-generative-ai", "control: pi's own transport for it is native");
    const parsed = parseModelEntry({ id: gemini.id, owned_by: "vertex" });
    assert.ok(parsed);
    assert.equal(selectApi(parsed, config()), "openai-completions");
  });

  it("6. a vendor/org/model id with a dashed version matches the catalog's dotted one", () => {
    const parsed = parseModelEntry({ id: "oss/zai-org/glm-5-3" });
    assert.ok(parsed);
    const match = findCatalogModel(parsed.id);
    assert.ok(match, "glm-5-3 should match pi's glm-5.3");
    assert.equal(match.model.id, "glm-5.3");
    assert.equal(match.source, "zai");
    assert.equal(selectApi(parsed, config()), "openai-completions");
    const model = buildModel(parsed, config());
    assert.equal(model.id, "oss/zai-org/glm-5-3", "the request id stays verbatim");
    assert.equal(model.contextWindow, match.model.contextWindow);
    assert.equal(model.reasoning, match.model.reasoning);
  });

  it("7. defaultApi when nothing else matches", () => {
    assert.equal(selectApi(entry({ owned_by: "someone" }), config({ defaultApi: "openai-completions" })), "openai-completions");
    assert.equal(selectApi(entry({}), config()), "openai-responses");
  });
});

describe("baseUrlFor", () => {
  it("gives OpenAI transports /v1 and Anthropic the bare root", () => {
    assert.equal(baseUrlFor("anthropic-messages", "https://gw.example.com/p"), "https://gw.example.com/p");
    assert.equal(baseUrlFor("openai-responses", "https://gw.example.com/p"), "https://gw.example.com/p/v1");
    assert.equal(baseUrlFor("openai-completions", "https://gw.example.com"), "https://gw.example.com/v1");
  });

  it("gives pi's Gemini transport /v1: it appends /models/{id}:streamGenerateContent to a set base", () => {
    assert.equal(baseUrlFor("google-generative-ai", "https://gw.example.com/p"), "https://gw.example.com/p/v1");
  });
});

describe("google-generative-ai: only a config models[id].api selects it", () => {
  /** A Gemini id that pi's catalog resolves to its google-generative-ai entry, with a thinking map. */
  const GEMINI = getBuiltinModels("google").find(
    (model) => model.thinkingLevelMap !== undefined && findCatalogModel(model.id)?.model.api === "google-generative-ai",
  );

  it("ignores a gateway's api hint for it, and catalog Gemini ids still go to chat completions", () => {
    assert.ok(GEMINI);
    const entry = parseModelEntry({ id: GEMINI.id, owned_by: "google", api: "google-generative-ai" });
    assert.ok(entry);
    assert.equal(entry.api, undefined, "the wire cannot select a native API");
    assert.equal(selectApi(entry, config()), "openai-completions");
  });

  it("routes a listed model to it from models[id].api, with /v1 and the same-transport catalog metadata", () => {
    assert.ok(GEMINI);
    const cfg = config({ headers: { "x-team": "docs" }, models: { [GEMINI.id]: { api: "google-generative-ai" } } });
    const { models } = modelsFromList({ data: [{ id: GEMINI.id, owned_by: "vertex" }] }, cfg);
    assert.equal(models.length, 1);
    const [model] = models;
    assert.equal(model.api, "google-generative-ai");
    assert.equal(model.id, GEMINI.id, "id verbatim");
    assert.equal(model.baseUrl, "https://gw.example.com/v1");
    assert.equal(model.contextWindow, GEMINI.contextWindow);
    assert.deepEqual(model.thinkingLevelMap, GEMINI.thinkingLevelMap);
    assert.deepEqual(model.headers, { "x-team": "docs" });
    assert.equal("compat" in model, false, "pi declares no compat for this transport");
  });

  it("adds an unlisted model from models[id].api", () => {
    const { models } = modelsFromList([], config({ models: { "acme/gemini-x": { api: "google-generative-ai" } } }));
    assert.deepEqual(
      models.map((model) => [model.id, model.api, model.baseUrl]),
      [["acme/gemini-x", "google-generative-ai", "https://gw.example.com/v1"]],
    );
  });

  it("a restored snapshot keeps it only while the config still asks for it", () => {
    const cfg = config({ models: { "gemini-x": { api: "google-generative-ai" } } });
    const [saved] = modelsFromList([], cfg).models;
    assert.equal(saved.api, "google-generative-ai");
    for (const keepApi of [true, false]) {
      assert.equal(rebindModels([saved], cfg, { keepApi })[0]?.api, "google-generative-ai", `keepApi: ${keepApi}`);
      const without = rebindModels([saved], config(), { keepApi });
      assert.deepEqual(
        without.map((model) => [model.id, model.api]),
        [["gemini-x", "openai-responses"]],
        `keepApi: ${keepApi}: the saved native API does not outlive its config`,
      );
    }
  });
});

describe("separatorVariants / catalogCandidates", () => {
  it("swaps - and . only between digits", () => {
    assert.deepEqual(separatorVariants("glm-5-3"), ["glm-5-3", "glm-5.3"]);
    assert.deepEqual(separatorVariants("glm-5.3"), ["glm-5.3", "glm-5-3"]);
    assert.deepEqual(separatorVariants("gpt-4o"), ["gpt-4o"]);
    assert.deepEqual(separatorVariants("claude-haiku-4-5"), ["claude-haiku-4-5", "claude-haiku-4.5"]);
  });

  it("tries the exact id (and its variants), then without the vendor prefix, then the intermediate path", () => {
    assert.deepEqual(catalogCandidates("oss/zai-org/glm-5-3"), [
      "oss/zai-org/glm-5-3",
      "oss/zai-org/glm-5.3",
      "glm-5-3",
      "glm-5.3",
      "zai-org/glm-5-3",
      "zai-org/glm-5.3",
    ]);
  });

  it("prefers an anthropic/openai hit over any other provider's", () => {
    assert.equal(findCatalogModel(ANTHROPIC_ID)?.source, "anthropic");
    assert.equal(findCatalogModel(OPENAI_ID)?.source, "openai");
  });

  it("adds intermediate paths, then snapshot-stripped ids, after today's candidates", () => {
    assert.deepEqual(catalogCandidates("oss/deepseek-ai/DeepSeek-V4.1-Flash-1017"), [
      // today's candidates, in today's order
      "oss/deepseek-ai/DeepSeek-V4.1-Flash-1017",
      "oss/deepseek-ai/DeepSeek-V4-1-Flash-1017",
      "DeepSeek-V4.1-Flash-1017",
      "DeepSeek-V4-1-Flash-1017",
      // intermediate path
      "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      "deepseek-ai/DeepSeek-V4-1-Flash-1017",
      // the snapshot suffix removed, most specific first
      "oss/deepseek-ai/DeepSeek-V4.1-Flash",
      "oss/deepseek-ai/DeepSeek-V4-1-Flash",
      "deepseek-ai/DeepSeek-V4.1-Flash",
      "deepseek-ai/DeepSeek-V4-1-Flash",
      "DeepSeek-V4.1-Flash",
      "DeepSeek-V4-1-Flash",
    ]);
    assert.deepEqual(catalogCandidates("a/b/c/d"), ["a/b/c/d", "d", "b/c/d", "c/d"]);
  });

  it("strips one trailing -MMDD or -20YYMMDD snapshot suffix and nothing else", () => {
    assert.deepEqual(catalogCandidates("m-1017"), ["m-1017", "m"]);
    assert.deepEqual(catalogCandidates("m-0731"), ["m-0731", "m"]);
    assert.deepEqual(catalogCandidates("m-1024"), ["m-1024", "m"], "a valid MMDD, so a 1024 context size is stripped too");
    assert.deepEqual(catalogCandidates("m-20241022"), ["m-20241022", "m"]);
    assert.deepEqual(catalogCandidates("m-0731-1017"), ["m-0731-1017", "m-0731.1017", "m-0731"], "only one suffix");
    // Not dates: a context size, year-month releases, impossible months and days, a 19xx year.
    for (const id of ["m-8192", "m-4096", "m-2507", "m-2411", "m-1332", "m-0000", "m-19991231", "m-20241399"]) {
      assert.deepEqual(catalogCandidates(id), [id], id);
    }
    for (const id of ["m-v2", "m-4o", "m-123", "m-12345", "m-123456", "m.1017"]) {
      assert.deepEqual(catalogCandidates(id), [id], id);
    }
  });
});

describe("findCatalogModel: mid-path, snapshot and case-insensitive matches", () => {
  const DEEPSEEK_ID = "oss/deepseek-ai/DeepSeek-V4.1-Flash-0731";
  const catalogIds = new Set(getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider).map((model) => model.id)));

  it("matches a routed, snapshot-suffixed, mixed-case id", () => {
    const match = findCatalogModel(DEEPSEEK_ID);
    assert.ok(match, `${DEEPSEEK_ID} should match pi's deepseek-ai/DeepSeek-V4.1-Flash`);
    assert.ok(match.model.contextWindow >= 1_000_000, String(match.model.contextWindow));
    assert.equal(match.model.reasoning, true);
  });

  it("buildModel takes the window and reasoning from that match, not the defaults", () => {
    const parsed = parseModelEntry({ id: DEEPSEEK_ID });
    assert.ok(parsed);
    const match = findCatalogModel(DEEPSEEK_ID);
    assert.ok(match);
    const model = buildModel(parsed, config());
    assert.equal(model.id, DEEPSEEK_ID, "the request id stays verbatim");
    assert.equal(model.contextWindow, match.model.contextWindow);
    assert.notEqual(model.contextWindow, DEFAULTS.contextWindow);
    assert.equal(model.reasoning, true);
    assert.equal(model.maxTokens, Math.min(match.model.maxTokens, match.model.contextWindow));
  });

  it("a config models[id] override still wins over the match", () => {
    const parsed = parseModelEntry({ id: DEEPSEEK_ID });
    assert.ok(parsed);
    const model = buildModel(parsed, config({ models: { [DEEPSEEK_ID]: { contextWindow: 65_536, reasoning: false } } }));
    assert.equal(model.contextWindow, 65_536);
    assert.equal(model.reasoning, false);
  });

  it("keeps a snapshot pi lists over the stripped id", () => {
    const snapshot = [...catalogIds].find((id) => /-\d{4}$/.test(id) && catalogIds.has(id.replace(/-\d{4}$/, "")));
    assert.ok(snapshot, "pi's catalog no longer lists a model both with and without a -NNNN snapshot; drop this case");
    assert.equal(findCatalogModel(snapshot)?.model.id, snapshot);
  });

  it("an id that matches today keeps the same match", () => {
    const glm = findCatalogModel("oss/zai-org/glm-5-3");
    assert.equal(glm?.source, "zai");
    assert.equal(glm?.model.id, "glm-5.3");
    assert.equal(findCatalogModel(`anthropic/${ANTHROPIC_ID}`)?.source, "anthropic");
    assert.equal(findCatalogModel(`anthropic/${ANTHROPIC_ID}`)?.model.id, ANTHROPIC_ID);
    assert.equal(findCatalogModel(`openai/${OPENAI_ID}`)?.source, "openai");
    assert.equal(findCatalogModel(`openai/${OPENAI_ID}`)?.model.id, OPENAI_ID);
    // Every id one of today's candidates matches (each catalog id, bare or behind a routing prefix)
    // still resolves through today's candidates, never a new one.
    for (const id of catalogIds) {
      for (const gatewayId of [id, `gw/${id}`]) {
        const today = [...new Set([gatewayId, stripVendorPrefix(gatewayId)].flatMap(separatorVariants))];
        if (!today.some((candidate) => catalogIds.has(candidate))) continue;
        const match = findCatalogModel(gatewayId);
        assert.ok(match && today.includes(match.model.id), gatewayId);
      }
    }
  });

  it("matches ignoring case only after every exact-case candidate missed", () => {
    const exact = "deepseek-ai/DeepSeek-V4.1-Flash";
    const lower = "deepseek-v4.1-flash";
    assert.ok(catalogIds.has(exact) && catalogIds.has(lower), "pi's catalog changed; pick another mixed-case pair");
    // DeepSeek-V4.1-Flash (a candidate before deepseek-ai/DeepSeek-V4.1-Flash) matches `lower` when
    // case is ignored; the later exact-case candidate must still win.
    assert.equal(findCatalogModel(DEEPSEEK_ID)?.model.id, exact);
    assert.equal(findCatalogModel("DeepSeek-V4.1-Flash")?.model.id, lower);
    assert.equal(findCatalogModel("DEEPSEEK-AI/DEEPSEEK-V4.1-FLASH")?.model.id, exact);
  });

  it("a year-month release keeps its own entry, not its base model's", () => {
    // -2512 is not a date, so it is never stripped; pi lists the release with its own window.
    const release = findCatalogModel("mistralai/mistral-large-2512");
    const base = findCatalogModel("mistralai/mistral-large");
    assert.ok(release && base, "pi's catalog changed; pick another release/base pair");
    assert.equal(release.model.id, "mistralai/mistral-large-2512");
    assert.equal(base.model.id, "mistralai/mistral-large");
    assert.notEqual(release.model.contextWindow, base.model.contextWindow);
  });

  it("tries every unstripped id ignoring case before stripping a suffix", () => {
    // No pi catalog pair tells the orders apart, so use a two-entry index.
    const entry = (id: string): CatalogMatch => ({ source: "other", model: { ...getBuiltinModels("anthropic")[0], id } });
    const index: CatalogIndex = {
      exact: new Map([["M-1017", entry("M-1017")], ["m", entry("m")]]),
      lowercase: new Map([["m-1017", entry("M-1017")], ["m", entry("m")]]),
    };
    assert.equal(matchCatalog(index, "m-1017")?.model.id, "M-1017");
    assert.equal(matchCatalog(index, "x/m-1017")?.model.id, "M-1017");
    assert.equal(matchCatalog(index, "m-0731")?.model.id, "m", "only a stripped hit left");
    assert.equal(matchCatalog(index, "m-0731", { snapshots: false }), undefined);
  });

  it("resolves through an intermediate path, and through case on a suffixed id", () => {
    assert.equal(findCatalogModel("oss/deepseek-ai/DeepSeek-V4.1-Flash")?.model.id, "deepseek-ai/DeepSeek-V4.1-Flash");
    const shouted = findCatalogModel("OSS/DEEPSEEK-AI/DEEPSEEK-V4.1-FLASH-0731");
    assert.equal(shouted?.model.id.toLowerCase(), "deepseek-ai/deepseek-v4.1-flash", "the most specific stripped path, ignoring case");
  });

  it("a new match also picks the transport", () => {
    // defaultApi is completions, so only a catalog match can send an id to Responses or Messages.
    const api = (id: string) => {
      const parsed = parseModelEntry({ id });
      assert.ok(parsed);
      return buildModel(parsed, config({ defaultApi: "openai-completions" })).api;
    };
    assert.equal(api(DEEPSEEK_ID), "openai-completions", "another provider's catalog entry → chat completions");
    assert.equal(api("GPT-4o"), "openai-responses", "an openai catalog entry, matched ignoring case");
    assert.equal(api("Claude-Sonnet-4-5"), "anthropic-messages", "an anthropic catalog entry, matched ignoring case");
  });

  it("the placeholder-window warning ignores snapshot-stripped matches", () => {
    // DeepSeek's stripped match has a 1M window; a gateway reporting 128K for the snapshot is not a placeholder.
    const { warnings } = modelsFromList(
      { data: [{ id: DEEPSEEK_ID, context_window: 131_072 }, { id: "other-a", context_window: 131_072 }, { id: "other-b", context_window: 131_072 }] },
      config(),
    );
    assert.deepEqual(warnings, []);
  });

  it("an id matching nothing is still undefined, so the defaults apply", () => {
    assert.equal(findCatalogModel("oss/no-vendor/No-Such-Model-1017"), undefined);
    const parsed = parseModelEntry({ id: "oss/no-vendor/No-Such-Model-1017" });
    assert.ok(parsed);
    const model = buildModel(parsed, config());
    assert.equal(model.contextWindow, DEFAULTS.contextWindow);
    assert.equal(model.maxTokens, DEFAULTS.maxTokens);
    assert.equal(model.reasoning, false);
  });
});

describe("findCatalogModel / stripVendorPrefix", () => {
  it("strips only for the lookup", () => {
    assert.equal(stripVendorPrefix("anthropic/claude-x"), "claude-x");
    assert.equal(stripVendorPrefix("a/b/c"), "c");
    assert.equal(stripVendorPrefix("plain"), "plain");
    assert.equal(findCatalogModel(`anthropic/${ANTHROPIC_ID}`)?.model.id, ANTHROPIC_ID);
    assert.equal(findCatalogModel("no-such-model-anywhere"), undefined);
  });
});

describe("buildModel metadata precedence", () => {
  const catalog = getBuiltinModels("anthropic").find((model) => model.id === ANTHROPIC_ID);
  assert.ok(catalog);

  it("config override → gateway → pi catalog → defaults, per field", () => {
    const entry = parseModelEntry({
      id: ANTHROPIC_ID,
      owned_by: "anthropic",
      max_output_tokens: 1234,
      input_cost_per_token: 0.000001,
    });
    assert.ok(entry);
    const model = buildModel(entry, config({ models: { [ANTHROPIC_ID]: { contextWindow: 4321, name: "Pinned" } } }));
    assert.equal(model.name, "Pinned", "config");
    assert.equal(model.contextWindow, 4321, "config");
    assert.equal(model.maxTokens, 1234, "gateway");
    assert.equal(model.cost.input, 1, "gateway");
    assert.equal(model.cost.output, catalog.cost.output, "catalog");
    assert.equal(model.cost.tiers, undefined, "tiers are dropped once any rate comes from elsewhere");
    assert.equal(model.reasoning, catalog.reasoning, "catalog");
    assert.deepEqual(model.input, catalog.input, "catalog");
  });

  it("copies the whole catalog entry when the gateway says nothing", () => {
    const entry = parseModelEntry({ id: ANTHROPIC_ID });
    assert.ok(entry);
    const model = buildModel(entry, config());
    assert.equal(model.api, "anthropic-messages");
    assert.equal(model.name, catalog.name);
    assert.equal(model.contextWindow, catalog.contextWindow);
    assert.equal(model.maxTokens, catalog.maxTokens);
    assert.deepEqual(model.cost, catalog.cost);
    assert.deepEqual(model.thinkingLevelMap, catalog.thinkingLevelMap);
  });

  it("uses safe defaults for an unknown model", () => {
    const entry = parseModelEntry({ id: "unknown-model-xyz" });
    assert.ok(entry);
    const model = buildModel(entry, config());
    assert.equal(model.api, "openai-responses");
    assert.equal(model.name, "unknown-model-xyz");
    assert.equal(model.contextWindow, DEFAULTS.contextWindow);
    assert.equal(model.maxTokens, DEFAULTS.maxTokens);
    assert.deepEqual(model.input, ["text"]);
    assert.equal(model.reasoning, false);
    assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(model.compat, undefined);
    assert.equal(model.thinkingLevelMap, undefined);
  });

  it("keeps a vendor/model id verbatim while borrowing the catalog's metadata", () => {
    const entry = parseModelEntry({ id: `anthropic/${ANTHROPIC_ID}` });
    assert.ok(entry);
    const model = buildModel(entry, config());
    assert.equal(model.id, `anthropic/${ANTHROPIC_ID}`);
    assert.equal(model.provider, "gateway");
    assert.equal(model.contextWindow, catalog.contextWindow);
  });

  it("routes the base URL by transport and carries static headers", () => {
    const entry = parseModelEntry({ id: "m", owned_by: "anthropic" });
    assert.ok(entry);
    const model = buildModel(entry, config({ headers: { "x-team": "docs" } }));
    assert.equal(model.baseUrl, "https://gw.example.com");
    assert.deepEqual(model.headers, { "x-team": "docs" });
    const openai = parseModelEntry({ id: "m", owned_by: "openai" });
    assert.ok(openai);
    assert.equal(buildModel(openai, config()).baseUrl, "https://gw.example.com/v1");
  });

  it("copies compat and thinkingLevelMap only from a catalog entry on the same transport", () => {
    const withMap = getBuiltinModels("openai").find((model) => model.thinkingLevelMap && model.compat);
    assert.ok(withMap, "pi's openai catalog no longer has a model with both thinkingLevelMap and compat");
    const same = parseModelEntry({ id: withMap.id });
    assert.ok(same);
    const onResponses = buildModel(same, config());
    assert.equal(onResponses.api, "openai-responses");
    assert.deepEqual(onResponses.thinkingLevelMap, withMap.thinkingLevelMap);
    assert.deepEqual(onResponses.compat, withMap.compat);

    const onChat = buildModel(same, config({ models: { [withMap.id]: { api: "openai-completions" } } }));
    assert.equal(onChat.api, "openai-completions");
    assert.equal(onChat.thinkingLevelMap, undefined);
    assert.equal(onChat.compat, undefined);
    assert.equal(onChat.contextWindow, withMap.contextWindow, "transport-neutral fields still come from the catalog");
  });

  it("never copies allowedFallbackModels (it becomes a `fallbacks` body field)", () => {
    const source = getBuiltinModels("anthropic").find((model) => (model.compat?.allowedFallbackModels?.length ?? 0) > 0);
    if (!source) return; // nothing in this pi's catalog sets it
    const entry = parseModelEntry({ id: source.id });
    assert.ok(entry);
    const model = buildModel(entry, config());
    assert.equal(model.api, "anthropic-messages");
    assert.ok(model.compat, "the rest of the compat flags are still copied");
    assert.equal("allowedFallbackModels" in model.compat, false);
  });

  it("vision: config input → supports_vision → catalog", () => {
    const entry = parseModelEntry({ id: ANTHROPIC_ID, supports_vision: false });
    assert.ok(entry);
    assert.deepEqual(buildModel(entry, config()).input, ["text"]);
    assert.deepEqual(
      buildModel(entry, config({ models: { [ANTHROPIC_ID]: { input: ["text", "image"] } } })).input,
      ["text", "image"],
    );
  });
});

describe("compat overrides", () => {
  const withCompat = getBuiltinModels("openai").find((model) => model.compat && Object.keys(model.compat).length > 1);
  assert.ok(withCompat, "pi's openai catalog no longer has a model with several compat flags");
  const [firstKey] = Object.keys(withCompat.compat ?? {});

  it("merges an override over the copied catalog compat", () => {
    const entry = parseModelEntry({ id: withCompat.id });
    assert.ok(entry);
    const model = buildModel(entry, config({ models: { [withCompat.id]: { compat: { [firstKey]: false, extraFlag: "x" } } } }));
    assert.deepEqual(model.compat, { ...withCompat.compat, [firstKey]: false, extraFlag: "x" });
  });

  it("null drops the catalog compat entirely", () => {
    const entry = parseModelEntry({ id: withCompat.id });
    assert.ok(entry);
    const model = buildModel(entry, config({ models: { [withCompat.id]: { compat: null } } }));
    assert.equal(model.compat, undefined);
    assert.deepEqual(model.thinkingLevelMap, withCompat.thinkingLevelMap, "only compat is dropped");
  });

  it("applies to a model with no catalog compat", () => {
    const entry = parseModelEntry({ id: "unknown-model-c" });
    assert.ok(entry);
    assert.deepEqual(buildModel(entry, config({ models: { "unknown-model-c": { compat: { supportsStore: false } } } })).compat, {
      supportsStore: false,
    });
  });

  it("never brings back allowedFallbackModels through a merge", () => {
    const source = getBuiltinModels("anthropic").find((model) => (model.compat?.allowedFallbackModels?.length ?? 0) > 0);
    if (!source) return;
    const entry = parseModelEntry({ id: source.id });
    assert.ok(entry);
    const model = buildModel(entry, config({ models: { [source.id]: { compat: { supportsTemperature: true } } } }));
    assert.ok(model.compat);
    assert.equal("allowedFallbackModels" in model.compat, false);
  });

  it("does not leak one model's override into the shared catalog entry", () => {
    const entry = parseModelEntry({ id: withCompat.id });
    assert.ok(entry);
    buildModel(entry, config({ models: { [withCompat.id]: { compat: { [firstKey]: "mutated" } } } }));
    const pristine = getBuiltinModels("openai").find((model) => model.id === withCompat.id)?.compat ?? {};
    assert.notEqual(Object.entries(pristine).find(([key]) => key === firstKey)?.[1], "mutated");
  });
});

describe("include / exclude", () => {
  it("matches * globs", () => {
    assert.equal(globMatch("claude-*", "claude-sonnet-5"), true);
    assert.equal(globMatch("*embed*", "text-embedding-3"), true);
    assert.equal(globMatch("*embed*", "gpt-4"), false);
    assert.equal(globMatch("claude-*", "xclaude-1"), false, "anchored at both ends");
    assert.equal(globMatch("gpt-4.1", "gpt-421"), false, "dots are literal");
  });

  it("include narrows, exclude removes", () => {
    const cfg = { include: ["claude-*", "gpt-*"], exclude: ["*embed*"] };
    assert.equal(isIncluded("claude-x", cfg), true);
    assert.equal(isIncluded("gpt-embed", cfg), false);
    assert.equal(isIncluded("llama", cfg), false);
    assert.equal(isIncluded("llama", { include: [], exclude: [] }), true);
  });

  it("applies in modelsFromList", () => {
    const { models } = modelsFromList({ data: [{ id: "claude-a" }, { id: "embed-b" }] }, config({ exclude: ["embed-*"] }));
    assert.deepEqual(
      models.map((model) => model.id),
      ["claude-a"],
    );
  });
});

describe("discoverModels", () => {
  it("fetches {baseUrl}{modelsPath} with the token as a bearer token by default", async () => {
    const { calls, fetch } = stubFetch(() => json({ data: [{ id: "claude-z", owned_by: "anthropic" }] }));
    const models = await discoverModels(config({ headers: { "x-team": "docs" } }), { token: "tok", fetch });
    assert.equal(calls[0].url, "https://gw.example.com/v1/models");
    const headers = new Headers(calls[0].init?.headers);
    assert.equal(headers.get("authorization"), "Bearer tok");
    assert.equal(headers.get("x-team"), "docs");
    assert.deepEqual(
      models.map((model) => [model.id, model.api]),
      [["claude-z", "anthropic-messages"]],
    );
  });

  it("uses the configured auth header and models path", async () => {
    const { calls, fetch } = stubFetch(() => json(["some-model"]));
    await discoverModels(config({ authHeaders: { discovery: "x-api-key" }, modelsPath: "/models" }), { token: "tok", fetch });
    assert.equal(calls[0].url, "https://gw.example.com/models");
    const headers = new Headers(calls[0].init?.headers);
    assert.equal(headers.get("x-api-key"), "tok");
    assert.equal(headers.has("authorization"), false);
  });

  it("sends no auth header without a token", () => {
    assert.deepEqual(discoveryHeaders({ headers: {}, authHeaders: {} }, undefined), {});
  });

  it("uses Bearer by default even when a transport overrides its header", () => {
    assert.deepEqual(discoveryHeaders({ headers: {}, authHeaders: { "anthropic-messages": "authorization", "openai-responses": "x-api-key" } }, "t"), {
      authorization: "Bearer t",
    });
  });
});

describe("discoverModels: OpenAI- and Anthropic-format lists", () => {
  /** Long enough to be redacted from an error body rather than omit it (MIN_REDACTABLE_SECRET). */
  const LONG_TOKEN = "tok-list-q9z8x7"; // gitleaks:allow (test fixture)
  const isAnthropic = (call: Call) => new Headers(call.init?.headers).has("anthropic-version");
  /** An Anthropic-format list body, as `GET /v1/models` with `anthropic-version` returns it. */
  const anthropicList = (ids: string[], hasMore = false) => ({
    data: ids.map((id) => ({ type: "model", id, display_name: `Display ${id}`, created_at: "2026-01-01T00:00:00Z" })),
    has_more: hasMore,
    first_id: ids[0] ?? null,
    last_id: ids.at(-1) ?? null,
  });
  /** Answers the OpenAI-format request with `openai` and the Anthropic-format one with `anthropic`. */
  const twoLists = (openai: () => Response, anthropic: () => Response) => stubFetch((call) => (isAnthropic(call) ? anthropic() : openai()));
  const openaiBody = { object: "list", data: [{ id: "vendor-q", owned_by: "vertex" }, { id: "shared-q", owned_by: "openai" }] };
  const routes = (models: { id: string; api: string }[]) => models.map((model) => [model.id, model.api]);

  it("sends both requests to the models URL, each with its own target's auth scheme", async () => {
    const { calls, fetch } = twoLists(
      () => json(openaiBody),
      () => json(anthropicList(["alias-q"])),
    );
    await discoverModels(config({ headers: { "x-team": "docs" } }), { token: "tok", fetch });
    assert.equal(calls.length, 2);
    const openai = calls.find((call) => !isAnthropic(call));
    const anthropic = calls.find(isAnthropic);
    assert.ok(openai && anthropic);
    assert.equal(openai.url, "https://gw.example.com/v1/models");
    assert.equal(anthropic.url, "https://gw.example.com/v1/models");
    assert.equal(anthropic.init?.redirect, "error");
    const sentOpenai = new Headers(openai.init?.headers);
    assert.equal(sentOpenai.get("authorization"), "Bearer tok");
    assert.equal(sentOpenai.has("x-api-key"), false);
    const sentAnthropic = new Headers(anthropic.init?.headers);
    assert.equal(sentAnthropic.get("anthropic-version"), "2023-06-01");
    assert.equal(sentAnthropic.get("x-api-key"), "tok");
    assert.equal(sentAnthropic.has("authorization"), false);
    assert.equal(sentAnthropic.get("x-team"), "docs");
  });

  it("puts the anthropic-messages scheme on the Anthropic-format request: Bearer, Basic or a custom header", async () => {
    const sent = async (cfg: GatewayConfig, options: { token?: string; credentials?: { basic: { username: string; password: string }; problems: string[] } }) => {
      const { calls, fetch } = twoLists(
        () => json(openaiBody),
        () => json(anthropicList(["alias-q"])),
      );
      await discoverModels(cfg, { ...options, fetch });
      const call = calls.find(isAnthropic);
      assert.ok(call);
      return Object.fromEntries(new Headers(call.init?.headers));
    };
    assert.deepEqual(await sent(config({ authHeaders: { "anthropic-messages": "authorization" } }), { token: "tok" }), {
      accept: "application/json",
      "anthropic-version": "2023-06-01",
      authorization: "Bearer tok",
    });
    assert.deepEqual(await sent(config({ authHeaders: { "anthropic-messages": "x-gateway-key" } }), { token: "tok" }), {
      accept: "application/json",
      "anthropic-version": "2023-06-01",
      "x-gateway-key": "tok",
    });
    const basic = { basic: { username: "user", password: "pw" }, problems: [] }; // gitleaks:allow (test fixture)
    assert.deepEqual(await sent(config({ authHeaders: { "anthropic-messages": "basic", discovery: "basic" } }), { credentials: basic }), {
      accept: "application/json",
      "anthropic-version": "2023-06-01",
      authorization: `Basic ${Buffer.from("user:pw").toString("base64")}`,
    });
  });

  it("merges by id: an Anthropic-only id defaults to Messages, an id in both lists keeps today's rules", async () => {
    const { fetch } = twoLists(
      () => json(openaiBody),
      () => json(anthropicList(["alias-q", "shared-q"])),
    );
    const models = await discoverModels(config(), { token: "tok", fetch, warn: (message) => assert.fail(message) });
    assert.deepEqual(routes(models), [
      ["vendor-q", "openai-responses"],
      ["shared-q", "openai-responses"],
      ["alias-q", "anthropic-messages"],
    ]);
    assert.equal(models.find((model) => model.id === "alias-q")?.name, "Display alias-q");
  });

  it("a config models[id].api still wins over the Anthropic-only default", async () => {
    const { fetch } = twoLists(
      () => json(openaiBody),
      () => json(anthropicList(["alias-q"])),
    );
    const models = await discoverModels(config({ models: { "alias-q": { api: "openai-completions" } } }), { token: "tok", fetch });
    assert.equal(models.find((model) => model.id === "alias-q")?.api, "openai-completions");
  });

  for (const status of [401, 404]) {
    it(`a ${status} on the Anthropic-format list means no such catalog: no warning, the OpenAI list's models`, async () => {
      const warnings: string[] = [];
      const { fetch } = twoLists(
        () => json(openaiBody),
        () => new Response("nope", { status }),
      );
      const models = await discoverModels(config(), { token: "tok", fetch, warn: (message) => warnings.push(message) });
      assert.deepEqual(routes(models), [
        ["vendor-q", "openai-responses"],
        ["shared-q", "openai-responses"],
      ]);
      assert.deepEqual(warnings, []);
    });
  }

  it("another Anthropic-format failure warns (redacted) and keeps the OpenAI list's models", async () => {
    const warnings: string[] = [];
    const { fetch } = twoLists(
      () => json(openaiBody),
      () => new Response(`upstream rejected key ${LONG_TOKEN}`, { status: 502 }),
    );
    const models = await discoverModels(config(), { token: LONG_TOKEN, fetch, warn: (message) => warnings.push(message) });
    assert.deepEqual(
      models.map((model) => model.id),
      ["vendor-q", "shared-q"],
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Anthropic-format model list failed \(model list request returned HTTP 502: upstream rejected key \[redacted\]\)/);
    assert.ok(!warnings[0].includes(LONG_TOKEN));
  });

  it("an OpenAI-format failure warns and lists the Anthropic-format list's models", async () => {
    const warnings: string[] = [];
    const { fetch } = twoLists(
      () => new Response("down", { status: 503 }),
      () => json(anthropicList(["alias-q"])),
    );
    const models = await discoverModels(config(), { token: LONG_TOKEN, fetch, warn: (message) => warnings.push(message) });
    assert.deepEqual(routes(models), [["alias-q", "anthropic-messages"]]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /OpenAI-format model list failed \(model list request returned HTTP 503: down\); listing the Anthropic-format/);
  });

  it("both lists failing rejects with the OpenAI-format list's error", async () => {
    const { fetch } = twoLists(
      () => new Response("down", { status: 503 }),
      () => new Response("nope", { status: 401 }),
    );
    await assert.rejects(discoverModels(config(), { token: LONG_TOKEN, fetch }), { message: "model list request returned HTTP 503: down" });
  });

  it("an OpenAI-format failure with an empty Anthropic-format list rejects with the OpenAI error", async () => {
    const { fetch } = twoLists(
      () => new Response("down", { status: 503 }),
      () => json(anthropicList([])),
    );
    await assert.rejects(discoverModels(config(), { token: LONG_TOKEN, fetch }), { message: "model list request returned HTTP 503: down" });
  });

  it("an empty OpenAI-format list and no Anthropic catalog is still an empty-list failure", async () => {
    const { fetch } = twoLists(
      () => json({ data: [] }),
      () => new Response("nope", { status: 404 }),
    );
    await assert.rejects(discoverModels(config(), { token: "tok", fetch }), /model list is empty/);
  });

  it('discovery: ["openai"] sends only the OpenAI-format request', async () => {
    const { calls, fetch } = stubFetch(() => json(openaiBody));
    await discoverModels(config({ discovery: ["openai"] }), { token: "tok", fetch });
    assert.equal(calls.length, 1);
    const headers = new Headers(calls[0].init?.headers);
    assert.equal(headers.get("authorization"), "Bearer tok");
    assert.equal(headers.has("anthropic-version"), false);
  });

  it('discovery: ["anthropic"] sends only the Anthropic-format request', async () => {
    const { calls, fetch } = stubFetch(() => json(anthropicList(["alias-q"])));
    const models = await discoverModels(config({ discovery: ["anthropic"] }), { token: "tok", fetch });
    assert.equal(calls.length, 1);
    const headers = new Headers(calls[0].init?.headers);
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
    assert.equal(headers.get("x-api-key"), "tok");
    assert.equal(headers.has("authorization"), false);
    assert.deepEqual(routes(models), [["alias-q", "anthropic-messages"]]);
  });

  it("warns that only the first page is listed when the Anthropic-format list has more", async () => {
    const warnings: string[] = [];
    const { fetch } = twoLists(
      () => json(openaiBody),
      () => json(anthropicList(["alias-q"], true)),
    );
    await discoverModels(config(), { token: "tok", fetch, warn: (message) => warnings.push(message) });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /has more pages \(has_more\); only its first page is listed/);
  });

  it("never sends two credentials, even with a static header named like one", () => {
    const headers = anthropicListHeaders({ headers: { authorization: "Bearer other", "x-api-key": "other" }, authHeaders: {} }, "tok");
    assert.deepEqual(headers, { "anthropic-version": "2023-06-01", "x-api-key": "tok" });
  });

  it("a static anthropic-version header replaces the default, whatever its case", () => {
    const headers = anthropicListHeaders({ headers: { "Anthropic-Version": "2024-01-01" }, authHeaders: {} }, "tok");
    assert.deepEqual(headers, { "Anthropic-Version": "2024-01-01", "x-api-key": "tok" });
  });

  it("keeps a static anthropic-version header off the OpenAI-format list headers", () => {
    const headers = discoveryHeaders({ headers: { "Anthropic-Version": "2024-01-01", "x-team": "docs" }, authHeaders: {} }, "tok");
    assert.deepEqual(headers, { "x-team": "docs", authorization: "Bearer tok" });
  });

  it("with a static anthropic-version header, sends it only on the Anthropic-format request and merges both catalogs", async () => {
    const { calls, fetch } = twoLists(
      () => json(openaiBody),
      () => json(anthropicList(["alias-q"])),
    );
    const models = await discoverModels(config({ headers: { "anthropic-version": "2024-01-01" } }), { token: "tok", fetch });
    assert.equal(calls.length, 2);
    const openai = calls.find((call) => !isAnthropic(call));
    const anthropic = calls.find(isAnthropic);
    assert.ok(openai && anthropic);
    assert.equal(new Headers(openai.init?.headers).has("anthropic-version"), false);
    assert.equal(new Headers(anthropic.init?.headers).get("anthropic-version"), "2024-01-01");
    assert.deepEqual(models.map((model) => model.id).sort(), ["alias-q", "shared-q", "vendor-q"]);
  });
});

describe("mergeModelLists: shared wildcards", () => {
  it("deduplicates more than 20 shared wildcard ids near the cap", () => {
    const wildcards = Array.from({ length: 25 }, (_, index) => ({ id: `vendor-${index}/*` }));
    const chat = Array.from({ length: LIMITS.maxModels - 30 }, (_, index) => ({ id: `chat-${index}` }));
    const openai = parseModelList({ data: [...wildcards, ...chat] });
    const anthropic = parseModelList({
      data: [...wildcards, ...Array.from({ length: 10 }, (_, index) => ({ id: `claude-${index}` }))],
    });
    const merged = mergeModelLists(openai, anthropic);
    assert.equal(merged.wildcardCount, 25, "shared wildcards are counted once");
    assert.equal(merged.entries.length, LIMITS.maxModels - 25, "models and wildcards fill the cap exactly");
    assert.equal(merged.entries.filter((entry) => entry.id.startsWith("claude-")).length, 5);
    assert.equal(merged.dropped, 5, "only the models past the cap are dropped");
  });

  it("limits the second list's new wildcards by the shared budget, after its models", () => {
    const openai = parseModelList({ data: Array.from({ length: LIMITS.maxModels - 1 }, (_, index) => ({ id: `chat-${index}` })) });
    const anthropic = parseModelList({ data: [{ id: "a-*" }, { id: "b-*" }, { id: "claude-1" }] });
    const merged = mergeModelLists(openai, anthropic);
    assert.equal(merged.entries.length, LIMITS.maxModels, "the concrete Anthropic model keeps the last slot");
    assert.ok(merged.entries.some((entry) => entry.id === "claude-1"));
    assert.equal(merged.wildcardCount, 0);
    assert.equal(merged.wildcardIds.size, 0);
    assert.deepEqual(merged.wildcards, []);
    assert.equal(merged.dropped, 2, "both wildcards are dropped");
  });

  it("keeps disjoint wildcard-only lists within the cap, consistently", () => {
    const wildcardList = (prefix: string) => parseModelList({ data: Array.from({ length: LIMITS.maxModels }, (_, index) => ({ id: `${prefix}-${index}/*` })) });
    const merged = mergeModelLists(wildcardList("a"), wildcardList("b"));
    assert.equal(merged.wildcardCount, LIMITS.maxModels);
    assert.equal(merged.wildcardIds.size, LIMITS.maxModels);
    assert.equal(merged.entries.length, 0);
    assert.equal(merged.dropped, LIMITS.maxModels, "the second list's wildcards are all dropped");
    assert.ok(merged.wildcards.length <= 20);
  });
});

describe("fallbackModels", () => {
  it("builds the configured fallback entries", () => {
    const models = fallbackModels(config({ fallbackModels: [ANTHROPIC_ID, { id: "gpt-q", owned_by: "openai" }] }));
    assert.deepEqual(
      models.map((model) => [model.id, model.api]),
      [
        [ANTHROPIC_ID, "anthropic-messages"],
        ["gpt-q", "openai-responses"],
      ],
    );
    assert.deepEqual(fallbackModels(config()), []);
  });

  it("includes config-added models, so a dead gateway still offers them", () => {
    const models = fallbackModels(config({ models: { "gpt-6-luna": { api: "openai-responses" } } }));
    assert.deepEqual(
      models.map((model) => [model.id, model.api]),
      [["gpt-6-luna", "openai-responses"]],
    );
  });
});

describe("config-added models", () => {
  it("adds unlisted models that have an api, ignoring include/exclude", () => {
    const cfg = config({
      exclude: ["gpt-*"],
      models: {
        "gpt-6-luna": { api: "openai-responses" },
        "oss/zai-org/glm-5-3": { api: "anthropic-messages" },
        "no-api": { contextWindow: 5 },
      },
    });
    const { models } = modelsFromList({ data: [{ id: "claude-sonnet-x", owned_by: "vertex" }] }, cfg);
    assert.deepEqual(
      models.map((model) => [model.id, model.api, model.baseUrl]),
      [
        ["claude-sonnet-x", "anthropic-messages", "https://gw.example.com"],
        ["gpt-6-luna", "openai-responses", "https://gw.example.com/v1"],
        ["oss/zai-org/glm-5-3", "anthropic-messages", "https://gw.example.com"],
      ],
    );
  });

  it("takes metadata from the override, then the catalog, then defaults", () => {
    const luna = getBuiltinModels("openai").find((model) => model.id === OPENAI_ID);
    assert.ok(luna);
    const { models } = modelsFromList([], config({
      models: { [OPENAI_ID]: { api: "openai-responses", maxTokens: 77 }, "mystery-1": { api: "openai-completions" } },
    }));
    const [fromCatalog, unknown] = models;
    assert.equal(fromCatalog.maxTokens, 77);
    assert.equal(fromCatalog.contextWindow, luna.contextWindow);
    assert.equal(unknown.contextWindow, DEFAULTS.contextWindow);
  });

  it("only overrides a model the gateway does list", () => {
    const { models } = modelsFromList({ data: [{ id: "m", owned_by: "openai" }] }, config({ models: { m: { api: "openai-completions" } } }));
    assert.deepEqual(
      models.map((model) => [model.id, model.api]),
      [["m", "openai-completions"]],
    );
  });
});
