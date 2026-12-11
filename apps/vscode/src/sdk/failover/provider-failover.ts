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
import { DEFAULT_FAILOVER_ORDER } from "@shared/provider-failover"
import type { Mode } from "@shared/storage/types"
import { toLegacyApiProvider } from "@/shared/model-catalog/provider-helpers"

/**
 * How long a rate-limited provider is passed over on later turns.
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

/**
 * The next provider to try, or undefined when there is nothing left.
 *
 * Skips, in order: the provider that just failed, anything already exhausted
 * this turn, and anything without credentials — a switch to a provider with no
 * key would fail instantly and look like a bug.
 */
export function selectNextProvider(input: FailoverCandidateInput): ApiProvider | undefined {
	const order = input.configuredOrder ?? DEFAULT_FAILOVER_ORDER
	const failed = input.failedProviderId ? toLegacyApiProvider(input.failedProviderId) : undefined
	const now = (input.now ?? Date.now)()

	const cooling: ApiProvider[] = []

	for (const candidate of order) {
		const normalized = toLegacyApiProvider(candidate)
		if (normalized === failed || input.exhausted.has(normalized)) {
			continue
		}
		if (!input.hasCredentials(normalized)) {
			continue
		}
		const until = input.cooldownUntil?.get(normalized)
		if (until !== undefined && until > now) {
			// Recently rate limited. Held back rather than dropped: if nothing
			// else is usable, a provider that might have recovered still beats
			// failing the task outright.
			cooling.push(candidate)
			continue
		}
		return candidate
	}

	return cooling[0]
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
