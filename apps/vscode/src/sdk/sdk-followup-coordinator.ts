import { CLINE_ACCOUNT_AUTH_ERROR_MESSAGE } from "@shared/cline/api"
import type { ClineMessage, TurnPhase } from "@shared/ExtensionMessage"
import type { Mode } from "@shared/storage/types"
import type { ClineAskResponse } from "@shared/WebviewMessage"
import type { StateManager } from "@/core/storage/StateManager"
import { Logger } from "@/shared/services/Logger"
import type { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import type { SdkSessionConfigBuilder } from "./sdk-session-config-builder"
import type { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import { ensureConversationHistory } from "./sdk-session-rebuild"
import { historyItemToSessionMetadata, type SdkTaskHistory } from "./sdk-task-history"
import type { SdkInitialMessages } from "./session-host"
import type { TaskProxy } from "./task-proxy"
import { resolveTaskWorkspace, sessionWorkspace } from "./workspace-root"

export const TASK_RESUMPTION_PROMPT = "[TASK RESUMPTION] Please continue where you left off."

export interface SdkFollowupCoordinatorOptions {
	stateManager: StateManager
	interactions: SdkInteractionCoordinator
	sessions: SdkSessionLifecycle
	messages: SdkMessageCoordinator
	taskHistory: SdkTaskHistory
	sessionConfigBuilder: SdkSessionConfigBuilder
	getTask: () => TaskProxy | undefined
	getWorkspaceRoot: () => Promise<string>
	resolveContextMentions: (text: string, taskRoot?: string) => Promise<string>
	isClineManagedProviderActive: () => boolean
	emitClineAuthError: () => void
	resetMessageTranslator: () => void
	postStateToWebview: () => Promise<void>
	/** Resolves once no session rebuild is in flight. */
	waitForPendingRebuilds: () => Promise<void>
	/**
	 * Called when resuming a task fails. askResponse moved the turn phase to
	 * streaming before delegating here, so the failure must move it to a
	 * terminal phase or the footer stays stuck on Thinking/Cancel.
	 */
	onResumeFailed: () => void
}

export class SdkFollowupCoordinator {
	// Only serialize preparation through dispatch. Approval answers must bypass this wait.
	private submissions = new WeakMap<TaskProxy, Promise<void>>()
	private preparation = new AbortController()
	private initialSubmission?: Promise<string | undefined>

	constructor(private readonly options: SdkFollowupCoordinatorOptions) {}

	/** Cancel unsent work, then share the next signal with task startup. */
	cancelPending(): AbortSignal {
		this.preparation.abort()
		this.preparation = new AbortController()
		this.initialSubmission = undefined
		// A new submission must not wait on a cancelled file read.
		this.submissions = new WeakMap()
		return this.preparation.signal
	}

	/** Startup resolves on first dispatch, without waiting for the model's response. */
	async trackInitialSubmission(start: Promise<string | undefined>): Promise<string | undefined> {
		// A slow file read may finish long after cancellation. Release the UI and
		// queued callers immediately while the startup signal prevents a late send.
		const { signal } = this.preparation
		let cancel!: () => void
		const cancelled = new Promise<undefined>((resolve) => {
			cancel = () => resolve(undefined)
		})
		signal.addEventListener("abort", cancel, { once: true })
		const pending = Promise.race([start, cancelled])
		this.initialSubmission = pending
		try {
			return await pending
		} finally {
			signal.removeEventListener("abort", cancel)
			if (this.initialSubmission === pending) {
				this.initialSubmission = undefined
			}
		}
	}

	async askResponse(
		prompt?: string,
		images?: string[],
		files?: string[],
		askResponse?: ClineAskResponse,
		turnPhaseAtSubmit?: TurnPhase,
	): Promise<void> {
		if (this.options.interactions.resolvePendingToolApproval(prompt, askResponse, images, files)) {
			return
		}

		if (this.options.interactions.resolvePendingAskQuestion(prompt)) {
			return
		}

		const task = this.options.getTask()
		const { signal } = this.preparation
		const initial = this.initialSubmission
		const submit = async () => {
			if (initial && !signal.aborted) {
				const id = await initial
				if (!signal.aborted && this.options.getTask() === task && (!id || id !== task?.taskId)) {
					throw new Error("The initial message could not be sent. Please retry the task.")
				}
			}
			if (signal.aborted || this.options.getTask() !== task) {
				return
			}
			try {
				await this.sendFollowup(signal, task, prompt, images, files, turnPhaseAtSubmit)
			} catch (error) {
				if (!signal.aborted) {
					throw error
				}
			}
		}
		if (!task) {
			return submit()
		}
		const previous = this.submissions.get(task)
		const pending = previous ? previous.then(submit, submit) : submit()
		this.submissions.set(task, pending)
		try {
			await pending
		} finally {
			if (this.submissions.get(task) === pending) {
				this.submissions.delete(task)
			}
		}
	}

	private async sendFollowup(
		signal: AbortSignal,
		task: TaskProxy | undefined,
		prompt?: string,
		images?: string[],
		files?: string[],
		turnPhaseAtSubmit?: TurnPhase,
	): Promise<void> {
		let activeSession = this.options.sessions.getActiveSession()
		const submittedDuringActiveTurn = turnPhaseAtSubmit === "streaming" || turnPhaseAtSubmit === "awaiting_approval"
		const isActiveTurnInProgress = () => !!activeSession && (activeSession.isRunning || submittedDuringActiveTurn)
		if (!isActiveTurnInProgress()) {
			// Rebuilds replace the active session. Wait before choosing the host so
			// this follow-up cannot be sent to the session being replaced.
			await this.options.waitForPendingRebuilds()
			if (signal.aborted || this.options.getTask() !== task) {
				return
			}
			activeSession = this.options.sessions.getActiveSession()
		}
		if (!isActiveTurnInProgress() && task) {
			await this.tryResumeSessionFromTask(signal, task.taskId, prompt, images, files)
			return
		}

		if (!activeSession) {
			Logger.error("[SdkController] askResponse: No active session")
			return
		}

		const { sdkHost, sessionId } = activeSession
		const shouldQueue = isActiveTurnInProgress()
		const delivery = shouldQueue ? ("queue" as const) : undefined

		if (shouldQueue) {
			Logger.log(`[SdkController] Session is running - queuing follow-up message for session: ${sessionId}`)
		}

		const resolvedPrompt = prompt ? await this.options.resolveContextMentions(prompt) : ""
		if (signal.aborted || this.options.getTask() !== task || this.options.sessions.getActiveSession() !== activeSession) {
			return
		}
		if (!shouldQueue) {
			this.options.sessions.setRunning(true)
			this.emitUserFeedback(sessionId, prompt, images, files)
			this.options.resetMessageTranslator()
		}
		this.options.sessions.fireAndForgetSend(sdkHost, sessionId, resolvedPrompt, images, files, delivery)
	}

	private async tryResumeSessionFromTask(
		signal: AbortSignal,
		taskId: string,
		prompt?: string,
		images?: string[],
		files?: string[],
	): Promise<void> {
		const task = this.options.getTask()
		try {
			await this.resumeSessionFromTask(signal, taskId, prompt, images, files)
		} catch (error) {
			if (signal.aborted || this.options.getTask() !== task) {
				return
			}
			Logger.error("[SdkController] Failed to resume session from task:", error)

			const errorMsg = error instanceof Error ? error.message : String(error)
			const isClineAuth =
				this.options.isClineManagedProviderActive() &&
				(errorMsg.includes(CLINE_ACCOUNT_AUTH_ERROR_MESSAGE) ||
					errorMsg.toLowerCase().includes("missing api key") ||
					errorMsg.toLowerCase().includes("unauthorized"))

			if (isClineAuth) {
				this.options.emitClineAuthError()
			} else {
				this.options.messages.emitSessionEvents(
					[
						{
							ts: Date.now(),
							type: "say",
							say: "error",
							text: `Failed to resume task: ${errorMsg}`,
							partial: false,
						},
					],
					{ type: "status", payload: { sessionId: taskId, status: "error" } },
				)
			}
			this.options.onResumeFailed()
			await this.options.postStateToWebview()
		}
	}

	private async resumeSessionFromTask(
		signal: AbortSignal,
		taskId: string,
		prompt?: string,
		images?: string[],
		files?: string[],
	): Promise<void> {
		Logger.log(`[SdkController] Resuming session from task: ${taskId}`)

		const task = this.options.getTask()
		const active = this.options.sessions.getActiveSession()
		const historyItem = await this.options.taskHistory.findHistoryItem(taskId)
		signal.throwIfAborted()
		const live = sessionWorkspace(active?.sessionId === taskId ? active.startResult : undefined)
		const workspace = await resolveTaskWorkspace(
			{
				cwd: live.cwd || historyItem?.cwdOnTaskInitialization,
				workspaceRoot: live.workspaceRoot || historyItem?.workspaceRoot,
			},
			this.options.getWorkspaceRoot,
		)

		signal.throwIfAborted()
		const modeValue = this.options.stateManager.getGlobalSettingsKey("mode")
		const mode: Mode = modeValue === "plan" || modeValue === "act" ? modeValue : "act"
		const config = await this.options.sessionConfigBuilder.build({ ...workspace, mode })
		signal.throwIfAborted()
		config.sessionId = taskId

		const isLegacyTask = historyItem?.isLegacy ?? (await this.options.taskHistory.isLegacyTask(taskId))
		const persistedInitialMessages = await this.options.taskHistory.readResumeMessages(taskId, isLegacyTask)
		signal.throwIfAborted()
		const initialMessages = isLegacyTask
			? await this.options.taskHistory.getLegacyResumeInitialMessages(taskId, persistedInitialMessages)
			: persistedInitialMessages

		Logger.log(`[SdkController] Resuming with ${initialMessages?.length ?? 0} initial messages`)

		if (signal.aborted || this.options.getTask() !== task || this.options.sessions.getActiveSession() !== active) {
			return
		}
		ensureConversationHistory(task, taskId, initialMessages)
		const effectivePrompt =
			prompt?.trim() ||
			(historyItem
				? `[TASK RESUMPTION] This task was interrupted. It may or may not be complete, so please reassess the task context. The conversation history has been preserved. New instructions from the user: ${historyItem.task}`
				: TASK_RESUMPTION_PROMPT)
		// Resolve before replacing the session or echoing a message that might never be sent.
		const resolvedPrompt = await this.options.resolveContextMentions(
			effectivePrompt,
			workspace.workspaceRoot || workspace.cwd,
		)
		if (signal.aborted || this.options.getTask() !== task || this.options.sessions.getActiveSession() !== active) {
			return
		}
		const { startResult, sdkHost } = await this.options.sessions.startNewSession(
			{
				config,
				interactive: true,
				...(initialMessages ? { initialMessages: initialMessages as SdkInitialMessages } : {}),
				...(historyItem ? { sessionMetadata: historyItemToSessionMetadata(historyItem, config.modelId) } : {}),
			},
			signal,
		)

		if (signal.aborted || this.options.getTask() !== task) {
			return
		}
		if (task && task.taskId !== startResult.sessionId) {
			task.taskId = startResult.sessionId
		}

		this.options.resetMessageTranslator()

		if (historyItem) {
			const resumed = this.options.sessions.getActiveSession()
			await this.options.taskHistory
				.updateTaskHistoryItem({ ...historyItem, ts: Date.now(), modelId: config.modelId })
				.catch((error) => Logger.warn("[SdkController] Failed to refresh resumed task metadata:", error))
			if (signal.aborted || this.options.getTask() !== task || this.options.sessions.getActiveSession() !== resumed) {
				return
			}
		}

		this.emitUserFeedback(startResult.sessionId, prompt, images, files)
		this.options.sessions.fireAndForgetSend(sdkHost, startResult.sessionId, resolvedPrompt, images, files)
		// A failed UI refresh must not turn a dispatched request into a retry.
		await this.options
			.postStateToWebview()
			.catch((error) => Logger.warn("[SdkController] Failed to post resumed task:", error))
	}

	private emitUserFeedback(sessionId: string, prompt?: string, images?: string[], files?: string[]): void {
		const hasPrompt = !!prompt?.trim()
		const hasImages = !!images?.length
		const hasFiles = !!files?.length
		if (!hasPrompt && !hasImages && !hasFiles) {
			return
		}

		const userMessage: ClineMessage = {
			ts: Date.now(),
			type: "say",
			say: "user_feedback",
			text: prompt ?? "",
			images,
			files,
			partial: false,
		}
		this.options.messages.appendAndEmit([userMessage], {
			type: "status",
			payload: { sessionId, status: "running" },
		})
	}
}
