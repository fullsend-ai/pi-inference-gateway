# Praxis

For anyone pointing the extension at a Praxis deployment. Back to the [README](../../README.md).

[Praxis](https://github.com/praxis-proxy/praxis) (its AI gateway lives in `praxis-proxy/ai`) is the
main gateway this extension is built for. Praxis's own documented clients are each pinned to one
API: Codex to Responses, Claude Code to Messages, OpenCode to Chat Completions. Through this
extension, one pi provider reaches all three. The walkthrough below runs against the mock gateway in
this repo, started in its Praxis-style Basic mode; swap the base URL for your deployment's.

## Pick your auth setup

Praxis lets each deployment choose client auth. Both common setups work:

- **Basic (the documented setup).** Clients send `Authorization: Basic base64(<user>:<password>)`
  (default user `gateway`), and Praxis injects the backend token itself:

  ```bash
  export INFERENCE_GATEWAY_AUTH_HEADER=basic
  export INFERENCE_GATEWAY_BASIC_PASSWORD=...          # or INFERENCE_GATEWAY_BASIC_PASSWORD_FILE
  # export INFERENCE_GATEWAY_BASIC_USER=gateway        # only if your deployment changed it
  ```

- **Per-API keys.** Some deployments want `x-api-key` on `/v1/messages` and `Bearer` elsewhere.
  That is the default, so only the key is needed:

  ```bash
  export INFERENCE_GATEWAY_API_KEY=...
  ```

## Name the provider `praxis`

The package and the default provider id stay generic (`gateway`). Locally you can call it what you
like:

```bash
export INFERENCE_GATEWAY_PROVIDER_ID=praxis      # model specs become praxis/<model>, e.g. praxis/claude-sonnet-5-5
```

## Add the models `/v1/models` does not list

Praxis answers `GET /v1/models` from the deployment's `model_catalog` filters, one per API dialect.
An OpenAI-format request (Bearer) gets the OpenAI-format catalog, and an Anthropic-format request
(the Messages auth plus `anthropic-version`) gets the Anthropic-format catalog. The extension sends
both requests and merges the lists; see
[Discovery: both list formats](../configuration.md#discovery-both-list-formats). Models only on the
Anthropic-format list go to Messages. When a list leaves out models that work, that is a gap in the
deployment's catalog configuration, not part of Praxis's design. Until the catalog is fixed, add the
missing models in `~/.pi/agent/inference-gateway.json` with the API each one is served on: Claude on
Messages, GPT on Responses, Gemini and open-weight models on Chat Completions. Ids are sent to Praxis
verbatim, `vendor/org/model` included.

## Walkthrough (pi 1.0.2, mock gateway in Basic mode)

```bash
node scripts/mock-gateway.mjs 47812 --auth basic &      # requires Basic gateway:test-pass everywhere
export PI_CODING_AGENT_DIR=$(mktemp -d)                 # keep your real ~/.pi untouched
export INFERENCE_GATEWAY_BASE_URL=http://127.0.0.1:47812
export INFERENCE_GATEWAY_PROVIDER_ID=praxis
export INFERENCE_GATEWAY_AUTH_HEADER=basic
export INFERENCE_GATEWAY_BASIC_PASSWORD=test-pass                # gitleaks:allow (mock password)
cat > "$PI_CODING_AGENT_DIR/inference-gateway.json" <<'EOF'
{ "providers": { "praxis": { "baseUrl": "http://127.0.0.1:47812",
  "models": { "gpt-6-luna": { "api": "openai-responses" },
              "oss/zai-org/glm-5-3": { "api": "openai-completions" } } } } }
EOF
```

```console
$ pi -ne -e . --list-models | grep -E '^(provider|praxis)'
provider  model                     context  max-out  thinking  images
praxis    claude-sonnet-5           1M       128K     yes       yes
praxis    gemini-3.5-flash          1.0M     65.5K    yes       yes
praxis    gpt-6-luna                272K     128K     yes       yes
praxis    oss/zai-org/glm-5-3       1M       131.1K   yes       no
$ pi -ne -e . --no-session -p --model praxis/claude-sonnet-5 "say hi"
hi from /v1/messages as claude-sonnet-5
$ pi -ne -e . --no-session -p --model praxis/gemini-3.5-flash "say hi"
hi from /v1/chat/completions as gemini-3.5-flash
$ pi -ne -e . --no-session -p --model praxis/gpt-6-luna "say hi"
hi from /v1/responses as gpt-6-luna
$ pi -ne -e . --no-session -p --model praxis/oss/zai-org/glm-5-3 "say hi"
hi from /v1/chat/completions as oss/zai-org/glm-5-3
```

The mock has one catalog per dialect. Its OpenAI-format list has only `gemini-3.5-flash`
(`owned_by: "vertex"`), and its Anthropic-format list has only `claude-sonnet-5`. The other two
models come from the config file. Its request log shows `authorization(Basic)` on every path,
including both `/v1/models` requests. The same run passes on pi 0.99.2, and
in the per-API mode (`node scripts/mock-gateway.mjs 47811`, `INFERENCE_GATEWAY_API_KEY=test-token`).

## Known limits with Praxis

- Gemini tool calls on `/v1/chat/completions` need v0.3.1 or later. Praxis returns Gemini's
  `thought_signature` as `extra_content` on each tool call, which pi drops; the extension carries
  it in the tool-call id instead (see [Known limitations](../troubleshooting.md#known-limitations)).
  Before v0.3.0, turn 2 fails with `400 Function call is missing a thought_signature in
  functionCall parts`. v0.3.0 fails the same way after a turn that reasons for more than about
  13,000 tokens.
  Praxis also serves Gemini's native API (`/v1/models/<model>:generateContent` and
  `:streamGenerateContent`), and pi's native Gemini transport replays the signature there. As an
  alternative on pi 1.6.0 or later, route each Gemini model to it:

  ```json
  "models": { "gemini-4-neon": { "api": "google-generative-ai" } }
  ```

  It authenticates with Bearer, which Praxis accepts on that route (`x-goog-api-key` alone gets
  `401 missing API key`); with the Basic setup, add `"authHeader": "basic"` as for the other paths.
  The deployment must allow the native route for your key. Otherwise it answers
  `403 model_not_allowed` there even when the same model works on chat completions. See
  [Native Gemini route](../routing.md#native-gemini-route).
- Models inherit pi's catalog `compat` flags; if Praxis or its backend rejects a request field, turn
  the flag off per model ([Request features (`compat`)](../compat.md#request-features-compat)).
