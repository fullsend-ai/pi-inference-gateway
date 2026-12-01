# Troubleshooting

For anyone whose models are missing or whose requests fail, plus the known limitations. Back to the
[README](../README.md).

**No `gateway` rows and no message.** Either nothing is configured (the extension is silent by
design), or pi dropped the extension. Load it explicitly to see the error:
`pi -e ~/.pi/agent/git/github.com/fullsend-ai/pi-inference-gateway --list-models`.

**`[pi-inference-gateway] gateway: model discovery failed (...)`.** The model list could not be
fetched at startup. The reason is in the parentheses: a timeout, `HTTP 401`, or a redirect (never
followed, so your token cannot leak to another origin). Check `INFERENCE_GATEWAY_BASE_URL` and the
key. Add `fallbackModels` or config-added models to keep working while the gateway is down.

**401 on Claude models only.** Your gateway wants Bearer on `/v1/messages`: set
`"authHeader": { "anthropic-messages": "authorization" }`. A 401 on everything else but Claude is
the reverse: `"openai-responses": "x-api-key"` and so on.

**Claude models missing, or a `the Anthropic-format model list failed (...)` warning.** Discovery
also sends an Anthropic-format list request. A 400, 401, 403, 404 or 405 on it is not reported, so a
gateway that wants a different credential header there silently lists no Claude-only models: set
`"authHeader": { "anthropic-messages": "authorization" }` as above. To stop the second request, use
`"discovery": ["openai"]` or `INFERENCE_GATEWAY_DISCOVERY=openai`; see
[Discovery: both list formats](configuration.md#discovery-both-list-formats).

**A 400 naming a request field** (`tools.0.defer_loading`, `tool_stream`, `thinking`, ...). An
inherited pi `compat` flag turned on a feature your gateway or its backend does not accept. Set that
flag to `false` in `models["<id>"].compat`, or drop them all with `"compat": null`.

**`[pi-inference-gateway] <id>: refused — it uses INFERENCE_GATEWAY_...`.** A config-file provider
names an `INFERENCE_GATEWAY_*` credential but points at a different URL than
`INFERENCE_GATEWAY_BASE_URL`. Give it a variable of its own, or fix the URL (see [Security](security.md)).

**`providers.<id>: "baseUrlEnv" names <VAR>, which is unset or empty; skipped`.** The provider takes
its base URL from that variable (see [Sharing the config file](configuration.md#sharing-the-config-file)).
Export it in the shell that starts pi, or set a literal `baseUrl` for this provider in
`inference-gateway.local.json`. When the variable is set but invalid, the warning says so without
printing its value.

**401 on every request with Basic auth.** Check `INFERENCE_GATEWAY_AUTH_HEADER=basic` (or the
per-target `authHeader`), the password variable or file, and the username (default `gateway`).

**404 on a model that is listed.** The gateway serves it on a different path than the one picked.
Set `models["<id>"].api` to the right transport.

**A model works with curl but is not in the list.** The gateway does not list it. Add it with an
`api` (config `models` or `INFERENCE_GATEWAY_EXTRA_MODELS`).

**`Model "<id>" not found for provider "<provider>". Using custom model id.` or `Model "<provider>/<id>" not found. Use --list-models ...` for a model the gateway lists.** pi runs
offline (`--offline` or `PI_OFFLINE`, as sandboxes and CI runners usually do) or with
`INFERENCE_GATEWAY_DISCOVERY_TIMEOUT_MS=0`, so the list is not fetched, and this
`PI_CODING_AGENT_DIR` has no list saved by an interactive refresh. The warning appears only when
the provider offers another model; pi then uses the id with that model's metadata, which may route
it to the wrong API. With no model offered at all, pi fails with the second message. Add the model with its `api`
(config `models` or `INFERENCE_GATEWAY_EXTRA_MODELS`); see
[Sandboxes and CI](configuration.md#sandboxes-and-ci).

**`[pi-inference-gateway] gateway: token file ... is missing or empty`.** The token file configured
by `INFERENCE_GATEWAY_TOKEN_FILE` or `tokenFile` is not there yet; models are not offered until it is.

**`[pi-inference-gateway] gateway: token file <path> read empty or with control characters; no token sent (write it atomically: temp file, then rename)`.**
The file was read while it was being rewritten in place, so that request went out without a token.
The warning appears once per file. Make whatever refreshes the file write a temp file in the same
directory and then rename it over the token file; see the atomic-replace note in the
[token file walkthrough](configuration.md#token-file-walkthrough).

**`No API key found for anthropic`.** You used a bare model id. Use `gateway/<model>`.

**Claude: `400 ... messages.1.output_config: Extra inputs are not permitted`.** pi's catalog marks
Claude as supporting mid-conversation effort changes, which pi sends as an extra effort-only message.
Anthropic's own API accepts it; a gateway whose Claude backend is not Anthropic's own API (for
example a cloud-hosted Claude) may not. Switch it off for that model:
`"models": { "claude-sonnet-5": { "compat": { "supportsMidConvoEffort": false } } }`. Other Claude
flags such as `supportsMidConvoSystemMessages` do not cause this.

**Claude: `400 ... disallowed feature ...` naming structured output or strict tools.** Some cloud
projects restrict partner-model features (structured outputs) by organisation policy, and pi sends
strict tool schemas when the catalog says the model supports them. This is per cloud project, so
set it only where you see it: `"compat": { "supportsStrictTools": false }`.

**Open-weight model on `/v1/messages`: `400 ... thinking.budget_tokens must be less than max_tokens`
on every thinking request.** Older vLLM servers reject every `thinking.type: "enabled"` request this
way (fixed upstream in vllm-project/vllm#58786, vLLM 0.31.0). Until the server is upgraded, set
`"compat": { "forceAdaptiveThinking": true }` on that model.

**`pi -p` hangs in CI or over ssh.** pi waits on an open, non-terminal stdin. Run
`pi -p ... </dev/null`.

**No thinking shown.** Thinking events only appear when the prompt makes the model reason; "say hi"
usually produces none, even on a reasoning model with thinking on.

For agentgateway-specific errors, see
[Troubleshooting agentgateway](gateways/agentgateway.md#troubleshooting-agentgateway).

## Known limitations

- **Gemini tool calls and `extra_content` on `/v1/chat/completions`.** Some gateways
  attach opaque data to each streamed tool call as `extra_content` and need it back on that call in
  the next request; Gemini's `thought_signature` (`extra_content.google.thought_signature`) is the
  one that matters. pi's chat-completions transport drops this field, so before v0.3.0 turn 2 of
  a Gemini tool call was rejected with `400 Function call is missing a thought_signature in
  functionCall parts`. Since v0.3.0 the extension appends the data to the tool-call id
  (`<id>.xc.<base64url>`), which pi stores in the session, and on the next request restores the id
  and puts `extra_content` back on the call. What you may notice:
  - Tool-call ids in the session file and `--mode json` output are longer than the gateway's.
    Chat-completions requests send the gateway's own ids back.
  - When a session switches to another model, or to the same model on another gateway provider, the
    carried data is dropped for every earlier tool call, as pi drops its own `thoughtSignature`. A Gemini model that continues a session with
    another model's tool calls can therefore still get the 400: start a new session to change
    Gemini models.
  - After a model switch, pi may rewrite earlier ids before the extension sees them: other
    transports (Messages, Responses, native Gemini) replace characters and shorten them, and with
    the provider id `openai` chat completions cuts them to 40 characters. Those ids then reach the
    gateway with part of the suffix. Tool calls and their results still pair up.
  - A session recorded before v0.3.0 still holds ids without the data; start a new session for
    Gemini tool calls.
  - It works only when `extra_content` arrives on the same streamed chunk as the tool call's id.
    Praxis sends each Gemini call whole on one chunk.
  - A Gemini `thought_signature` grows with the turn's reasoning, at about 5 bytes per reasoning
    token (about 100 KB after 20,000 reasoning tokens), and the id that carries it is about 1.37
    times that size. An `extra_content` over 1 MiB is not carried: the extension prints
    `tool call "<id>" extra_content is <n> bytes, over the 1048576-byte limit; not carried, so the
    next turn may fail`, and the next turn may get the 400. In v0.3.0 the limit was 64 KiB and
    there was no warning, so a turn that reasoned for more than about 13,000 tokens failed this way
    silently.

  Gateways that carry the signature in the tool-call id themselves, such as
  [agentgateway](gateways/agentgateway.md) (`<id>__thought__<signature>`), send no `extra_content`
  and are passed through unchanged.
  **Alternative (pi 1.6.0 or later):** if the gateway serves Gemini's native API
  (`POST {base}/v1/models/<model>:streamGenerateContent`), route the model there with
  `"models": { "<model>": { "api": "google-generative-ai" } }` (or
  `INFERENCE_GATEWAY_EXTRA_MODELS=<model>=google-generative-ai`). pi's native Gemini transport
  stores and replays the signature. The gateway must allow that route for your key: a `403`
  (for example `model_not_allowed`) there means it does not, even when the same model works on
  chat completions. Older pi refuses the extension's request wrapper on that transport, so the
  model fails with `Custom fetch is not supported by the Google Generative AI adapter` and nothing
  is sent. A `404` on `/v1/publishers/google/models/<model>:streamGenerateContent` means
  `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GENAI_USE_ENTERPRISE` is set in pi's environment: unset
  both. See [Native Gemini route](routing.md#native-gemini-route).
- **Inherited `compat` flags may not suit your gateway** — see
  [Request features (`compat`)](compat.md#request-features-compat).
