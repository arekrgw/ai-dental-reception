import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { env } from "../config/env";

export function createLLMModel(): LanguageModelV3 {
  const openrouter = createOpenRouter({
    apiKey: env.OPENROUTER_API_KEY,
  });
  return openrouter(env.LLM_MODEL, {
    provider: { sort: "latency" },
  });
}
