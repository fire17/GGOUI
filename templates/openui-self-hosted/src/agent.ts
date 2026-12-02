import { tool } from "@langchain/core/tools";
import { ChatOpenAI } from "@langchain/openai";
import { generateSystemPrompt } from "@openuidev/lang-core";
import { createAgent } from "langchain";
import { z } from "zod";
import librarySpec from "./generated/spec.json";
import { chatProvider } from "./lib/provider";
import { getWeather, WEATHER_TOOL_DESCRIPTION } from "./lib/tools/get-weather";

// The generated spec carries the library and its prompt options; generateSystemPrompt takes them separately.
const { promptOptions, ...library } = librarySpec;

const getWeatherTool = tool(
  async ({ location }, config) =>
    JSON.stringify(await getWeather(location, { signal: config.signal })),
  {
    name: "get_weather",
    description: WEATHER_TOOL_DESCRIPTION,
    schema: z.object({
      location: z.string().trim().min(1).describe("City or place name, e.g. Berlin."),
    }),
  },
);

const provider = chatProvider();
const model = new ChatOpenAI({
  model: provider.model,
  apiKey: provider.apiKey,
  streaming: true,
  useResponsesApi: false,
  configuration: provider.baseURL ? { baseURL: provider.baseURL } : undefined,
});

/**
 * A LangGraph agent, invoked in-process by the /api/chat route: LangGraph owns
 * orchestration and tool execution, while the application supplies its
 * OpenAI-compatible model provider.
 */
export const graph = createAgent({
  model,
  tools: [getWeatherTool],
  systemPrompt: generateSystemPrompt({ library, promptOptions }),
});
