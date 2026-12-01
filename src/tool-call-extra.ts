// Carries a tool call's `extra_content` through pi's Chat Completions transport.
//
// Some gateways attach opaque per-call data to each streamed tool call as `extra_content` and need
// it back on that call in the next request. Gemini's `thought_signature`
// (`extra_content.google.thought_signature`) is the case that matters: without it, turn 2 is a 400.
// pi's transport keeps neither the field nor any unknown field, but it does keep the tool-call id
// as received, stores it in the session, and sends it back unchanged on a same-model replay (it
// rewrites ids only on a cross-model replay).
//
// So, on Chat Completions only:
// - **response**: a streamed tool call that carries `extra_content` gets its id rewritten to
//   `<id>.xc.<base64url(JSON)>`, where the JSON holds the `extra_content`, the request's `model` and
//   the pi provider id of this gateway;
// - **request**: every id with that suffix is restored to `<id>`. When the request is for the same
//   model on the same gateway, the carried object is put back as that tool call's `extra_content`;
//   otherwise it is dropped, the way pi drops a `thoughtSignature` on a cross-model replay, so one
//   gateway's data never reaches another. Tool results get the plain id either way.
//
// Nothing in here knows what is inside `extra_content`. A UTF-8 stream with no `extra_content` is
// passed through byte for byte, and a request with no suffixed id is sent unchanged, so gateways
// that carry the data some other way (agentgateway's `<id>__thought__<sig>`) are not touched.
//
// Not carried (the call passes through as received):
// - `extra_content` on a later chunk than the id, because pi takes a tool call's id from the first
//   chunk that has one. A Praxis capture (`PRAXIS_GEMINI_TOOL_CALL_SSE` in the test fixtures) has
//   the whole call, id and `extra_content`, on one chunk;
// - a `data:` payload split over several `data:` lines, which no chat-completions gateway sends;
// - a stream framed with bare CR line endings (lines are split on LF; CRLF is handled), which no
//   chat-completions gateway sends;
// - an `extra_content` larger than `LIMITS.maxToolCallExtraBytes`, which is reported through the
//   `warn` callback (id, size and limit only, never the payload);
// - after a cross-model replay, an id pi rewrote (another transport, or provider id `openai`, which
//   cuts ids to 40 characters): its suffix no longer decodes, so it is sent as it is.

import type { FetchFunction } from "@earendil-works/pi-ai";
import { LIMITS } from "./discovery.ts";

/** `.` is outside the base64url alphabet, so the last `.xc.` always starts the suffix. */
export const EXTRA_MARKER = ".xc.";

/**
 * What the suffix carries: the `extra_content` (`x`), and the model (`m`) and pi provider id (`p`)
 * of the request that returned it.
 */
export interface CarriedExtra {
  extra: Record<string, unknown>;
  model?: string;
  provider?: string;
}

/** Where a request goes: its body `model` and the pi provider id of the gateway. */
export interface ExtraOrigin {
  model?: string;
  provider?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function encodeToolCallId(id: string, { extra, model, provider }: CarriedExtra): string {
  const payload = { ...(model === undefined ? {} : { m: model }), ...(provider === undefined ? {} : { p: provider }), x: extra };
  return `${id}${EXTRA_MARKER}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

/** The original id and what it carries, or undefined when the id has no valid suffix. */
export function decodeToolCallId(id: string): ({ id: string } & CarriedExtra) | undefined {
  const at = id.lastIndexOf(EXTRA_MARKER);
  if (at <= 0) return undefined;
  const encoded = id.slice(at + EXTRA_MARKER.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isPlainObject(payload) || !isPlainObject(payload.x)) return undefined;
  if (payload.m !== undefined && typeof payload.m !== "string") return undefined;
  if (payload.p !== undefined && typeof payload.p !== "string") return undefined;
  return {
    id: id.slice(0, at),
    extra: payload.x,
    ...(payload.m === undefined ? {} : { model: payload.m }),
    ...(payload.p === undefined ? {} : { provider: payload.p }),
  };
}

// --- request ------------------------------------------------------------------------------------

/**
 * A Chat Completions request body with every suffixed id restored and its `extra_content` put back
 * (same model and gateway only: both must be recorded and match), or undefined when nothing changed
 * (the caller then sends the original body).
 */
export function restoreRequestBody(body: string, provider?: string): string | undefined {
  if (!body.includes(EXTRA_MARKER)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.messages)) return undefined;
  const requestModel = typeof parsed.model === "string" ? parsed.model : undefined;
  let changed = false;
  for (const message of parsed.messages) {
    if (!isPlainObject(message)) continue;
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!isPlainObject(call) || typeof call.id !== "string") continue;
        const decoded = decodeToolCallId(call.id);
        if (!decoded) continue;
        call.id = decoded.id;
        changed = true;
        if (decoded.model === undefined || decoded.model !== requestModel || decoded.provider !== provider) continue;
        // A value pi (or a future pi) already sends wins over the carried one, key by key.
        call.extra_content = isPlainObject(call.extra_content) ? { ...decoded.extra, ...call.extra_content } : decoded.extra;
      }
    }
    if (typeof message.tool_call_id === "string") {
      const decoded = decodeToolCallId(message.tool_call_id);
      if (decoded) {
        message.tool_call_id = decoded.id;
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(parsed) : undefined;
}

// --- response -----------------------------------------------------------------------------------

/** A wire id for a log line: quoted, cut to 64 characters, everything outside printable ASCII escaped. */
function printableId(id: string): string {
  return JSON.stringify(id.slice(0, 64)).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * One SSE `data:` payload with tool-call ids rewritten, or undefined when it needs no change.
 * `origin` is recorded so the next request can tell a cross-model or cross-gateway replay. `warn`
 * is called once for each tool call left uncarried because its `extra_content` is over the limit.
 */
export function rewriteChunk(data: string, origin: ExtraOrigin = {}, warn?: (message: string) => void): string | undefined {
  if (!data.includes("extra_content")) return undefined;
  let chunk: unknown;
  try {
    chunk = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isPlainObject(chunk) || !Array.isArray(chunk.choices)) return undefined;
  let changed = false;
  for (const choice of chunk.choices) {
    const calls = isPlainObject(choice) && isPlainObject(choice.delta) ? choice.delta.tool_calls : undefined;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (!isPlainObject(call) || typeof call.id !== "string" || call.id === "" || !isPlainObject(call.extra_content)) continue;
      if (decodeToolCallId(call.id)) continue; // already carried (a replayed or re-sent id)
      let size: number;
      try {
        size = Buffer.byteLength(JSON.stringify(call.extra_content), "utf8");
      } catch {
        continue; // not serialisable: pass the call through as received
      }
      if (size > LIMITS.maxToolCallExtraBytes) {
        warn?.(
          `tool call ${printableId(call.id)} extra_content is ${size} bytes, over the ` +
            `${LIMITS.maxToolCallExtraBytes}-byte limit; not carried, so the next turn may fail`,
        );
        continue;
      }
      call.id = encodeToolCallId(call.id, { extra: call.extra_content, ...origin });
      changed = true;
    }
  }
  if (!changed) return undefined;
  try {
    return JSON.stringify(chunk);
  } catch {
    return undefined;
  }
}

/**
 * Rewrites the `data:` lines of an SSE stream with {@link rewriteChunk}. Lines are split on `\n`
 * (an optional trailing `\r` is kept); every other line and every unchanged `data:` line is passed
 * through exactly as received. `warn` is passed to {@link rewriteChunk}.
 */
export function rewriteSseStream(
  body: ReadableStream<Uint8Array>,
  origin: ExtraOrigin = {},
  warn?: (message: string) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const rewriteLine = (line: string): string => {
    const cr = line.endsWith("\r") ? "\r" : "";
    const content = cr ? line.slice(0, -1) : line;
    if (!content.startsWith("data:")) return line;
    const rewritten = rewriteChunk(content.slice(5).trimStart(), origin, warn);
    return rewritten === undefined ? line : `data: ${rewritten}${cr}`;
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        pending += decoder.decode(bytes, { stream: true });
        const end = pending.lastIndexOf("\n");
        if (end < 0) return;
        const complete = pending.slice(0, end + 1);
        pending = pending.slice(end + 1);
        controller.enqueue(encoder.encode(complete.split("\n").map(rewriteLine).join("\n")));
      },
      flush(controller) {
        pending += decoder.decode();
        if (pending) controller.enqueue(encoder.encode(rewriteLine(pending)));
      },
    }),
  );
}

// --- fetch --------------------------------------------------------------------------------------

function requestPath(input: Parameters<FetchFunction>[0]): string {
  const raw = input instanceof Request ? input.url : String(input);
  try {
    return new URL(raw).pathname;
  } catch {
    return raw;
  }
}

function bodyModel(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return isPlainObject(parsed) && typeof parsed.model === "string" ? parsed.model : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Wraps a fetch so Chat Completions requests and streamed responses carry `extra_content` (see the
 * module comment). `provider` is this gateway's pi provider id; `warn` reports a tool call whose
 * `extra_content` is too large to carry. Any other path, a non-string body, and a non-SSE response
 * are left alone.
 */
export function withToolCallExtra(inner: FetchFunction, provider: string, warn?: (message: string) => void): FetchFunction {
  return async (input, init) => {
    if (!requestPath(input).endsWith("/chat/completions") || typeof init?.body !== "string") return inner(input, init);
    const restored = restoreRequestBody(init.body, provider);
    const response = await inner(input, restored === undefined ? init : { ...init, body: restored });
    const type = response.headers.get("content-type") ?? "";
    if (!response.body || !type.includes("text/event-stream")) return response;
    const headers = new Headers(response.headers);
    headers.delete("content-length"); // a rewritten id changes the length
    return new Response(rewriteSseStream(response.body, { model: bodyModel(init.body), provider }, warn), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}
