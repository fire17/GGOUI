# APIPlan × OpenUI Lang — one-shot server-side generation

A small, **dependency-free** Node module + CLI that asks any model behind an
OpenAI-compatible **APIPlan** gateway to produce OpenUI Lang in one shot: one prompt,
one non-streaming request, one OpenUI Lang program back. There's no chat harness,
no conversation history and no React runtime. Render the output with any OpenUI
renderer, or store it for later.

- Node ≥ 18 (uses built-in `fetch`, `node:test`, `node:util.parseArgs`). Nothing to install.
- **Server-side only.** The API key is read from the server environment. Never import
  this module into a browser bundle.

## Files

| Path | Purpose |
| --- | --- |
| `apiplan.mjs` | Library: `generateOpenUI`, `listModels`, `resolveConfig`, `ApiPlanError`, `stripCodeFence`, `loadDefaultSystemPrompt` |
| `cli.mjs` | CLI demo |
| `prompts/openui-default-library.txt` | Default system/library prompt, vendored verbatim from upstream `benchmarks/system-prompt.txt` (see Attribution) |
| `examples/dashboard.openui` | Offline OpenUI Lang sample that follows that grammar (`cli.mjs --example`) |
| `test/apiplan.test.mjs` | Offline tests that run against a local mock HTTP server on 127.0.0.1 |
| `.env.example` | Placeholder config. Copy it to `.env` and never commit real values |

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `APIPLAN_BASE_URL` | **yes** | API base **ending in `/v1`**, e.g. `http://localhost:8080/v1`. **There is no default endpoint.** If it is unset, calls fail with `CONFIG`. |
| `APIPLAN_API_KEY` | no | Sent as `Authorization: Bearer <key>` when set. Never logged or printed. |
| `APIPLAN_MODEL` | no | Default model id when none is passed explicitly. |

Explicit options (`baseUrl`, `apiKey`, `model`) always override the environment.

**Base URL rules.** These match `templates/openui-self-hosted/src/lib/provider.ts`, so one
`.env` serves both:
- `https://` is required. Plain `http://` is allowed only on loopback (`localhost`, `127.0.0.1`, `[::1]`).
- No userinfo (`user:pw@`), no query string and no fragment. Credentials belong in `APIPLAN_API_KEY`.
- The recommended form ends in `/v1`. A bare origin is tolerated here, and `/v1` is appended, but
  the UI template requires `/v1`, so always write it.
- A violation fails with `CONFIG` before any request is sent. Error messages never echo the URL.

## Model discovery

```sh
export APIPLAN_BASE_URL=http://localhost:8080/v1
export APIPLAN_API_KEY=...            # server-side secret
node integrations/apiplan/cli.mjs --list-models
```

This calls `GET {base}/models` and prints the sorted, de-duplicated `data[].id` values.
Choose one and pass it as `--model`. Models aren't hard-coded anywhere.

## CLI

```sh
node integrations/apiplan/cli.mjs --model <id> "A Q4 revenue dashboard with a grouped bar chart"
node integrations/apiplan/cli.mjs --model <id> --json "A contact form"     # {text, raw, model, finishReason, usage, id}
node integrations/apiplan/cli.mjs --model <id> --system ./my-library-prompt.txt "..."
node integrations/apiplan/cli.mjs --example                               # offline sample, makes no request
```

Options: `--model/-m`, `--system/-s <file>`, `--temperature <n>`, `--max-tokens <n>`,
`--timeout <ms>` (default 60000), `--json`, `--list-models`, `--example`, `--help`.
Exit codes: `0` ok · `1` request/HTTP/response error · `2` usage/config error.

## Library

```js
import { generateOpenUI, listModels } from "./integrations/apiplan/apiplan.mjs";

const models = await listModels();                    // uses APIPLAN_BASE_URL / APIPLAN_API_KEY
const { text, model, usage } = await generateOpenUI({
  prompt: "A signup form with name and email",
  model: models[0],                                   // or set APIPLAN_MODEL
  // systemPrompt: myLibrary.prompt(),                // optional; defaults to the bundled prompt
});
console.log(text);                                    // OpenUI Lang, e.g. "root = Stack([...])\n..."
```

If you use `@openuidev/react-lang` / `react-ui`, pass your own library's generated prompt
as `systemPrompt` (for example `openuiLibrary.prompt(openuiPromptOptions)`), so the model
targets exactly the components your renderer registers.

## Contract (what the tests pin)

**Request: generation.** `POST {base}/chat/completions` (`{base}` is the API base ending in `/v1`)
- headers: `content-type: application/json`, `accept: application/json`,
  `authorization: Bearer <APIPLAN_API_KEY>` (only when a key is set)
- body (exact):
  ```json
  { "model": "<id>",
    "messages": [ {"role":"system","content":"<system prompt>"},
                  {"role":"user","content":"<prompt>"} ],
    "stream": false }
  ```
  plus `temperature` / `max_tokens` only when given.

**Request: discovery.** `GET {base}/models`. It expects `{ "data": [ {"id": "..."} ] }`;
a bare array is also accepted.

**Response.** `choices[0].message.content` is a string, or an array of `{text}` parts.
A single wrapping code fence is stripped. `generateOpenUI` resolves to:
`{ text, raw, model, finishReason, usage, id }`. `model` falls back to the requested
id when the response omits it.

**Errors.** Every error is thrown as `ApiPlanError` with a `.code`:

| code | when |
| --- | --- |
| `CONFIG` | missing or invalid base URL, missing model, empty prompt (no request is sent) |
| `HTTP` | non-2xx. Has `.status`. The message is fixed text (`APIPlan HTTP 401: unauthorized — check APIPLAN_API_KEY.`). The raw upstream body is only on `.body`, for server-side logs |
| `REDIRECT` | the endpoint answered 3xx. Redirects are **never followed**, so the bearer token can't be forwarded |
| `TIMEOUT` | the whole exchange (connect, headers and **full body read**) took longer than `timeoutMs` |
| `ABORTED` | `signal` was aborted. An already-aborted signal fails before any request is sent |
| `NETWORK` | connection failed. The message is generic and never includes the URL |
| `BAD_RESPONSE` | 2xx that isn't JSON, or has an unexpected shape |
| `EMPTY_OUTPUT` | model returned blank content |

## Tests (offline)

```sh
node --test integrations/apiplan/test/apiplan.test.mjs
```

The tests run against a mock HTTP server bound to `127.0.0.1` on an ephemeral port.
They cover request shape, auth header present/absent, model selection precedence,
discovery, every error code, URL policy (https/loopback, userinfo, query, fragment), no-redirect,
body-read timeout, pre-aborted and mid-flight cancellation, no URL/token/upstream text in
messages, fence stripping, an injectable `fetch`, and the CLI end to end. They make no outbound calls.

## Security notes

- Keep `APIPLAN_API_KEY` in the server environment or a secret manager. Don't commit it,
  and don't expose it to clients.
- No error message contains the base URL, the key, or upstream response text, so remote
  servers can't inject text into your logs or terminal. The CLI prints `error.message` only.
  If you need the upstream detail, read `err.body` in trusted server-side logging.
- Redirects are refused, not followed (`redirect: "manual"`).
- Treat model output as untrusted input to your renderer. Before you render it, validate
  it against your component library with the OpenUI parser.

## Attribution

`prompts/openui-default-library.txt` is copied verbatim from `benchmarks/system-prompt.txt`
in the upstream OpenUI repository (commit `2d9a646`). That repository is © Thesys Inc. and
licensed under the MIT License (see the repository root `LICENSE`).
`examples/dashboard.openui` is derived from that prompt's grammar and examples. The rest of
this directory is new code contributed under the same MIT License.
