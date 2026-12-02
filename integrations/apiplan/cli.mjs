#!/usr/bin/env node
// CLI demo for the APIPlan × OpenUI Lang one-shot integration. Dependency-free.
//
//   APIPLAN_BASE_URL=http://localhost:8080 APIPLAN_API_KEY=... \
//     node integrations/apiplan/cli.mjs --list-models
//   node integrations/apiplan/cli.mjs --model <id> "A Q4 revenue dashboard"
//   node integrations/apiplan/cli.mjs --example        # offline: print the bundled sample
//
// Exit codes: 0 ok · 1 request/HTTP/response error · 2 usage/config error.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { ApiPlanError, generateOpenUI, listModels } from "./apiplan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage:
  cli.mjs --list-models
  cli.mjs --model <id> [--system <file>] [--temperature <n>] [--max-tokens <n>] [--timeout <ms>] [--json] "<prompt>"
  cli.mjs --example

Environment (server-side only):
  APIPLAN_BASE_URL   required, e.g. http://localhost:8080  (no default endpoint)
  APIPLAN_API_KEY    optional bearer token; never printed
  APIPLAN_MODEL      default model when --model is omitted`;

function fail(msg, code) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      system: { type: "string", short: "s" },
      temperature: { type: "string" },
      "max-tokens": { type: "string" },
      timeout: { type: "string" },
      json: { type: "boolean" },
      "list-models": { type: "boolean" },
      example: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
} catch (e) {
  fail(`${e.message}\n${USAGE}`, 2);
}
const { values: v, positionals } = args;

if (v.help) {
  process.stdout.write(USAGE + "\n");
  process.exit(0);
}

if (v.example) {
  process.stdout.write(readFileSync(join(HERE, "examples", "dashboard.openui"), "utf8"));
  process.exit(0);
}

const num = (name, s) => {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) fail(`--${name} must be a number`, 2);
  return n;
};

try {
  if (v["list-models"]) {
    const ids = await listModels({ timeoutMs: num("timeout", v.timeout) });
    process.stdout.write(ids.join("\n") + (ids.length ? "\n" : ""));
    process.exit(0);
  }

  const prompt = positionals.join(" ").trim();
  if (!prompt) fail(`a prompt is required\n${USAGE}`, 2);

  let systemPrompt;
  if (v.system) {
    try {
      systemPrompt = readFileSync(v.system, "utf8");
    } catch (e) {
      fail(`cannot read --system file: ${e.message}`, 2);
    }
  }

  const out = await generateOpenUI({
    prompt,
    model: v.model,
    systemPrompt,
    temperature: num("temperature", v.temperature),
    maxTokens: num("max-tokens", v["max-tokens"]),
    timeoutMs: num("timeout", v.timeout),
  });

  if (v.json) process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  else process.stdout.write(out.text + "\n");
} catch (e) {
  if (e instanceof ApiPlanError) fail(e.message, e.code === "CONFIG" ? 2 : 1);
  throw e;
}
