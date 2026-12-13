import type { ApiProvider } from "./api"
import { toLegacyApiProvider } from "./model-catalog/provider-helpers"

export type FailoverMode = "ask" | "auto" | "stop"

export const DEFAULT_FAILOVER_ORDER: readonly ApiProvider[] = ["gemini", "cerebras", "groq", "openrouter", "nvidia"]

/** Keep each provider's first position when settings contain catalog and extension IDs for it. */
export function normalizeFailoverOrder(order: readonly string[]): ApiProvider[] {
	return [...new Set(order.map(toLegacyApiProvider))]
}

export interface ProviderFailoverNotice {
	from: string
	to: string
	fromModelId?: string
	toModelId?: string
	summary: string
	unavailable?: true
}
