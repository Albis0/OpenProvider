import type { ApiProvider } from "./api"

export type FailoverMode = "ask" | "auto" | "stop"

export const DEFAULT_FAILOVER_ORDER: readonly ApiProvider[] = ["gemini", "cerebras", "groq", "openrouter", "nvidia"]
