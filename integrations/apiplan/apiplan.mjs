// APIPlan × OpenUI Lang — standalone, dependency-free, server-side one-shot generation.
//
// Talks to an OpenAI-compatible APIPlan gateway:
//   GET  {base}/models            → model discovery      ({base} = API base ending in /v1)
//   POST {base}/chat/completions  → one-shot generation (non-streaming)
//
// Config is EXPLICIT: there is no built-in default endpoint. Pass `baseUrl`/`apiKey`
// or set APIPLAN_BASE_URL / APIPLAN_API_KEY in the server environment.
// The API key must stay server-side — never ship this module to a browser bundle.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SYSTEM_PROMPT_PATH = join(HERE, "prompts", "openui-default-library.txt");
export const DEFAULT_TIMEOUT_MS = 60_000;

export class ApiPlanError extends Error {
  /**
   * @param {string} message
   * @param {{ code: string, status?: number, body?: unknown, cause?: unknown }} info
   */
  constructor(message, { code, status, body, cause } = { code: "UNKNOWN" }) {
    super(message, cause ? { cause } : undefined);
    this.name = "ApiPlanError";
    this.code = code; // CONFIG | HTTP | REDIRECT | TIMEOUT | ABORTED | NETWORK | BAD_RESPONSE | EMPTY_OUTPUT
    this.status = status; // HTTP status, when code === "HTTP"
    this.body = body; // parsed (or raw text) error body, when available
  }
}

/** Load the bundled OpenUI default-library system prompt. */
export function loadDefaultSystemPrompt() {
  return readFileSync(DEFAULT_SYSTEM_PROMPT_PATH, "utf8");
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Resolve config from explicit options first, then env. Never invents an endpoint.
 *
 * Base URL rules (identical to templates/openui-self-hosted/src/lib/provider.ts, so one
 * .env serves both): https only, except plain http on loopback (localhost / 127.0.0.1 /
 * [::1]); no userinfo, query or fragment. Recommended form ends in /v1
 * (e.g. http://localhost:8080/v1); a bare origin is also accepted and /v1 is appended.
 * Error messages never echo the URL.
 *
 * @param {{ baseUrl?: string, apiKey?: string, model?: string }} [opts]
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ baseUrl: string, apiKey?: string, model?: string }}  baseUrl is the API base ending in /v1
 */
export function resolveConfig(opts = {}, env = process.env) {
  const rawBase = opts.baseUrl ?? env.APIPLAN_BASE_URL;
  if (!rawBase || !String(rawBase).trim()) {
    throw new ApiPlanError(
      "APIPlan base URL is not configured: pass baseUrl or set APIPLAN_BASE_URL (no default endpoint is assumed).",
      { code: "CONFIG" },
    );
  }
  let url;
  try {
    url = new URL(String(rawBase).trim());
  } catch {
    throw new ApiPlanError("APIPLAN_BASE_URL is not a valid URL.", { code: "CONFIG" });
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
    throw new ApiPlanError("APIPLAN_BASE_URL must use https (plain http is allowed only on loopback).", { code: "CONFIG" });
  }
  if (url.username || url.password) {
    throw new ApiPlanError("APIPLAN_BASE_URL must not contain credentials; use APIPLAN_API_KEY.", { code: "CONFIG" });
  }
  if (url.search || url.hash || String(rawBase).includes("?") || String(rawBase).includes("#")) {
    throw new ApiPlanError("APIPLAN_BASE_URL must not contain a query string or fragment.", { code: "CONFIG" });
  }
  let path = url.pathname.replace(/\/+$/, "");
  if (!/\/v1$/.test(path)) path += "/v1";
  const baseUrl = url.origin + path;
  const apiKey = (opts.apiKey ?? env.APIPLAN_API_KEY ?? "").trim();
  const model = (opts.model ?? env.APIPLAN_MODEL ?? "").trim();
  return { baseUrl, apiKey: apiKey || undefined, model: model || undefined };
}

const STATUS_HINT = {
  400: "bad request",
  401: "unauthorized — check APIPLAN_API_KEY",
  403: "forbidden — key lacks access to this model/endpoint",
  404: "not found — check the base URL and model id (see --list-models)",
  408: "upstream timeout",
  413: "request too large",
  429: "rate limited — retry later",
};
const statusHint = (s) => STATUS_HINT[s] ?? (s >= 500 ? "upstream server error" : "request rejected");

async function request(cfg, path, { method = "GET", body, fetchImpl, timeoutMs, signal } = {}) {
  const f = fetchImpl ?? globalThis.fetch;
  if (typeof f !== "function") {
    throw new ApiPlanError("No fetch implementation available (Node >= 18 required).", { code: "CONFIG" });
  }
  if (signal?.aborted) {
    throw new ApiPlanError("APIPlan request was cancelled before it started.", { code: "ABORTED" });
  }
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  const limit = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctrl = new AbortController();
  let timedOut = false;
  // One timer spans connect + headers + full body read.
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, limit);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  const classify = (cause) => {
    if (timedOut) return new ApiPlanError(`APIPlan request timed out after ${limit} ms.`, { code: "TIMEOUT", cause });
    if (signal?.aborted) return new ApiPlanError("APIPlan request was cancelled.", { code: "ABORTED", cause });
    // Deliberately generic: underlying messages can contain the URL.
    return new ApiPlanError("APIPlan request failed (network error).", { code: "NETWORK", cause });
  };

  let res;
  let text;
  try {
    try {
      res = await f(cfg.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
        redirect: "manual",
      });
    } catch (cause) {
      throw classify(cause);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      // Never follow: a redirect could forward the bearer token elsewhere.
      throw new ApiPlanError(`APIPlan endpoint answered with a redirect (HTTP ${res.status || "3xx"}); redirects are not followed. Point APIPLAN_BASE_URL at the final API base.`, {
        code: "REDIRECT",
        status: res.status || undefined,
      });
    }
    try {
      text = await res.text();
    } catch (cause) {
      throw classify(cause);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    // Message is fixed text; the raw upstream body is available on .body for server-side logs only.
    throw new ApiPlanError(`APIPlan HTTP ${res.status}: ${statusHint(res.status)}.`, {
      code: "HTTP",
      status: res.status,
      body: json ?? text,
    });
  }
  if (json === undefined) {
    throw new ApiPlanError("APIPlan returned a non-JSON response.", { code: "BAD_RESPONSE", body: text });
  }
  return json;
}

/**
 * Discover models via GET {base}/models (base ends in /v1). Returns model ids (sorted, de-duplicated).
 * @param {{ baseUrl?: string, apiKey?: string, fetch?: typeof fetch, timeoutMs?: number, signal?: AbortSignal, env?: object }} [opts]
 * @returns {Promise<string[]>}
 */
export async function listModels(opts = {}) {
  const cfg = resolveConfig(opts, opts.env);
  const json = await request(cfg, "/models", { fetchImpl: opts.fetch, timeoutMs: opts.timeoutMs, signal: opts.signal });
  const data = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : null;
  if (!data) throw new ApiPlanError("Unexpected /v1/models shape (expected { data: [...] })", { code: "BAD_RESPONSE", body: json });
  const ids = data.map((m) => (typeof m === "string" ? m : m?.id)).filter((id) => typeof id === "string" && id);
  return [...new Set(ids)].sort();
}

/** Strip a single wrapping ``` fence (models sometimes add one despite instructions). */
export function stripCodeFence(text) {
  const m = /^\s*```[\w-]*\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return (m ? m[1] : text).trim();
}

/**
 * One-shot OpenUI Lang generation — no chat harness, no history, no streaming.
 *
 * @param {object} opts
 * @param {string} opts.prompt          User request (what UI to build).
 * @param {string} [opts.model]         Model id (else APIPLAN_MODEL). Required one way or the other.
 * @param {string} [opts.systemPrompt]  System/library prompt. Defaults to the bundled OpenUI default-library prompt.
 * @param {string} [opts.baseUrl]       Else APIPLAN_BASE_URL. Required; recommended form ends in /v1.
 * @param {string} [opts.apiKey]        Else APIPLAN_API_KEY. Sent as Bearer token if present.
 * @param {number} [opts.temperature]   Passed through if set.
 * @param {number} [opts.maxTokens]     Passed as max_tokens if set.
 * @param {number} [opts.timeoutMs]     Default 60000.
 * @param {AbortSignal} [opts.signal]  Cancellation; an already-aborted signal fails fast with ABORTED (no request).
 * @param {typeof fetch} [opts.fetch]   Injectable fetch (tests).
 * @param {object} [opts.env]           Env override (tests); defaults to process.env.
 * @returns {Promise<{ text: string, raw: string, model: string, finishReason: string|null, usage: object|null, id: string|null }>}
 */
export async function generateOpenUI(opts) {
  if (!opts || typeof opts.prompt !== "string" || !opts.prompt.trim()) {
    throw new ApiPlanError("prompt is required (non-empty string)", { code: "CONFIG" });
  }
  const cfg = resolveConfig(opts, opts.env);
  if (!cfg.model) {
    throw new ApiPlanError("model is required: pass model or set APIPLAN_MODEL (discover ids via listModels / GET /v1/models)", {
      code: "CONFIG",
    });
  }
  const systemPrompt = opts.systemPrompt ?? loadDefaultSystemPrompt();

  const body = {
    model: cfg.model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: opts.prompt },
    ],
    stream: false,
  };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;

  const json = await request(cfg, "/chat/completions", {
    method: "POST",
    body,
    fetchImpl: opts.fetch,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });

  const choice = json?.choices?.[0];
  const content = choice?.message?.content;
  const raw = typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => p?.text ?? "").join("") : null;
  if (raw === null) {
    throw new ApiPlanError("Unexpected chat completion shape (no choices[0].message.content)", { code: "BAD_RESPONSE", body: json });
  }
  const text = stripCodeFence(raw);
  if (!text) throw new ApiPlanError("Model returned empty output", { code: "EMPTY_OUTPUT", body: json });

  return {
    text,
    raw,
    model: typeof json.model === "string" ? json.model : cfg.model,
    finishReason: choice?.finish_reason ?? null,
    usage: json.usage ?? null,
    id: json.id ?? null,
  };
}
