import type { ClineMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { Logger } from "@/shared/services/Logger"
import type { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import { isAbortError, type SdkSessionLifecycle } from "./sdk-session-lifecycle"
import type { SdkTaskHistory } from "./sdk-task-history"
import { createTaskProxy, type TaskProxy } from "./task-proxy"

export interface SdkTaskControlCoordinatorOptions {
	sessions: SdkSessionLifecycle
	interactions: SdkInteractionCoordinator
	messages: SdkMessageCoordinator
	taskHistory: SdkTaskHistory
	getTask: () => TaskProxy | undefined
	setTask: (task: TaskProxy | undefined) => void
	onAskResponse: (text?: string, images?: string[], files?: string[]) => Promise<void>
	cancelPendingFollowups: () => AbortSignal
	setHistoryPhase: (phase: "completed" | "resumable") => void
	resetMessageTranslator: () => void
	postStateToWebview: () => Promise<void>
	/**
	 * Raise the cancel fence SYNCHRONOUSLY before aborting the SDK session: bump the epoch so any
	 * straggler events the SDK emits after the abort request carry the old epoch (and are dropped
	 * by the webview), and mark the active turn cancelled so the session-event coordinator
	 * suppresses its remaining DISPLAY output (usage is still accounted).
	 */
	raiseCancelFence?: () => void
}

export class SdkTaskControlCoordinator {
	private historyRequest = 0

	constructor(private readonly options: SdkTaskControlCoordinatorOptions) {}

	async cancelTask(): Promise<void> {
		this.historyRequest++
		this.options.cancelPendingFollowups()
		this.options.interactions.clearPending("Task cancelled")

		const task = this.options.getTask()
		const activeSession = this.options.sessions.getActiveSession()
		this.options.raiseCancelFence?.()
		if (!activeSession) {
			// During setup there may be neither a task proxy nor an SDK session yet.
			await this.options.postStateToWebview()
			return
		}

		const { sdkHost, sessionId } = activeSession
		const stillCancelled = this.options.sessions.invalidateTurn()

		try {
			await sdkHost.abort(sessionId)
		} catch (error) {
			if (!isAbortError(error)) {
				Logger.error("[SdkController] Failed to abort session:", error)
			} else {
				Logger.debug(`[SdkController] AbortError during cancelTask (expected): ${sessionId}`)
			}
		}

		if (!stillCancelled() || this.options.getTask() !== task) {
			return
		}
		this.options.sessions.setRunning(false)

		const resumeMessage: ClineMessage = {
			ts: Date.now(),
			type: "ask",
			ask: "resume_task",
			text: "",
			partial: false,
		}
		this.options.messages.appendAndEmit([resumeMessage], { type: "status", payload: { sessionId, status: "cancelled" } })

		await this.options.postStateToWebview()
		Logger.log(`[SdkController] Task cancelled: ${sessionId}`)
	}

	async clearTask(): Promise<AbortSignal> {
		this.historyRequest++
		const task = this.options.getTask()
		// Capture before awaiting teardown. A second start can supersede this one during the wait.
		const signal = this.options.cancelPendingFollowups()
		this.options.interactions.clearPending("Task cleared")

		await this.options.sessions.endActiveSession("clearTask")

		if (signal.aborted || this.options.getTask() !== task) {
			return signal.aborted ? signal : AbortSignal.abort()
		}
		if (task) {
			// SDK session persistence owns conversation history. Do not write classic
			// ui_messages.json here; history viewing reloads from SDK readMessages().
			this.options.messages.cancelPendingSave()
			task.messageStateHandler.clear()
			this.options.setTask(undefined)
		}

		this.options.resetMessageTranslator()
		return signal
	}

	/** A superseded request returns no item so the caller can skip navigation. */
	async showTaskWithId(taskId: string): Promise<HistoryItem | undefined> {
		const request = ++this.historyRequest
		const current = this.options.getTask()
		let expectedTask = current
		const isCurrent = () => request === this.historyRequest && this.options.getTask() === expectedTask
		try {
			const item = await this.options.taskHistory.findHistoryItem(taskId)
			if (!isCurrent()) {
				return
			}
			if (!item) {
				throw new Error(`Task not found in history: ${taskId}`)
			}

			// The on-disk transcript may still be behind an active response.
			const active = this.options.sessions.getActiveSession()
			if (current?.taskId === taskId && active?.sessionId === taskId && active.isRunning) {
				return item
			}

			// Keep the current transcript and session intact until the replacement is ready.
			const rawMessages = await this.options.taskHistory.getClineMessages(taskId)
			if (!isCurrent()) {
				return
			}
			const messages = this.options.messages.finalizeMessagesForSave(rawMessages)
			if (!messages.some((message) => message.ask !== "resume_task" && message.ask !== "resume_completed_task")) {
				throw new Error("Could not load the conversation history for this task")
			}
			const cleanedMessages = item.isLegacy
				? this.appendLegacyTaskWarningAndResumeMessage(messages)
				: this.appendFreshResumeMessage(messages)
			const task = createTaskProxy(
				taskId,
				(text?: string, images?: string[], files?: string[]) => this.options.onAskResponse(text, images, files),
				() => this.cancelTask(),
			)
			task.messageStateHandler.addMessages(cleanedMessages)

			this.options.cancelPendingFollowups()
			this.options.interactions.clearPending("Switched tasks")
			await this.options.sessions.endActiveSession("showTaskWithId")
			if (!isCurrent()) {
				return
			}
			this.options.messages.cancelPendingSave()
			this.options.resetMessageTranslator()
			this.options.setTask(task)
			expectedTask = task
			this.options.setHistoryPhase(cleanedMessages.at(-1)?.ask === "resume_completed_task" ? "completed" : "resumable")
			current?.messageStateHandler.clear()

			// One snapshot includes the full transcript, with no intermediate empty task.
			await this.options.postStateToWebview()
			return isCurrent() ? item : undefined
		} catch (error) {
			if (!isCurrent()) {
				return undefined
			}
			throw error
		}
	}

	private appendFreshResumeMessage(messages: ClineMessage[]): ClineMessage[] {
		const lastRelevantMessage = [...messages]
			.reverse()
			.find((m) => m.ask !== "resume_task" && m.ask !== "resume_completed_task")
		const resumeAsk = lastRelevantMessage?.ask === "completion_result" ? "resume_completed_task" : "resume_task"
		const cleanedMessages = messages.filter((m) => m.ask !== "resume_task" && m.ask !== "resume_completed_task")
		cleanedMessages.push({
			ts: Date.now(),
			type: "ask",
			ask: resumeAsk,
			text: "",
		})
		return cleanedMessages
	}

	private appendLegacyTaskWarningAndResumeMessage(messages: ClineMessage[]): ClineMessage[] {
		const cleanedMessages = messages.filter((m) => m.ask !== "resume_task" && m.ask !== "resume_completed_task")
		const now = Date.now()
		cleanedMessages.push(
			{
				ts: now,
				type: "say",
				say: "text",
				text: "⚠️ This is a legacy task. It may not work as well because tool names may have changed.",
			},
			{
				ts: now + 1,
				type: "ask",
				ask: "resume_task",
				text: "",
			},
		)
		return cleanedMessages
	}
}
