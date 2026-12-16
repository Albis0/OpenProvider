import type { ApiProvider } from "./api"
import { toLegacyApiProvider } from "./model-catalog/provider-helpers"

export type FailoverMode = "ask" | "auto" | "stop"

export const DEFAULT_FAILOVER_ORDER: readonly ApiProvider[] = ["gemini", "cerebras", "groq", "openrouter", "nvidia"]

/** Keep each provider's first position when settings contain catalog and extension IDs for it. */
export function normalizeFailoverOrder(order: readonly string[]): ApiProvider[] {
	return [...new Set(order.map(toLegacyApiProvider))]
}

export interface FallbackOption {
	provider: ApiProvider
	retryAt?: number
}

/** Ready backups keep priority order. Waiting backups follow in order of availability, with priority breaking ties. */
export function getFallbackSchedule(
	providers: readonly ApiProvider[],
	getRetryAt: (provider: ApiProvider) => number | undefined,
	now: number,
): FallbackOption[] {
	return providers
		.map((provider): FallbackOption => {
			const retryAt = getRetryAt(provider)
			return retryAt !== undefined && retryAt > now ? { provider, retryAt } : { provider }
		})
		.sort((a, b) => (a.retryAt ?? 0) - (b.retryAt ?? 0))
}

export function formatCooldownDuration(remainingMs: number): string {
	const seconds = Math.ceil(remainingMs / 1000)
	const days = Math.floor(seconds / 86_400)
	const hours = Math.floor((seconds % 86_400) / 3600)
	const minutes = Math.floor((seconds % 3600) / 60)
	const remainingSeconds = seconds % 60
	if (days) {
		return `${days}d ${hours}h`
	}
	if (hours) {
		return `${hours}h ${minutes}m`
	}
	return minutes ? `${minutes}m ${remainingSeconds}s` : `${remainingSeconds}s`
}

export interface ProviderFailoverNotice {
	from: string
	to: string
	fromModelId?: string
	toModelId?: string
	fromRetryAt?: number
	summary: string
	unavailable?: true
	missingCredentials?: true
	providerReview?: {
		expected: string
		observed?: string
	}
	modelReview?: {
		provider: string
		expected?: string
		observed?: string
		source: "settings" | "session"
	}
}
