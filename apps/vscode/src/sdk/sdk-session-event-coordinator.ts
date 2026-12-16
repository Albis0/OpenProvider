import type { AgentEvent, CoreSessionEvent } from "@cline/core"
import { refreshClineRecommendedModels } from "@/core/controller/models/refreshClineRecommendedModels"
import type { StateManager } from "@/core/storage/StateManager"
import { CLINE_RECOMMENDED_MODELS_FALLBACK } from "@/shared/cline/recommended-models"
import type { ClineApiReqInfo, ClineMessage, TurnPhase } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import { isClineManagedProvider } from "@/shared/utils/cline"
import type { MessageTranslatorState, TranslationResult } from "./message-translator"
import { translateSessionEvent } from "./message-translator"
import { PROVIDER_FAILURE_ERROR_TYPE, PROVIDER_FAILURE_PHASE, type ProviderFailureTelemetry } from "./provider-failure-telemetry"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import type { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import type { SdkTaskHistory } from "./sdk-task-history"
import type { TaskProxy } from "./task-proxy"

function normalizeModelId(modelId: string): string {
	return modelId.trim().toLowerCase()
}

type AgentFailureTelemetry = Pick<ProviderFailureTelemetry, "sessionId" | "error" | "errorType"> | undefined

/**
 * True for a message that exists only to show `failureText` as a dead end.
 *
 * A single agent error fans out into three messages — the raw `say:"error"`,
 * the `api_req_started` row carrying `streamingFailedMessage`, and the
 * `ask:"api_req_failed"` retry prompt. When failover has already moved the
 * task onto another provider all three are stale, and leaving any of them
 * shows a failed request for a turn that is still running.
 *
 * Matched against the failure text rather than by message type alone, so an
 * unrelated tool error in the same batch is still the user's to see.
 */
function isFailureSurface(message: ClineMessage, failureTexts: ReadonlySet<string>): boolean {
	if (message.type === "say" && message.say === "error") {
		return message.text !== undefined && failureTexts.has(message.text)
	}
	if (message.type === "ask" && message.ask === "api_req_failed") {
		return message.text !== undefined && failureTexts.has(message.text)
	}
	if (message.type === "say" && message.say === "api_req_started" && message.text) {
		// Only the row that carries this failure; a normal request row for the
		// same turn must survive, or the transcript loses its request history.
		try {
			const { streamingFailedMessage } = JSON.parse(message.text) as ClineApiReqInfo
			return streamingFailedMessage !== undefined && failureTexts.has(streamingFailedMessage)
		} catch {
			return false
		}
	}
	return false
}

export interface SdkSessionEventCoordinatorOptions {
	messageTranslatorState: MessageTranslatorState
	sessions: SdkSessionLifecycle
	messages: SdkMessageCoordinator
	taskHistory: SdkTaskHistory
	getTask: () => TaskProxy | undefined
	postStateToWebview: () => Promise<void>
	stateManager?: StateManager
	translateSessionEvent?: (event: CoreSessionEvent, state: MessageTranslatorState) => TranslationResult
	isClineFreeModel?: () => Promise<boolean>
	/**
	 * Set the authoritative UI turn phase. Called as the agent streams (streaming), on a
	 * completed turn (completed if attempt_completion was used, else awaiting_followup), and on
	 * error. Optional for tests.
	 */
	setTurnPhase?: (phase: TurnPhase, anchorTs?: number) => void
	getTurnPhase?: () => TurnPhase
	captureProviderApiError?: (event: ProviderFailureTelemetry) => void
	onProviderTurnCompleted?: (sessionId: string) => void
	/**
	 * Offered every agent-level failure, so provider failover can act on it.
	 *
	 * This exists because the SDK does not throw provider errors — it publishes
	 * them as `agent_event` with `type: "error"` and the send promise resolves
	 * normally. Failover used to hang off `onSendError`, which only runs on a
	 * rejection, so for the exact class of error it was written for it was
	 * never called at all. Measured against NVIDIA on 2026-08-08: a real rate
	 * limit produced no switch and no notice.
	 *
	 * Hooked here rather than in a new listener because `getAgentFailureTelemetry`
	 * below already detects this event and extracts the message — the failure
	 * was always being seen, just only reported to telemetry.
	 *
	 * Returns true when the task was moved onto another provider, in which case
	 * the error is not surfaced: the turn is still alive.
	 */
	handleProviderFailure?: (failure: { error: unknown; sessionId: string }) => Promise<boolean>
}

export class SdkSessionEventCoordinator {
	private readonly translateSessionEvent: (event: CoreSessionEvent, state: MessageTranslatorState) => TranslationResult

	constructor(private readonly options: SdkSessionEventCoordinatorOptions) {
		this.translateSessionEvent = options.translateSessionEvent ?? translateSessionEvent
	}

	async handleSessionEvent(event: CoreSessionEvent): Promise<void> {
		this.logQueueEvents(event)

		const activeSession = this.options.sessions.getActiveSession()
		if (!activeSession || event.payload.sessionId !== activeSession.sessionId) {
			Logger.debug(
				`[SdkController] Ignoring stale SDK event for session ${event.payload.sessionId}; active=${activeSession?.sessionId ?? "none"}`,
			)
			return
		}

		if (event.type === "status" && event.payload.status === "idle") {
			// Queued prompts have no outstanding send promise when their turn ends.
			// The SDK's idle event releases any rebuild waiting on that turn.
			this.options.sessions.setRunning(false)
			return
		}

		if (event.type === "pending_prompts") {
			this.options.postStateToWebview().catch((err) => {
				Logger.error("[SdkController] Failed to post pending-prompt state update:", err)
			})
		}

		// Abort can race a prompt that was already drained from the SDK queue.
		if (event.type === "pending_prompt_submitted" && this.options.getTurnPhase?.() === "resumable") {
			return
		}
		const result = this.translateSessionEvent(event, this.options.messageTranslatorState)
		if (
			result.turnComplete &&
			event.type === "agent_event" &&
			event.payload.event.type === "done" &&
			event.payload.event.reason === "completed" &&
			event.payload.event.iterations > 0 &&
			!event.payload.event.parentAgentId &&
			this.options.getTurnPhase?.() !== "resumable"
		) {
			this.options.onProviderTurnCompleted?.(activeSession.sessionId)
		}
		const agentFailure = this.getAgentFailureTelemetry(event)
		if (agentFailure && this.options.getTurnPhase?.() === "resumable") {
			// Keep usage accounting below, but do not retry a turn the user stopped.
			result.messages = []
		} else if (agentFailure && !this.options.messageTranslatorState.isSuppressedToolApprovalDenial(agentFailure.error)) {
			this.options.captureProviderApiError?.({
				sessionId: agentFailure.sessionId,
				error: agentFailure.error,
				errorType: agentFailure.errorType,
				failurePhase: PROVIDER_FAILURE_PHASE.STREAMING,
			})

			// Awaited on purpose: whether the error is shown depends on the
			// answer, and in "ask" mode this blocks on the user. That is safe
			// here — the reply arrives over the webview's gRPC channel, not
			// through this event stream, so it cannot deadlock on itself.
			const switched = await this.handleProviderFailure(agentFailure.error, event.payload.sessionId)
			if (this.options.sessions.getActiveSession() !== activeSession || this.options.getTurnPhase?.() === "resumable") {
				return
			}
			if (switched) {
				// Keep the turn open while the fallback rebuild waits for the SDK
				// to finish saving the failed run and become idle.
				//
				// An agent error is translated into three separate messages, not
				// one: `say:"error"` from the tool path, `say:"api_req_started"`
				// carrying `streamingFailedMessage` (the red text), and
				// `ask:"api_req_failed"` (the Retry prompt). Filtering only the
				// first — as this did at first — left the user looking at a failed
				// request and a Retry button for a turn that had already moved on
				// and was still running. Measured on Gemini, 2026-08-09.
				const failureTexts = new Set<string>()
				const error = agentFailure.error
				const rawText = error instanceof Error ? error.message : typeof error === "string" ? error : undefined
				if (rawText !== undefined) {
					failureTexts.add(rawText)
				}
				for (const message of result.messages) {
					if (message.type === "ask" && message.ask === "api_req_failed" && message.text !== undefined) {
						failureTexts.add(message.text)
					}
				}
				result.messages = result.messages.filter((message) => !isFailureSurface(message, failureTexts))
				result.turnComplete = false
			}
		}
		if (event.type === "pending_prompt_submitted") {
			// Steer can be consumed inside an existing turn. Only a new turn resets failover.
			if (event.payload.delivery === "queue" || !activeSession.isRunning) {
				this.options.sessions.beginTurn(activeSession.sessionId)
				this.options.messageTranslatorState.clearTurnOutcome()
			}
			this.options.sessions.setRunning(true)
			this.options.setTurnPhase?.(PROVIDER_FAILURE_PHASE.STREAMING)
		}
		const zeroCostPromise = this.zeroCostForFreeClineModel(result)
		if (zeroCostPromise) {
			await zeroCostPromise
		}

		if (!activeSession.isRunning && result.messages.length > 0) {
			result.messages = result.messages.filter(
				(m) => !(m.type === "ask" && (m.ask === "completion_result" || m.ask === "resume_completed_task")),
			)
		}

		if (result.messages.length > 0) {
			this.options.messages.appendAndEmit(result.messages, event)
		}

		if (activeSession) {
			if (result.sessionEnded || result.turnComplete) {
				const failedAsk = result.messages.find((message) => message.type === "ask" && message.ask === "api_req_failed")
				// Authoritative UI phase at turn end. If the completion tool was used this turn
				// the phase is "completed" (green box + Start New Task); otherwise the agent
				// simply stopped and is waiting for the user ("awaiting_followup"). Error turns
				// are surfaced as the error phase. The webview reads this, not the array tail.
				//
				// The send promise can settle while the user answers a failover prompt.
				// Keep the Retry state when they decline and preserve Resume after cancellation.
				const wasCancelled = this.options.getTurnPhase?.() === "resumable"
				if (wasCancelled || (!failedAsk && !activeSession.isRunning)) {
					Logger.debug("[SdkController] turn-complete straggler after cancel; preserving resumable phase")
				} else if (failedAsk) {
					this.options.setTurnPhase?.("error", failedAsk.ts)
				} else if (this.options.messageTranslatorState.wasAttemptCompletionSeen()) {
					this.options.setTurnPhase?.("completed")
				} else {
					this.options.setTurnPhase?.("awaiting_followup")
				}

				this.options.sessions.setRunning(false)
			}

			if (result.usage && activeSession.startResult) {
				Promise.resolve(
					this.options.taskHistory.updateTaskUsage(
						this.options.getTask()?.taskId ?? this.options.sessions.getActiveSession()?.sessionId,
						result.usage,
					),
				).catch((error) => {
					Logger.error("[SdkController] Failed to persist task usage:", error)
				})
			}
		}

		// Post state when there are messages to ship OR when the turn ended. A clean turn end's
		// `done` event carries no transcript message, yet the authoritative phase just changed to
		// completed/awaiting_followup/error above; without posting here the webview would stay on
		// the prior phase (footer stuck on the streaming/scroll state). The webview reducer gates
		// turnState by seq, so an extra no-message post is safe.
		if (
			result.messages.length > 0 ||
			result.sessionEnded ||
			result.turnComplete ||
			event.type === "pending_prompt_submitted"
		) {
			this.options.postStateToWebview().catch((err) => {
				Logger.error("[SdkController] Failed to post state after event:", err)
			})
		}
	}

	/**
	 * Runs failover for an agent failure, swallowing its own errors.
	 *
	 * A failover that throws must never take down event processing: the user
	 * would lose the error message *and* the turn, which is strictly worse than
	 * the rate limit that started it.
	 */
	private async handleProviderFailure(error: unknown, sessionId: string): Promise<boolean> {
		if (!this.options.handleProviderFailure) {
			return false
		}
		try {
			return await this.options.handleProviderFailure({ error, sessionId })
		} catch (failoverError) {
			Logger.error("[SdkController] Provider failover threw; surfacing the original error:", failoverError)
			return false
		}
	}

	private getAgentFailureTelemetry(event: CoreSessionEvent): AgentFailureTelemetry {
		if (event.type !== "agent_event") {
			return undefined
		}

		const agentEvent: AgentEvent = event.payload.event
		if (
			(agentEvent.type !== "error" && agentEvent.type !== "done") ||
			agentEvent.parentAgentId ||
			this.options.messageTranslatorState.hasRunningSpawnAgents()
		) {
			return undefined
		}
		if (agentEvent.type === "error") {
			if (agentEvent.recoverable || agentEvent.error == null) {
				return undefined
			}
			return {
				sessionId: event.payload.sessionId,
				error: agentEvent.error,
				errorType: PROVIDER_FAILURE_ERROR_TYPE.SDK_AGENT_ERROR,
			}
		}
		if (agentEvent.reason === "error") {
			const errorMessage = agentEvent.text.trim() || "SDK agent finished with error"
			return {
				sessionId: event.payload.sessionId,
				error: errorMessage,
				errorType: PROVIDER_FAILURE_ERROR_TYPE.SDK_AGENT_DONE_ERROR,
			}
		}
		return undefined
	}

	private zeroCostForFreeClineModel(result: TranslationResult): Promise<void> | undefined {
		const hasUsageCost = typeof result.usage?.totalCost === "number" && result.usage.totalCost !== 0
		const hasMessageCost = result.messages.some((message) => {
			if (message.type !== "say" || message.say !== "api_req_started" || !message.text) {
				return false
			}
			try {
				const info = JSON.parse(message.text) as ClineApiReqInfo
				return typeof info.cost === "number" && info.cost !== 0
			} catch {
				return false
			}
		})

		if (!hasUsageCost && !hasMessageCost) {
			return undefined
		}

		return (async () => {
			if (!(await this.isCurrentClineModelFree())) {
				return
			}

			if (result.usage) {
				result.usage = { ...result.usage, totalCost: 0 }
			}

			result.messages = result.messages.map((message) => {
				if (message.type !== "say" || message.say !== "api_req_started" || !message.text) {
					return message
				}
				try {
					const info = JSON.parse(message.text) as ClineApiReqInfo
					if (typeof info.cost !== "number") {
						return message
					}
					return {
						...message,
						text: JSON.stringify({ ...info, cost: 0 } satisfies ClineApiReqInfo),
					}
				} catch {
					return message
				}
			})
		})()
	}

	private async isCurrentClineModelFree(): Promise<boolean> {
		if (this.options.isClineFreeModel) {
			return this.options.isClineFreeModel()
		}

		const stateManager = this.options.stateManager
		if (!stateManager) {
			return false
		}

		try {
			const apiConfig = stateManager.getApiConfiguration()
			const mode = stateManager.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act"
			const provider = mode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider
			// Free models are also selectable on ClinePass — they ride usage billing at $0
			if (!isClineManagedProvider(provider)) {
				return false
			}

			const modelId = this.getCurrentClineModelId()
			if (!modelId) {
				return false
			}

			const normalizedModelId = normalizeModelId(modelId)
			const models = await refreshClineRecommendedModels()
			const freeIds = models.free.map((model) => normalizeModelId(model.id)).filter(Boolean)
			const resolvedFreeIds =
				freeIds.length > 0 ? freeIds : CLINE_RECOMMENDED_MODELS_FALLBACK.free.map((model) => normalizeModelId(model.id))
			return resolvedFreeIds.includes(normalizedModelId)
		} catch (error) {
			Logger.error("[SdkController] Failed to check Cline free model list:", error)
			const modelId = this.getCurrentClineModelId()
			if (!modelId) {
				return false
			}
			const fallbackFreeIds = CLINE_RECOMMENDED_MODELS_FALLBACK.free.map((model) => normalizeModelId(model.id))
			return fallbackFreeIds.includes(normalizeModelId(modelId))
		}
	}

	private getCurrentClineModelId(): string | undefined {
		const stateManager = this.options.stateManager
		if (!stateManager) {
			return undefined
		}
		const apiConfig = stateManager.getApiConfiguration()
		const mode = stateManager.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act"
		const provider = mode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider
		if (provider === "cline-pass") {
			return mode === "plan" ? apiConfig.planModeClinePassModelId : apiConfig.actModeClinePassModelId
		}
		return mode === "plan" ? apiConfig.planModeClineModelId : apiConfig.actModeClineModelId
	}

	private logQueueEvents(event: CoreSessionEvent): void {
		if (event.type === "pending_prompts") {
			const count = event.payload.prompts.length
			Logger.log(
				`[SdkController] Pending prompts updated: ${count} prompt(s) in queue for session ${event.payload.sessionId}`,
			)
			return
		}

		if (event.type === "pending_prompt_submitted") {
			Logger.log(
				`[SdkController] Pending prompt submitted: "${event.payload.prompt.substring(0, 80)}" for session ${event.payload.sessionId}`,
			)
		}
	}
}
