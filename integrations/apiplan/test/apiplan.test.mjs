// Offline tests: a real local HTTP mock server on 127.0.0.1 (ephemeral port).
// No outbound network. Run: node --test integrations/apiplan/test/apiplan.test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ApiPlanError,
  generateOpenUI,
  listModels,
  loadDefaultSystemPrompt,
  resolveConfig,
  stripCodeFence,
} from "../apiplan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");

const SAMPLE = [
  'root = Stack([title, form])',
  'title = TextContent("Sign up", "large-heavy")',
  'form = Form("signup", [nameField], actions)',
  'nameField = FormControl("Name", Input("name", "Your name", "text", ["required"]))',
  'actions = Buttons([submitBtn], "row")',
  'submitBtn = Button("Submit", "submit:signup", "primary")',
].join("\n");

let server;
let base;
let requests = [];
let handler;

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const rec = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined };
      requests.push(rec);
      handler(req, res, rec);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  requests = [];
  handler = defaultHandler;
});

function defaultHandler(req, res, rec) {
  if (req.method === "GET" && req.url === "/v1/models") {
    return json(res, 200, {
      object: "list",
      data: [{ id: "model-b", object: "model" }, { id: "model-a", object: "model" }, { id: "model-a" }],
    });
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    return json(res, 200, {
      id: "cmpl-1",
      model: rec.body.model,
      choices: [{ index: 0, message: { role: "assistant", content: SAMPLE }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    });
  }
  json(res, 404, { error: { message: "not found" } });
}

const env = () => ({ APIPLAN_BASE_URL: base + "/v1", APIPLAN_API_KEY: "test-key" });

describe("config", () => {
  test("no base URL → CONFIG error (no default endpoint)", () => {
    assert.throws(() => resolveConfig({}, {}), (e) => e instanceof ApiPlanError && e.code === "CONFIG");
  });
  test("invalid URL rejected without echoing it", () => {
    assert.throws(() => resolveConfig({ baseUrl: "not a url SECRETPATH" }, {}), (e) => {
      assert.equal(e.code, "CONFIG");
      assert.doesNotMatch(e.message, /SECRETPATH/);
      return true;
    });
  });
  test("https required except loopback http", () => {
    for (const bad of ["http://example.test/v1", "http://10.0.0.5/v1", "ftp://localhost/v1", "ws://localhost/v1"]) {
      assert.throws(() => resolveConfig({ baseUrl: bad }, {}), (e) => {
        assert.equal(e.code, "CONFIG");
        assert.doesNotMatch(e.message, /example\.test|10\.0\.0\.5/);
        return true;
      }, bad);
    }
    for (const ok of ["https://gw.example.test/v1", "http://localhost:8080/v1", "http://127.0.0.1:8080/v1", "http://[::1]:8080/v1"]) {
      assert.doesNotThrow(() => resolveConfig({ baseUrl: ok }, {}), ok);
    }
  });
  test("rejects userinfo, query, fragment (message never echoes them)", () => {
    for (const bad of [
      "https://user:pw-SECRET@localhost/v1",
      "https://tok-SECRET@localhost/v1",
      "http://localhost:8080/v1?key=SECRET",
      "http://localhost:8080/v1#SECRET",
      "http://localhost:8080/v1?",
      "http://localhost:8080/v1#",
    ]) {
      assert.throws(() => resolveConfig({ baseUrl: bad }, {}), (e) => {
        assert.equal(e.code, "CONFIG");
        assert.doesNotMatch(e.message, /SECRET/);
        return true;
      }, bad);
    }
  });
  test("API base normalised to end in /v1 (recommended form kept as-is)", () => {
    assert.equal(resolveConfig({ baseUrl: "http://localhost:8080/v1" }, {}).baseUrl, "http://localhost:8080/v1");
    assert.equal(resolveConfig({ baseUrl: "http://localhost:8080/v1/" }, {}).baseUrl, "http://localhost:8080/v1");
    assert.equal(resolveConfig({ baseUrl: "http://localhost:8080/" }, {}).baseUrl, "http://localhost:8080/v1");
    assert.equal(resolveConfig({ baseUrl: "http://localhost:8080/gw/v1" }, {}).baseUrl, "http://localhost:8080/gw/v1");
    assert.equal(resolveConfig({ baseUrl: "https://gw.example.test/v1" }, {}).baseUrl, "https://gw.example.test/v1");
  });
  test("explicit options override env", () => {
    const c = resolveConfig({ baseUrl: "http://localhost:1/v1", apiKey: "k2", model: "m2" }, {
      APIPLAN_BASE_URL: "http://localhost:2",
      APIPLAN_API_KEY: "k1",
      APIPLAN_MODEL: "m1",
    });
    assert.deepEqual(c, { baseUrl: "http://localhost:1/v1", apiKey: "k2", model: "m2" });
  });
});

describe("listModels", () => {
  test("GET /v1/models with bearer auth; sorted, de-duplicated ids", async () => {
    const ids = await listModels({ env: env() });
    assert.deepEqual(ids, ["model-a", "model-b"]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "GET");
    assert.equal(requests[0].url, "/v1/models");
    assert.equal(requests[0].headers.authorization, "Bearer test-key");
  });
  test("no API key → no Authorization header", async () => {
    await listModels({ env: { APIPLAN_BASE_URL: base + "/v1" } });
    assert.equal(requests[0].headers.authorization, undefined);
  });
  test("bad shape → BAD_RESPONSE", async () => {
    handler = (req, res) => json(res, 200, { nope: true });
    await assert.rejects(listModels({ env: env() }), { code: "BAD_RESPONSE" });
  });
});

describe("generateOpenUI", () => {
  test("request shape: model, system+user messages, non-streaming", async () => {
    const out = await generateOpenUI({ prompt: "A signup form", model: "model-a", systemPrompt: "SYS", env: env() });
    const r = requests[0];
    assert.equal(r.method, "POST");
    assert.equal(r.url, "/v1/chat/completions");
    assert.equal(r.headers["content-type"], "application/json");
    assert.equal(r.headers.authorization, "Bearer test-key");
    assert.deepEqual(r.body, {
      model: "model-a",
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "A signup form" },
      ],
      stream: false,
    });
    assert.equal(out.text, SAMPLE);
    assert.equal(out.model, "model-a");
    assert.equal(out.finishReason, "stop");
    assert.equal(out.id, "cmpl-1");
    assert.deepEqual(out.usage, { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 });
  });

  test("model selection: explicit model beats APIPLAN_MODEL", async () => {
    await generateOpenUI({ prompt: "x", model: "model-b", env: { ...env(), APIPLAN_MODEL: "model-a" } });
    assert.equal(requests[0].body.model, "model-b");
  });

  test("model selection: falls back to APIPLAN_MODEL", async () => {
    await generateOpenUI({ prompt: "x", env: { ...env(), APIPLAN_MODEL: "model-a" } });
    assert.equal(requests[0].body.model, "model-a");
  });

  test("no model → CONFIG error, no request sent", async () => {
    await assert.rejects(generateOpenUI({ prompt: "x", env: env() }), { code: "CONFIG" });
    assert.equal(requests.length, 0);
  });

  test("empty prompt → CONFIG error", async () => {
    await assert.rejects(generateOpenUI({ prompt: "  ", model: "m", env: env() }), { code: "CONFIG" });
  });

  test("default system prompt is the bundled OpenUI library prompt", async () => {
    await generateOpenUI({ prompt: "x", model: "m", env: env() });
    const sys = requests[0].body.messages[0].content;
    assert.equal(sys, loadDefaultSystemPrompt());
    assert.match(sys, /openui-lang/);
    assert.match(sys, /Stack\(/);
  });

  test("temperature and maxTokens passthrough", async () => {
    await generateOpenUI({ prompt: "x", model: "m", temperature: 0.2, maxTokens: 512, env: env() });
    assert.equal(requests[0].body.temperature, 0.2);
    assert.equal(requests[0].body.max_tokens, 512);
  });

  test("strips a wrapping code fence; raw keeps it", async () => {
    handler = (req, res) =>
      json(res, 200, { choices: [{ message: { content: "```openui\n" + SAMPLE + "\n```" }, finish_reason: "stop" }] });
    const out = await generateOpenUI({ prompt: "x", model: "m", env: env() });
    assert.equal(out.text, SAMPLE);
    assert.match(out.raw, /^```openui/);
    assert.equal(out.model, "m"); // response had no model → falls back to requested
  });

  test("HTTP 401 → fixed message; upstream text only on .body", async () => {
    handler = (req, res) => json(res, 401, { error: { message: "bad key test-key <script>" } });
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", env: env() }), (e) => {
      assert.equal(e.code, "HTTP");
      assert.equal(e.status, 401);
      assert.match(e.message, /unauthorized/);
      assert.doesNotMatch(e.message, /test-key|script|127\.0\.0\.1/);
      assert.equal(e.body.error.message, "bad key test-key <script>");
      return true;
    });
  });

  test("HTTP 500 with plain-text body", async () => {
    handler = (req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("upstream exploded");
    };
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", env: env() }), (e) => {
      assert.equal(e.status, 500);
      assert.doesNotMatch(e.message, /upstream exploded/);
      assert.equal(e.body, "upstream exploded");
      return true;
    });
  });

  test("404 unknown model surfaces as HTTP 404", async () => {
    handler = (req, res) => json(res, 404, { error: { message: "model 'nope' not found" } });
    await assert.rejects(generateOpenUI({ prompt: "x", model: "nope", env: env() }), { code: "HTTP", status: 404 });
  });

  test("200 non-JSON → BAD_RESPONSE", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>proxy page</html>");
    };
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", env: env() }), { code: "BAD_RESPONSE" });
  });

  test("missing choices → BAD_RESPONSE", async () => {
    handler = (req, res) => json(res, 200, { choices: [] });
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", env: env() }), { code: "BAD_RESPONSE" });
  });

  test("empty content → EMPTY_OUTPUT", async () => {
    handler = (req, res) => json(res, 200, { choices: [{ message: { content: "   " } }] });
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", env: env() }), { code: "EMPTY_OUTPUT" });
  });

  test("timeout → TIMEOUT", async () => {
    handler = () => {}; // never respond
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", timeoutMs: 100, env: env() }), { code: "TIMEOUT" });
  });

  test("connection refused → NETWORK", async () => {
    await assert.rejects(
      generateOpenUI({ prompt: "x", model: "m", env: { APIPLAN_BASE_URL: "http://127.0.0.1:1/v1" } }),
      { code: "NETWORK" },
    );
  });

  test("injectable fetch is used", async () => {
    let seen;
    const fakeFetch = async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ choices: [{ message: { content: SAMPLE } }] }), { status: 200 });
    };
    const out = await generateOpenUI({ prompt: "x", model: "m", fetch: fakeFetch, env: { APIPLAN_BASE_URL: "http://localhost:9/v1" } });
    assert.equal(seen.url, "http://localhost:9/v1/chat/completions");
    assert.equal(out.text, SAMPLE);
  });
});

describe("request hardening", () => {
  test("redirects are never followed (no token forwarding)", async () => {
    let hit = 0;
    handler = (req, res) => {
      if (req.url === "/elsewhere") {
        hit++;
        return json(res, 200, { choices: [{ message: { content: "pwned" } }] });
      }
      res.writeHead(307, { location: "/elsewhere" });
      res.end();
    };
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", env: env() }), (e) => {
      assert.equal(e.code, "REDIRECT");
      assert.doesNotMatch(e.message, /elsewhere|127\.0\.0\.1/);
      return true;
    });
    assert.equal(hit, 0);
  });

  test("redirect option is manual", async () => {
    let init;
    await generateOpenUI({
      prompt: "x",
      model: "m",
      env: env(),
      fetch: async (_u, i) => ((init = i), new Response(JSON.stringify({ choices: [{ message: { content: "a = 1" } }] }))),
    });
    assert.equal(init.redirect, "manual");
  });

  test("timeout covers a stalled body read", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices": ['); // headers + partial body, then stall
    };
    const t0 = Date.now();
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", timeoutMs: 150, env: env() }), { code: "TIMEOUT" });
    assert.ok(Date.now() - t0 < 2000);
  });

  test("pre-aborted signal → ABORTED, no request sent", async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", signal: ac.signal, env: env() }), { code: "ABORTED" });
    await assert.rejects(listModels({ signal: ac.signal, env: env() }), { code: "ABORTED" });
    assert.equal(requests.length, 0);
  });

  test("abort mid-flight → ABORTED (not TIMEOUT)", async () => {
    handler = () => {};
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(generateOpenUI({ prompt: "x", model: "m", signal: ac.signal, timeoutMs: 5000, env: env() }), {
      code: "ABORTED",
    });
  });

  test("network error message never contains the URL", async () => {
    await assert.rejects(
      generateOpenUI({ prompt: "x", model: "m", env: { APIPLAN_BASE_URL: "http://127.0.0.1:1/v1" } }),
      (e) => {
        assert.equal(e.code, "NETWORK");
        assert.doesNotMatch(e.message, /127\.0\.0\.1|:1\b/);
        return true;
      },
    );
  });
});

describe("stripCodeFence", () => {
  test("no fence → unchanged", () => assert.equal(stripCodeFence("root = Stack([])"), "root = Stack([])"));
  test("bare fence", () => assert.equal(stripCodeFence("```\na = 1\n```"), "a = 1"));
});

describe("CLI (against mock server)", () => {
  const run = (args, extraEnv = {}) =>
    new Promise((resolve) => {
      // spawnSync would block the event loop that serves the mock; use async spawn.
      import("node:child_process").then(({ spawn }) => {
        const p = spawn(process.execPath, [CLI, ...args], {
          env: { PATH: process.env.PATH, APIPLAN_BASE_URL: base + "/v1", ...extraEnv },
        });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (d) => (stdout += d));
        p.stderr.on("data", (d) => (stderr += d));
        p.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    });

  test("--list-models prints ids", async () => {
    const r = await run(["--list-models"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "model-a\nmodel-b");
  });

  test("generate prints OpenUI Lang to stdout", async () => {
    const r = await run(["--model", "model-a", "A signup form"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), SAMPLE);
  });

  test("--json prints structured result", async () => {
    const r = await run(["--model", "model-b", "--json", "x"]);
    assert.equal(r.code, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.model, "model-b");
    assert.equal(o.text, SAMPLE);
  });

  test("missing model → exit 2 with hint, no key echoed", async () => {
    const r = await run(["x"], { APIPLAN_API_KEY: "secret-should-not-leak" });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /model is required/);
    assert.doesNotMatch(r.stderr + r.stdout, /secret-should-not-leak/);
  });

  test("HTTP error: CLI prints fixed message, never upstream text or token", async () => {
    handler = (req, res) => json(res, 401, { error: { message: "INJECTED-TEXT secret-tok" } });
    const r = await run(["--model", "m", "x"], { APIPLAN_API_KEY: "secret-tok" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /HTTP 401/);
    assert.doesNotMatch(r.stderr + r.stdout, /INJECTED-TEXT|secret-tok|127\.0\.0\.1/);
  });

  test("missing base URL → exit 2", async () => {
    const r = await run(["--model", "m", "x"], { APIPLAN_BASE_URL: "" });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /APIPLAN_BASE_URL/);
  });

  test("--example prints the bundled example and makes no request", async () => {
    const r = await run(["--example"], { APIPLAN_BASE_URL: "" });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^root = Stack\(/m);
    assert.equal(requests.length, 0);
  });
});

