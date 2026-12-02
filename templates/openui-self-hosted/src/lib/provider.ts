// Server-side only. Pool mode never falls back to an OpenAI key or endpoint.
export function chatProvider(env: Record<string, string | undefined> = process.env) {
  if ([env.APIPLAN_BASE_URL, env.APIPLAN_MODEL, env.APIPLAN_API_KEY].some(v => v !== undefined)) {
    const { APIPLAN_BASE_URL, APIPLAN_MODEL, APIPLAN_API_KEY } = env;
    if (!APIPLAN_BASE_URL || !APIPLAN_MODEL?.trim() || !APIPLAN_API_KEY?.trim()) {
      throw new Error("Set APIPLAN_BASE_URL, APIPLAN_MODEL and APIPLAN_API_KEY together.");
    }
    const url = new URL(APIPLAN_BASE_URL);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
        url.username || url.password || url.search || url.hash || !/\/v1\/?$/.test(url.pathname)) {
      throw new Error("APIPLAN_BASE_URL must be an HTTPS API base ending in /v1 (HTTP allowed on loopback).");
    }
    return { baseURL: url.href.replace(/\/$/, ""), apiKey: APIPLAN_API_KEY.trim(), model: APIPLAN_MODEL.trim() };
  }
  return { baseURL: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL ?? "gpt-5.2" };
}
