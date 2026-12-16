/**
 * Rate-limit failover — picking the next provider and moving the session onto it.
 *
 * The user configures two things in Settings → Provider Priority:
 *   - `providerFailoverMode`: "ask" | "auto" | "stop"
 *   - `providerFailoverOrder`: an ordered list of provider ids
 *
 * This module owns the "which provider next" decision and the config write that
 * enacts it. It deliberately does *not* own error classification (that is
 * `ClineError.getErrorType()`) or session restarting (that is
 * `SdkProviderChangeCoordinator`, which already preserves the session id and
 * message history).
 */
import type { ApiConfiguration, ApiProvider } from "@shared/api"
import { DEFAULT_FAILOVER_ORDER, normalizeFailoverOrder } from "@shared/provider-failover"
import type { Mode } from "@shared/storage/types"
import { toLegacyApiProvider } from "@/shared/model-catalog/provider-helpers"

/**
 * Default cooldown when a rate-limited provider supplies no retry timing.
 *
 * The `exhausted` set only lives for one turn, so without this the very next
 * message walks straight back onto the provider whose quota just ran out and
 * burns another failure to learn what we already knew. Two minutes is short
 * enough that a per-minute window has reset by the time it expires, and long
 * enough to cover the handful of turns that follow a rate limit.
 */
export const RATE_LIMIT_COOLDOWN_MS = 120_000

export interface FailoverCandidateInput {
	/** The provider that just failed. */
	failedProviderId: string | undefined
	/** The currently selected provider, which can differ from a stale failure ID. */
	activeProviderId?: ApiProvider
	/** An omitted order uses the defaults. An empty order has no candidates. */
	configuredOrder?: readonly ApiProvider[]
	/** Providers already tried and rate limited during this same turn. */
	exhausted: ReadonlySet<string>
	/** True when the provider has usable credentials. */
	hasCredentials: (providerId: string) => boolean
	/**
	 * Provider id → when its cooldown ends, in epoch ms. Survives across turns,
	 * unlike `exhausted`.
	 */
	cooldownUntil?: ReadonlyMap<string, number>
	/** Injectable clock, so the cooldown is testable without waiting. */
	now?: () => number
}

type FailoverCandidate =
	| { kind: "ready"; provider: ApiProvider }
	| { kind: "cooling"; providers: ApiProvider[] }
	| { kind: "unavailable" }

/** Manual recovery can offer every backup. Automatic selection stops at the first ready one. */
export function* fallbackCandidates(input: FailoverCandidateInput): Generator<{ provider: ApiProvider; cooling: boolean }> {
	const order = normalizeFailoverOrder(input.configuredOrder ?? DEFAULT_FAILOVER_ORDER)
	const failed = input.failedProviderId ? toLegacyApiProvider(input.failedProviderId) : undefined
	const active = input.activeProviderId ? toLegacyApiProvider(input.activeProviderId) : undefined
	const now = (input.now ?? Date.now)()

	for (const candidate of order) {
		if (candidate === failed || candidate === active || !input.hasCredentials(candidate)) {
			continue
		}
		const until = input.cooldownUntil?.get(candidate)
		const cooling = until !== undefined && until > now
		if (cooling || !input.exhausted.has(candidate)) {
			yield { provider: candidate, cooling }
		}
	}
}

/** Finds the first eligible provider and distinguishes cooling backups from an exhausted order. */
export function selectNextProvider(input: FailoverCandidateInput): FailoverCandidate {
	const coolingBackups: ApiProvider[] = []
	for (const { provider, cooling } of fallbackCandidates(input)) {
		if (!cooling) {
			return { kind: "ready", provider }
		}
		coolingBackups.push(provider)
	}
	return coolingBackups.length > 0 ? { kind: "cooling", providers: coolingBackups } : { kind: "unavailable" }
}

/**
 * The config patch that switches the active mode onto `provider`.
 *
 * Only the mode-specific provider field is written. The matching model id is
 * left to `normalizeProviderSwitchModel`, which already knows how to resolve a
 * valid model for a newly selected provider (last used → SDK default → first in
 * catalog) and is the same path a manual provider switch takes.
 */
export function buildProviderSwitchPatch(provider: ApiProvider, mode: Mode): Partial<ApiConfiguration> {
	return mode === "plan" ? { planModeApiProvider: provider } : { actModeApiProvider: provider }
}
