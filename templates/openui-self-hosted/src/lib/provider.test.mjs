import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chatProvider } from "./provider.ts";

const pool = { APIPLAN_BASE_URL: "https://pool.invalid/v1/", APIPLAN_API_KEY: "test-only", APIPLAN_MODEL: "model-a" };

test("pool configuration is isolated from OpenAI defaults", () => {
  assert.deepEqual(chatProvider({ ...pool, OPENAI_MODEL: "wrong" }), { baseURL: "https://pool.invalid/v1", apiKey: "test-only", model: "model-a" });
  assert.equal(chatProvider({ OPENAI_MODEL: "existing" }).model, "existing");
});

test("partial pool settings cannot fall back to OpenAI", () => {
  assert.throws(() => chatProvider({ APIPLAN_API_KEY: "test-only", OPENAI_API_KEY: "fallback" }));
  for (const base of ["http://pool.invalid/v1", "https://pool.invalid", "https://user@pool.invalid/v1", "https://pool.invalid/v1?key=x"]) {
    assert.throws(() => chatProvider({ ...pool, APIPLAN_BASE_URL: base }));
  }
  assert.equal(chatProvider({ ...pool, APIPLAN_BASE_URL: "http://127.0.0.1:8787/v1" }).baseURL, "http://127.0.0.1:8787/v1");
});
