/**
 * Enacts a rate-limit failover: writes the new provider into the API
 * configuration and restarts the active session onto it.
 *
 * Split from `SdkController` so the decision ("should we switch, and to what?")
 * is testable without an extension host. The controller supplies the accessors;
 * this class owns the sequence.
 */
import type { ApiConfiguration, ApiProvider } from "@shared/api"
import type { ClineMessage } from "@shared/ExtensionMessage"
import {
	DEFAULT_FAILOVER_ORDER,
	type FailoverMode,
	formatCooldownDuration,
	normalizeFailoverOrder,
	type ProviderFailoverNotice,
} from "@shared/provider-failover"
import type { Mode } from "@shared/storage/types"
import { toLegacyApiProvider } from "@/shared/model-catalog/provider-helpers"
import { Logger } from "@/shared/services/Logger"
import { describeFailureKind, type FailureKind } from "./failure-classifier"
import {
	buildProviderSwitchPatch,
	type FailoverCandidateInput,
	fallbackCandidates,
	RATE_LIMIT_COOLDOWN_MS,
	selectNextProvider,
} from "./provider-failover"

export interface SdkFailoverCoordinatorOptions {
	getFailoverMode: () => FailoverMode
	getFailoverOrder: () => readonly ApiProvider[] | undefined
	getMode: () => Mode
	getApiConfiguration: () => ApiConfiguration
	/** Persists the config and returns the scheduled provider rebuild's completion. */
	applyApiConfiguration: (next: ApiConfiguration, previous: ApiConfiguration) => Promise<void> | void
	/** True when the provider has usable credentials. */
	hasCredentials: (providerId: string, config: ApiConfiguration) => boolean
	/** Normalizes the model id for the newly selected provider. */
	normalizeSwitch: (previous: ApiConfiguration, next: ApiConfiguration) => ApiConfiguration
	resolveSwitchModel?: (providerId: ApiProvider, mode: Mode, config: ApiConfiguration) => string | undefined
	getSessionProviderId?: () => string | undefined
	getSessionModelId?: () => string | undefined
	emitMessages: (messages: ClineMessage[]) => void
	/** Waits for the provider-change session restart to settle. */
	waitForPendingRebuilds: () => Promise<void>
	/** Dispatches the interrupted turn once the expected provider is active. */
	resumeTurn: (provider: ApiProvider) => boolean
	/**
	 * Asks the user a question with preset answers and waits. Reuses the SDK's
	 * existing follow-up mechanism, which already renders options as buttons and
	 * blocks the turn until answered — no new UI or round-trip is needed.
	 */
	askQuestion: (question: string, options: string[]) => Promise<string>
	cooldownStorage?: {
		read: () => unknown
		write: (retryTimes: Record<string, number>) => void
	}
	onCooldownChanged?: () => void
	/** Injectable clock, so cooldown behaviour is testable without waiting. */
	now?: () => number
}

export interface FailoverAttempt {
	failedProviderId: string | undefined
	sourceSession?: object
	taskId?: string
	/** The provider's message, already summarized to one line. */
	summary: string
	/** What the classifier decided this failure was. */
	kind?: FailureKind
	/** How long the provider asked us to wait, when it said. */
	retryAfterMs?: number
	isCurrentTurn?: () => boolean
	onResumeFailed?: () => void
}

export type FailoverOutcome =
	| { kind: "switched"; to: ApiProvider }
	/** Mode is "stop", so the error surfaces unchanged. */
	| { kind: "disabled" }
	/** Nothing left to switch to; the error surfaces unchanged. */
	| { kind: "exhausted" }
	/** The user declined or the approved switch is no longer valid. */
	| { kind: "declined" }

const STAY_ANSWER = "Stay and show the error"
const MAX_DATE_MS = 8_640_000_000_000_000

interface ProviderSwitchPlan {
	provider: ApiProvider
	mode: Mode
	previous: ApiConfiguration
	config: ApiConfiguration
	modelId?: string
}

type SwitchAuthorization = "automatic" | "confirmed" | "manual"

type PauseDetails = Pick<ProviderFailoverNotice, "modelReview" | "providerReview" | "missingCredentials" | "from" | "fromRetryAt">
type SwitchIssue = Partial<PauseDetails> & { summary: string }

export class SdkFailoverCoordinator {
	/**
	 * Providers already rate limited during this turn. Without it, a chain of
	 * failures could walk back onto a provider that just failed and loop.
	 * Cleared whenever a turn starts.
	 */
	private exhausted = new Set<string>()

	/**
	 * True while a failover-initiated retry is in flight.
	 *
	 * That retry is itself a send, so it fires `onSendStart` → `beginTurn()`.
	 * Without this guard the set would be cleared on the way back in and a
	 * chain of rate limits could bounce between the same two providers forever.
	 */
	private isRetrying = false

	/**
	 * Failures per provider during this turn, whatever the cause.
	 *
	 * Feeds the classifier's repetition layer: an error nobody recognises is
	 * not worth switching over the first time, but is the second. Without this
	 * count a provider with novel wording could fail forever in place.
	 */
	private readonly failureCounts = new Map<string, number>()

	/**
	 * Provider id → when its cooldown ends. Unlike `exhausted`, this survives
	 * the turn, so the next message does not walk straight back onto a provider
	 * whose quota just ran out.
	 */
	private cooldowns: Record<string, number> = {}
	private recovery?: { taskId: string; mode: Mode; active: ApiProvider | undefined; providers: ApiProvider[] }
	private sessionHandoff?: { sourceSession: object; outcome: Promise<FailoverOutcome> }

	constructor(private readonly options: SdkFailoverCoordinatorOptions) {}

	private now(): number {
		return this.options.now?.() ?? Date.now()
	}

	/** Active cooldown deadlines in epoch milliseconds, keyed by canonical provider ID. */
	getProviderRetryTimes(): Record<string, number> {
		return Object.fromEntries(this.readCooldowns())
	}

	private readCooldowns(): Map<string, number> {
		const now = this.now()
		// Several controllers in one extension host may share the workspace state.
		const stored = this.options.cooldownStorage ? this.options.cooldownStorage.read() : this.cooldowns
		const cooldowns = new Map<string, number>()
		if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
			return cooldowns
		}
		for (const [id, retryAt] of Object.entries(stored)) {
			if (id && typeof retryAt === "number" && Number.isSafeInteger(retryAt) && retryAt > now && retryAt <= MAX_DATE_MS) {
				const providerId = toLegacyApiProvider(id)
				cooldowns.set(providerId, Math.max(cooldowns.get(providerId) ?? 0, retryAt))
			}
		}
		return cooldowns
	}

	private saveCooldowns(cooldowns: Map<string, number>): void {
		const retryTimes = Object.fromEntries(cooldowns)
		if (this.options.cooldownStorage) {
			this.options.cooldownStorage.write(retryTimes)
		} else {
			this.cooldowns = retryTimes
		}
		this.options.onCooldownChanged?.()
	}

	clearProviderCooldown(providerId: string): void {
		const cooldowns = this.readCooldowns()
		if (cooldowns.delete(toLegacyApiProvider(providerId))) {
			this.saveCooldowns(cooldowns)
		}
	}

	private recordCooldown(providerId: string, retryAfterMs?: number): void {
		const now = this.now()
		const requestedRetryAt = now + Math.round(retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS)
		const retryAt =
			Number.isSafeInteger(requestedRetryAt) && requestedRetryAt >= now && requestedRetryAt <= MAX_DATE_MS
				? requestedRetryAt
				: now + RATE_LIMIT_COOLDOWN_MS
		const cooldowns = this.readCooldowns()
		if (retryAt > (cooldowns.get(providerId) ?? now)) {
			cooldowns.set(providerId, retryAt)
			this.saveCooldowns(cooldowns)
		}
	}

	/** Called at the start of each send so a new turn starts with a clean slate. */
	beginTurn(): void {
		this.recovery = undefined
		this.sessionHandoff = undefined
		if (this.isRetrying) {
			return
		}
		this.exhausted.clear()
		this.failureCounts.clear()
	}

	getRecoveryProviders(taskId: string): ApiProvider[] {
		const recovery = this.recovery
		const mode = this.options.getMode()
		if (!recovery || recovery.taskId !== taskId || recovery.mode !== mode || this.options.getFailoverMode() === "stop") {
			return []
		}
		const config = this.options.getApiConfiguration()
		const active = mode === "plan" ? config.planModeApiProvider : config.actModeApiProvider
		if (active !== recovery.active) {
			return []
		}
		const order = normalizeFailoverOrder(this.options.getFailoverOrder() ?? DEFAULT_FAILOVER_ORDER)
		return order.filter((provider) => recovery.providers.includes(provider) && this.options.hasCredentials(provider, config))
	}

	/** Use the actual switch plan for Settings without writing configuration or opening a session. */
	previewFallbackModel(provider: ApiProvider, config: ApiConfiguration): string | undefined {
		const mode = this.options.getMode()
		const active = mode === "plan" ? config.planModeApiProvider : config.actModeApiProvider
		if (active && toLegacyApiProvider(active) === provider) {
			return undefined
		}
		try {
			return this.planSwitch(provider, mode, config).modelId
		} catch {
			Logger.warn(`[Failover] Could not preview the model for ${provider}`)
			return undefined
		}
	}

	/** Preview the same saved selections as a real switch without exposing provider configuration. */
	getRecoveryOptions(taskId: string): { providers: ApiProvider[]; modelIds: Record<string, string> } | undefined {
		const recovery = this.recovery
		if (!recovery) {
			return undefined
		}
		const config = this.options.getApiConfiguration()
		const providers: ApiProvider[] = []
		const modelIds: Record<string, string> = {}
		for (const provider of this.getRecoveryProviders(taskId)) {
			try {
				const { modelId } = this.planSwitch(provider, recovery.mode, config)
				if (modelId) {
					modelIds[provider] = modelId
				}
				providers.push(provider)
			} catch (error) {
				Logger.warn(`[Failover] Could not prepare a retry with ${provider}:`, error)
			}
		}
		return providers.length ? { providers, modelIds } : undefined
	}

	async retryWithBackup(
		taskId: string,
		providerId: string,
		resume: () => boolean,
		{ expectedModelId, isCurrentTurn }: { expectedModelId?: string; isCurrentTurn?: () => boolean } = {},
	): Promise<boolean> {
		const provider = toLegacyApiProvider(providerId)
		const recovery = this.recovery
		if (
			!recovery ||
			isCurrentTurn?.() === false ||
			!this.getRecoveryProviders(taskId).includes(provider) ||
			this.readCooldowns().has(provider)
		) {
			return false
		}
		const plan = this.planSwitch(provider, recovery.mode, this.options.getApiConfiguration())
		// The webview can still show an earlier selection. Keep recovery available for the refreshed preview.
		if (plan.modelId !== (expectedModelId || undefined)) {
			return false
		}
		this.beginTurn()
		const attempt = { taskId, failedProviderId: recovery.active, summary: "Retrying the interrupted request.", isCurrentTurn }
		return this.switchTo(plan, attempt, resume, "manual")
	}

	private backupIssue(provider: ApiProvider, config: ApiConfiguration): SwitchIssue | undefined {
		const order = normalizeFailoverOrder(this.options.getFailoverOrder() ?? DEFAULT_FAILOVER_ORDER)
		if (!order.includes(provider)) {
			return { summary: `${provider} is no longer in Provider Priority.` }
		}
		if (!this.options.hasCredentials(provider, config)) {
			return { summary: `Credentials for ${provider} are no longer available.`, missingCredentials: true }
		}
		const retryAt = this.readCooldowns().get(provider)
		if (retryAt !== undefined) {
			return { summary: `${provider} went on cooldown during the switch.`, from: provider, fromRetryAt: retryAt }
		}
		return undefined
	}

	private candidateInput(
		failedProviderId: string | undefined,
		activeProviderId: ApiProvider | undefined,
		config: ApiConfiguration,
		configuredOrder = this.options.getFailoverOrder(),
	): FailoverCandidateInput {
		return {
			failedProviderId,
			activeProviderId,
			configuredOrder,
			exhausted: this.exhausted,
			hasCredentials: (id) => this.options.hasCredentials(id, config),
			cooldownUntil: this.readCooldowns(),
			now: () => this.now(),
		}
	}

	/** Recompute choices for an explicit retry without authorizing another switch. */
	private offerAlternatives(
		attempt: FailoverAttempt,
		mode: Mode,
		active: ApiProvider | undefined,
		config: ApiConfiguration,
		sessionProvider?: string,
	): void {
		if (!attempt.taskId) {
			return
		}
		const input = this.candidateInput(attempt.failedProviderId, active, config)
		const providers = Array.from(fallbackCandidates(input), ({ provider }) => provider).filter((id) => id !== sessionProvider)
		this.recovery = { taskId: attempt.taskId, mode, active, providers }
	}

	/** How many times this provider has already failed this turn. */
	failureCountFor(providerId: string | undefined): number {
		return providerId ? (this.failureCounts.get(providerId) ?? 0) : 0
	}

	/** Records a failure for the repetition layer. Call once per failure. */
	recordFailure(providerId: string | undefined): void {
		if (providerId) {
			this.failureCounts.set(providerId, this.failureCountFor(providerId) + 1)
		}
	}

	getSessionHandoff(sourceSession: object | undefined): Promise<FailoverOutcome> | undefined {
		const handoff = this.sessionHandoff
		return handoff?.sourceSession === sourceSession ? handoff?.outcome : undefined
	}

	/** Shares the decision when the event stream and the send report the same handoff. */
	handleRateLimit(attempt: FailoverAttempt): Promise<FailoverOutcome> {
		const sourceSession = attempt.sourceSession
		const existing = this.getSessionHandoff(sourceSession)
		if (existing) {
			return existing
		}
		const outcome = this.handleNewFailure(attempt)
		if (sourceSession) {
			this.sessionHandoff = { sourceSession, outcome }
			const clearHandoff = () => {
				if (this.sessionHandoff?.outcome === outcome) {
					this.sessionHandoff = undefined
				}
			}
			void outcome.then((result) => {
				if (result.kind !== "switched") {
					clearHandoff()
				}
			}, clearHandoff)
		}
		return outcome
	}

	private async handleNewFailure(attempt: FailoverAttempt): Promise<FailoverOutcome> {
		this.recovery = undefined
		const failedProvider = attempt.failedProviderId ? toLegacyApiProvider(attempt.failedProviderId) : undefined
		// Record throttling even when the user plans to retry manually.
		const isRateLimit = (attempt.kind ?? "rate-limit") === "rate-limit"
		if (failedProvider && isRateLimit) {
			this.recordCooldown(failedProvider, attempt.retryAfterMs)
		}
		const mode = this.options.getFailoverMode()
		if (mode === "stop") {
			// Not announced: the user set this deliberately, and repeating their
			// own setting back at them on every error is noise.
			Logger.log("[Failover] skipped — mode is 'stop'")
			return { kind: "disabled" }
		}
		const configuredOrder = this.options.getFailoverOrder()
		if (configuredOrder?.length === 0) {
			Logger.log("[Failover] skipped because the fallback order is empty")
			return { kind: "disabled" }
		}

		if (failedProvider) {
			this.exhausted.add(failedProvider)
		}

		const config = this.options.getApiConfiguration()
		const taskMode = this.options.getMode()
		// Belt and braces against a stale `failedProviderId`: whatever is
		// currently configured is also off the table, because "switching" onto
		// the provider already in use is a no-op that still emits a banner and
		// resumes — i.e. an infinite retry against the thing that just failed.
		const active = taskMode === "plan" ? config.planModeApiProvider : config.actModeApiProvider
		if (active) {
			this.exhausted.add(toLegacyApiProvider(active))
		}

		const next = selectNextProvider(this.candidateInput(failedProvider, active, config, configuredOrder))

		if (next.kind !== "ready") {
			if (next.kind === "cooling" && attempt.taskId) {
				this.recovery = { taskId: attempt.taskId, mode: taskMode, active, providers: next.providers }
			}
			const reason =
				next.kind === "cooling"
					? "the remaining fallback providers with credentials were on cooldown."
					: "no other provider with credentials was available to switch to."
			this.announce(
				`${attempt.failedProviderId ?? "The provider"} ${describeFailureKind(attempt.kind ?? "rate-limit")}, but ${reason}`,
			)
			return { kind: "exhausted" }
		}

		let plan = this.planSwitch(next.provider, taskMode, config)
		if (mode === "ask") {
			if (!(await this.confirmSwitch(plan, attempt)) || attempt.isCurrentTurn?.() === false) {
				return { kind: "declined" }
			}
			// The task mode, settings, or credentials can change while the prompt is open.
			const current = this.options.getApiConfiguration()
			const currentActive = taskMode === "plan" ? current.planModeApiProvider : current.actModeApiProvider
			if (this.options.getMode() !== taskMode || currentActive !== active) {
				return { kind: "declined" }
			}
			if (this.options.getFailoverMode() === "stop") {
				this.announce("Provider Priority changed to Never switch while you were confirming.")
				return { kind: "declined" }
			}
			const issue = this.backupIssue(next.provider, current)
			if (issue) {
				this.offerAlternatives(attempt, taskMode, active, current)
				this.announce(issue.summary, { missingCredentials: issue.missingCredentials })
				return { kind: "declined" }
			}
			const updatedPlan = this.planSwitch(next.provider, taskMode, current)
			if (updatedPlan.modelId !== plan.modelId) {
				this.announce(`The fallback model for ${next.provider} changed during confirmation. Retry to review it.`, {
					modelReview: {
						provider: next.provider,
						expected: plan.modelId,
						observed: updatedPlan.modelId,
						source: "settings",
					},
				})
				return { kind: "declined" }
			}
			plan = updatedPlan
		}

		if (attempt.isCurrentTurn?.() === false) {
			return { kind: "declined" }
		}
		const resume = () => {
			this.isRetrying = true
			try {
				return this.options.resumeTurn(plan.provider)
			} finally {
				this.isRetrying = false
			}
		}
		void this.switchTo(plan, attempt, resume, mode === "ask" ? "confirmed" : "automatic")
		return { kind: "switched", to: next.provider }
	}

	/**
	 * Asks before switching. The question carries the provider's own message,
	 * because "nvidia hit its rate limit" is not enough to decide on — the
	 * stated retry delay usually is.
	 */
	private async confirmSwitch({ provider, modelId }: ProviderSwitchPlan, attempt: FailoverAttempt): Promise<boolean> {
		const switchAnswer = `Switch to ${provider}`
		const from = attempt.failedProviderId ?? "The provider"
		const model = modelId ? `Model on ${provider}: ${modelId}` : `The model on ${provider} is unknown.`
		const retryAt = this.getSourceRetryAt(attempt)
		const remainingMs = retryAt === undefined ? 0 : retryAt - this.now()
		const cooldown =
			remainingMs > 0 ? `\n\nCooldown remaining at the time of this prompt · ${formatCooldownDuration(remainingMs)}` : ""

		const answer = await this.options.askQuestion(
			`${from} ${describeFailureKind(attempt.kind ?? "rate-limit")}.\n\n${attempt.summary}${cooldown}\n\n${model}\n\nChoosing “${switchAnswer}” shares this conversation with ${provider} to continue the task.`,
			[switchAnswer, STAY_ANSWER],
		)

		return answer.trim().toLowerCase() === switchAnswer.toLowerCase()
	}

	private getSourceRetryAt(attempt: FailoverAttempt): number | undefined {
		const providerId = attempt.failedProviderId
		return providerId && (attempt.kind ?? "rate-limit") === "rate-limit"
			? this.readCooldowns().get(toLegacyApiProvider(providerId))
			: undefined
	}

	/**
	 * Tells the user why failover did not act.
	 *
	 * Uses the same banner as a successful switch, with no `to` provider, so the
	 * two outcomes read as one story rather than two unrelated features.
	 */
	private announce(reason: string, details: Partial<PauseDetails> = {}): void {
		Logger.log(`[Failover] ${reason}`)
		const notice: ProviderFailoverNotice = { from: "", to: "", summary: reason, unavailable: true, ...details }
		this.options.emitMessages([
			{
				ts: Date.now(),
				type: "say",
				say: "provider_failover",
				text: JSON.stringify(notice),
				partial: false,
			},
		])
	}

	private planSwitch(provider: ApiProvider, mode: Mode, previous: ApiConfiguration): ProviderSwitchPlan {
		const config = this.options.normalizeSwitch(previous, { ...previous, ...buildProviderSwitchPatch(provider, mode) })
		return {
			provider,
			mode,
			previous,
			config,
			modelId: this.options.resolveSwitchModel?.(provider, mode, config) || undefined,
		}
	}

	private reviewModel(
		provider: ApiProvider,
		mode: Mode,
		config: ApiConfiguration,
		expected?: string,
	): ProviderFailoverNotice["modelReview"] {
		const selection = this.options.resolveSwitchModel?.(provider, mode, config) || undefined
		if (selection !== expected) {
			return { provider, expected, observed: selection, source: "settings" }
		}
		if (expected) {
			const reported = this.options.getSessionModelId?.()
			if (reported !== expected) {
				return { provider, expected, observed: reported, source: "session" }
			}
		}
		return undefined
	}

	private switchTo(
		plan: ProviderSwitchPlan,
		attempt: FailoverAttempt,
		resume: () => boolean,
		authorization: SwitchAuthorization,
	): Promise<boolean> {
		const { provider, previous, config, modelId } = plan
		const fromModelId = this.options.getSessionModelId?.()
		const fromRetryAt = this.getSourceRetryAt(attempt)

		Logger.log(
			`[Failover] ${attempt.failedProviderId ?? "unknown"} ${describeFailureKind(attempt.kind ?? "rate-limit")}; switching to ${provider}`,
		)

		// The banner needs the two provider ids as data, not buried in a
		// sentence, so the row can show the hand-off as `from → to` at a glance.
		// JSON rather than a formatted string because this is the one message
		// whose meaning must survive being skimmed.
		const announceSwitch = () =>
			this.options.emitMessages([
				{
					ts: Date.now(),
					type: "say",
					say: "provider_failover",
					text: JSON.stringify({
						from: attempt.failedProviderId ?? "The provider",
						to: provider,
						fromModelId,
						toModelId: this.options.getSessionModelId?.() ?? modelId,
						fromRetryAt,
						summary: attempt.summary,
					} satisfies ProviderFailoverNotice),
					partial: false,
				},
			])

		const pendingRebuild = this.options.applyApiConfiguration(config, previous)
		// Automatic failover lets the old session's event handler finish while
		// the queued rebuild waits for that session to become idle.
		return this.resumeAfterSwitch(plan, attempt, pendingRebuild, resume, announceSwitch, authorization)
	}

	private reviewRebuild(
		{ provider, mode, modelId }: ProviderSwitchPlan,
		config: ApiConfiguration,
		authorization: SwitchAuthorization,
		policy: FailoverMode,
	): SwitchIssue | undefined {
		const issue = this.backupIssue(provider, config)
		if (issue) {
			return issue
		}
		// A failed rebuild can leave the previous provider running with a valid but unrelated model.
		if (this.options.getSessionProviderId) {
			const reported = this.options.getSessionProviderId()
			const observed = reported ? toLegacyApiProvider(reported) : undefined
			if (observed !== provider) {
				return {
					summary: observed
						? "The session is still using a different provider. Check your settings before retrying."
						: "Could not verify the session provider. Check your settings before retrying.",
					providerReview: { expected: provider, observed },
				}
			}
		}
		if (authorization === "automatic") {
			return policy === "ask"
				? { summary: "The switching mode changed to Ask first. Review the selected provider, then select Retry." }
				: undefined
		}
		const modelReview = this.reviewModel(provider, mode, config, modelId)
		if (modelReview) {
			return {
				summary: modelReview.observed
					? `The fallback model for ${provider} changed before the retry. Review the model, then select Retry.`
					: `Could not verify the fallback model for ${provider}. Check the model before retrying.`,
				modelReview,
			}
		}
		return undefined
	}

	/**
	 * Waits for the session rebuild and then resumes, outside the event handler.
	 *
	 * Manual recovery waits for the rebuilt session before dispatching the retry.
	 */
	private async resumeAfterSwitch(
		plan: ProviderSwitchPlan,
		attempt: FailoverAttempt,
		pendingRebuild: Promise<void> | void,
		resume: () => boolean,
		announceSwitch: () => void,
		authorization: SwitchAuthorization,
	): Promise<boolean> {
		const { provider, mode } = plan
		let issue: SwitchIssue | undefined
		try {
			if (pendingRebuild) {
				await pendingRebuild
			}
			await this.options.waitForPendingRebuilds()
			if (attempt.isCurrentTurn?.() === false) {
				return false
			}
			const config = this.options.getApiConfiguration()
			const active = mode === "plan" ? config.planModeApiProvider : config.actModeApiProvider
			const policy = this.options.getFailoverMode()
			if (this.options.getMode() !== mode || active !== provider) {
				issue = {
					summary: "The active provider or task mode changed during the switch. Review your settings before retrying.",
				}
			} else if (policy === "stop") {
				issue = { summary: "Provider Priority changed to Never switch before the retry." }
			} else {
				issue = this.reviewRebuild(plan, config, authorization, policy)
				if (!issue && resume()) {
					announceSwitch()
					return true
				}
			}
		} catch (error) {
			Logger.error(`[Failover] resume on ${provider} failed:`, error)
		}
		if ((attempt.onResumeFailed || authorization === "manual" || issue) && attempt.isCurrentTurn?.() !== false) {
			// A failed rebuild may reject before we can check the new session. Re-read
			// settings so a different mode or an explicit provider change wins.
			if (attempt.taskId && this.options.getMode() === mode && this.options.getFailoverMode() !== "stop") {
				try {
					const current = this.options.getApiConfiguration()
					const active = mode === "plan" ? current.planModeApiProvider : current.actModeApiProvider
					if (active === provider) {
						const runtime = this.options.getSessionProviderId?.()
						this.offerAlternatives(attempt, mode, active, current, runtime ? toLegacyApiProvider(runtime) : undefined)
					}
				} catch (error) {
					Logger.warn("[Failover] Could not prepare alternate providers:", error)
				}
			}
			const { summary, ...details } = issue ?? {
				summary: `Could not resume the request on ${provider}. Select Retry to continue.`,
			}
			this.announce(summary, details)
			attempt.onResumeFailed?.()
		}
		return false
	}
}
