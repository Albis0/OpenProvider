import type { ClineMessage } from "@shared/ExtensionMessage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { SdkTaskControlCoordinator, type SdkTaskControlCoordinatorOptions } from "./sdk-task-control-coordinator"

vi.mock("@/shared/services/Logger", () => ({
	Logger: {
		debug: vi.fn(),
		error: vi.fn(),
		log: vi.fn(),
		warn: vi.fn(),
	},
}))

describe("SdkTaskControlCoordinator", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("cancels the active session and emits a resume task ask", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		await coordinator.cancelTask()

		expect(options.interactions.clearPending).toHaveBeenCalledWith("Task cancelled")
		expect(options.cancelPendingFollowups).toHaveBeenCalledOnce()
		expect(activeSession.sdkHost.abort).toHaveBeenCalledWith("session-123")
		expect(options.sessions.setRunning).toHaveBeenCalledWith(false)
		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[expect.objectContaining({ type: "ask", ask: "resume_task" })],
			{ type: "status", payload: { sessionId: "session-123", status: "cancelled" } },
		)
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("raises the cancel fence BEFORE aborting the session (so stragglers are fenced)", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		const order: string[] = []
		;(options.raiseCancelFence as ReturnType<typeof vi.fn>).mockImplementation(() => order.push("fence"))
		;(activeSession.sdkHost.abort as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			order.push("abort")
		})

		await coordinator.cancelTask()

		expect(options.raiseCancelFence).toHaveBeenCalledOnce()
		expect(order).toEqual(["fence", "abort"])
	})

	it("refreshes the UI when the first task is cancelled before its proxy exists", async () => {
		const { coordinator, options } = makeCoordinator()
		await coordinator.cancelTask()
		expect(options.cancelPendingFollowups).toHaveBeenCalledOnce()
		expect(options.raiseCancelFence).toHaveBeenCalledOnce()
		expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("cancels a history resume before a session exists and refreshes the footer", async () => {
		const { coordinator, options } = makeCoordinator({ task: makeTask("history") })
		await coordinator.cancelTask()
		expect(options.cancelPendingFollowups).toHaveBeenCalledOnce()
		expect(options.raiseCancelFence).toHaveBeenCalledOnce()
		expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it.each(["turn", "task"])("ignores a late abort after a new %s takes over", async (replacement) => {
		const activeSession = makeActiveSession()
		const { coordinator, options, state } = makeCoordinator({ activeSession, task: makeTask("old") })
		let current = true
		options.sessions.invalidateTurn.mockReturnValue(() => current)
		const cancelling = coordinator.cancelTask()
		if (replacement === "turn") {
			current = false
		} else {
			state.task = makeTask("new")
		}
		await cancelling
		expect(options.sessions.setRunning).not.toHaveBeenCalled()
		expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		expect(options.postStateToWebview).not.toHaveBeenCalled()
	})

	it("clears the active session and task proxy without writing classic UI message persistence", async () => {
		const activeSession = makeActiveSession()
		const task = makeTask("task-1", [{ ts: 1, type: "say", say: "text", text: "hi", partial: true }])
		const { coordinator, options, state } = makeCoordinator({ activeSession, task })

		await coordinator.clearTask()

		expect(options.interactions.clearPending).toHaveBeenCalledWith("Task cleared")
		expect(options.cancelPendingFollowups).toHaveBeenCalledOnce()
		expect(options.sessions.endActiveSession).toHaveBeenCalledWith("clearTask")
		expect(options.messages.finalizeMessagesForSave).not.toHaveBeenCalled()
		expect(options.messages.cancelPendingSave).toHaveBeenCalledOnce()
		expect(task.messageStateHandler.clear).toHaveBeenCalledOnce()
		expect(state.task).toBeUndefined()
		expect(options.resetMessageTranslator).toHaveBeenCalledOnce()
	})

	it("captures the start signal before teardown and invalidates it when another task wins", async () => {
		const { coordinator, options } = makeCoordinator()
		const first = new AbortController()
		const second = new AbortController()
		vi.mocked(options.cancelPendingFollowups)
			.mockReturnValueOnce(first.signal)
			.mockImplementationOnce(() => {
				first.abort()
				return second.signal
			})
		const a = coordinator.clearTask()
		const b = coordinator.clearTask()
		expect((await a).aborted).toBe(true)
		expect(await b).toBe(second.signal)
		expect(options.resetMessageTranslator).toHaveBeenCalledOnce()
	})

	it("shows a task by creating a proxy, loading messages, and appending a fresh resume ask", async () => {
		const existingTask = makeTask("old-task")
		const activeSession = makeActiveSession()
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
		]
		const { coordinator, options, state } = makeCoordinator({
			activeSession,
			task: existingTask,
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
		})

		await expect(coordinator.showTaskWithId("task-1")).resolves.toMatchObject({ id: "task-1" })

		expect(options.taskHistory.findHistoryItem).toHaveBeenCalledWith("task-1")
		expect(options.sessions.endActiveSession).toHaveBeenCalledWith("showTaskWithId")
		expect(options.interactions.clearPending).toHaveBeenCalledWith("Switched tasks")
		expect(options.messages.cancelPendingSave).toHaveBeenCalledOnce()
		expect(options.setHistoryPhase).toHaveBeenCalledWith("completed")
		expect(options.cancelPendingFollowups).toHaveBeenCalledOnce()
		expect(existingTask.messageStateHandler.clear).toHaveBeenCalledOnce()
		expect(options.resetMessageTranslator).toHaveBeenCalledOnce()
		expect(state.task?.taskId).toBe("task-1")
		expect(options.taskHistory.getClineMessages).toHaveBeenCalledWith("task-1")
		expect(state.task?.messageStateHandler.getClineMessages()).toEqual([
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
			expect.objectContaining({ type: "ask", ask: "resume_completed_task" }),
		])
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("shows a legacy task with a warning and a resume ask", async () => {
		const legacyMessages: ClineMessage[] = [{ ts: 1, type: "say", say: "task", text: "legacy task" }]
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: legacyMessages,
			isLegacyTask: true,
		})

		await coordinator.showTaskWithId("legacy-task")

		expect(options.taskHistory.isLegacyTask).not.toHaveBeenCalled()
		expect(options.setHistoryPhase).toHaveBeenCalledWith("resumable")
		expect(state.task?.messageStateHandler.getClineMessages()).toEqual([
			{ ts: 1, type: "say", say: "task", text: "legacy task" },
			expect.objectContaining({
				type: "say",
				say: "text",
				text: expect.stringContaining("legacy task"),
			}),
			expect.objectContaining({ type: "ask", ask: "resume_task" }),
		])
	})

	it("does not show a task that is missing from history", async () => {
		const { coordinator, options } = makeCoordinator({ hasHistoryItem: false })

		await expect(coordinator.showTaskWithId("missing-task")).rejects.toThrow("Task not found")

		expect(options.cancelPendingFollowups).not.toHaveBeenCalled()
		expect(options.setTask).not.toHaveBeenCalled()
		expect(options.taskHistory.getClineMessages).not.toHaveBeenCalled()
	})

	it("keeps the live session when its own history row is selected", async () => {
		const task = makeTask("session-123")
		const { coordinator, options, state } = makeCoordinator({ task, activeSession: makeActiveSession() })
		await expect(coordinator.showTaskWithId("session-123")).resolves.toMatchObject({ id: "session-123" })
		expect(state.task).toBe(task)
		expect(options.taskHistory.getClineMessages).not.toHaveBeenCalled()
		expect(options.sessions.endActiveSession).not.toHaveBeenCalled()
		expect(options.cancelPendingFollowups).not.toHaveBeenCalled()
		expect(options.setHistoryPhase).not.toHaveBeenCalled()
	})

	it.each([
		"unreadable",
		"empty",
		"only resume controls",
	])("preserves the current conversation if history is %s", async (kind) => {
		const task = makeTask("old")
		const { coordinator, options, state } = makeCoordinator({ task, activeSession: makeActiveSession() })
		if (kind === "unreadable") {
			options.taskHistory.getClineMessages.mockRejectedValueOnce(new Error("read failed"))
		} else if (kind === "only resume controls") {
			options.taskHistory.getClineMessages.mockResolvedValueOnce([{ ts: 1, type: "ask", ask: "resume_task" }])
		}
		await expect(coordinator.showTaskWithId("other")).rejects.toThrow()
		expect(state.task).toBe(task)
		expect(task.messageStateHandler.clear).not.toHaveBeenCalled()
		expect(options.cancelPendingFollowups).not.toHaveBeenCalled()
		expect(options.interactions.clearPending).not.toHaveBeenCalled()
		expect(options.sessions.endActiveSession).not.toHaveBeenCalled()
		expect(options.resetMessageTranslator).not.toHaveBeenCalled()
		expect(options.postStateToWebview).not.toHaveBeenCalled()
	})

	it("ignores a slow metadata lookup when another conversation was selected", async () => {
		const { coordinator, options, state } = makeCoordinator({
			clineMessages: [{ ts: 1, type: "say", say: "task", text: "B" }],
		})
		let finish!: () => void
		options.taskHistory.findHistoryItem.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = () => resolve({ id: "A" })
			}),
		)
		const first = coordinator.showTaskWithId("A")
		await coordinator.showTaskWithId("B")
		finish()
		await expect(first).resolves.toBeUndefined()
		expect(state.task?.taskId).toBe("B")
		expect(options.taskHistory.getClineMessages).toHaveBeenCalledOnce()
		expect(options.taskHistory.getClineMessages).toHaveBeenCalledWith("B")
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it.each(["select", "clear", "cancel", "late error"])("discards an outstanding transcript after %s", async (action) => {
		const old = makeTask("old")
		const messages: ClineMessage[] = [{ ts: 1, type: "say", say: "task", text: "hello" }]
		const { coordinator, options, state } = makeCoordinator({ task: old, clineMessages: messages })
		let finish!: () => void
		options.taskHistory.getClineMessages.mockReturnValueOnce(
			new Promise((resolve, reject) => {
				finish = () => (action === "late error" ? reject(new Error("stale")) : resolve(messages))
			}),
		)
		const first = coordinator.showTaskWithId("A")
		await Promise.resolve()
		expect(options.taskHistory.getClineMessages).toHaveBeenCalledWith("A")
		expect(old.messageStateHandler.clear).not.toHaveBeenCalled()
		expect(options.sessions.endActiveSession).not.toHaveBeenCalled()
		if (action === "clear") {
			await coordinator.clearTask()
		} else if (action === "cancel") {
			await coordinator.cancelTask()
		} else {
			await coordinator.showTaskWithId("B")
		}
		finish()
		await expect(first).resolves.toBeUndefined()
		expect(state.task?.taskId).toBe(action === "clear" ? undefined : action === "cancel" ? "old" : "B")
		expect(options.setHistoryPhase).toHaveBeenCalledTimes(action === "clear" || action === "cancel" ? 0 : 1)
	})

	it("ignores a failed state update when another task replaced the loaded conversation", async () => {
		const { coordinator, options, state } = makeCoordinator({
			clineMessages: [{ ts: 1, type: "say", say: "task", text: "A" }],
		})
		const replacement = makeTask("new")
		options.postStateToWebview.mockImplementationOnce(async () => {
			state.task = replacement
			throw new Error("old snapshot failed")
		})
		await expect(coordinator.showTaskWithId("A")).resolves.toBeUndefined()
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
		expect(state.task).toBe(replacement)
		expect(replacement.messageStateHandler.clear).not.toHaveBeenCalled()
	})

	it("does not install the new task proxy until its messages are loaded", async () => {
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
		]

		let resolveGetClineMessages: ((messages: ClineMessage[]) => void) | undefined
		const getClineMessagesDeferred = new Promise<ClineMessage[]>((resolve) => {
			resolveGetClineMessages = resolve
		})

		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
		})
		options.taskHistory.getClineMessages.mockReturnValueOnce(getClineMessagesDeferred)

		let setTaskHadMessages: boolean | undefined
		options.setTask.mockImplementation((task: any) => {
			setTaskHadMessages = (task?.messageStateHandler?.getClineMessages?.() ?? []).length > 0
			state.task = task
		})

		const inFlight = coordinator.showTaskWithId("task-1")

		// While getClineMessages is still pending, the new task proxy must not be
		// installed — otherwise concurrent postStateToWebview() callers would see
		// currentTaskItem.id with an empty messageStateHandler.
		await Promise.resolve()
		await Promise.resolve()
		expect(options.setTask).not.toHaveBeenCalled()
		expect(state.task).toBeUndefined()

		resolveGetClineMessages?.(sdkClineMessages)
		await inFlight

		expect(options.setTask).toHaveBeenCalledTimes(1)
		expect(setTaskHadMessages).toBe(true)
		expect(state.task?.taskId).toBe("task-1")
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})
})

function makeCoordinator(input: Partial<MakeCoordinatorInput> = {}) {
	const state: { task?: ReturnType<typeof makeTask> } = {
		task: input.task,
	}
	const options = {
		sessions: {
			getActiveSession: vi.fn(() => input.activeSession),
			invalidateTurn: vi.fn(() => () => true),
			endActiveSession: vi.fn().mockResolvedValue(input.activeSession),
			setRunning: vi.fn(),
		},
		interactions: {
			clearPending: vi.fn(),
		},
		messages: {
			appendAndEmit: vi.fn(),
			appendMessages: vi.fn(),
			cancelPendingSave: vi.fn(),
			finalizeMessagesForSave: vi.fn((messages: ClineMessage[]) =>
				messages.map((message) => {
					if (!message.partial) {
						return message
					}
					const { partial: _partial, ...rest } = message
					return { ...rest, text: "final" }
				}),
			),
		},
		taskHistory: {
			getClineMessages: vi.fn().mockResolvedValue(input.clineMessages ?? []),
			isLegacyTask: vi.fn().mockResolvedValue(input.isLegacyTask ?? false),
			findHistoryItem: vi.fn((id: string) =>
				input.hasHistoryItem === false
					? undefined
					: {
							id,
							isLegacy: input.isLegacyTask ?? false,
							ts: 1,
							task: "hello",
							tokensIn: 0,
							tokensOut: 0,
							totalCost: 0,
						},
			),
		},
		getTask: vi.fn(() => state.task),
		setTask: vi.fn((task) => {
			state.task = task as ReturnType<typeof makeTask> | undefined
		}),
		onAskResponse: vi.fn().mockResolvedValue(undefined),
		cancelPendingFollowups: vi.fn(() => new AbortController().signal),
		setHistoryPhase: vi.fn(),
		resetMessageTranslator: vi.fn(),
		raiseCancelFence: vi.fn(),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
	} as unknown as SdkTaskControlCoordinatorOptions & {
		sessions: SdkTaskControlCoordinatorOptions["sessions"] & {
			getActiveSession: ReturnType<typeof vi.fn>
			invalidateTurn: ReturnType<typeof vi.fn>
			endActiveSession: ReturnType<typeof vi.fn>
			setRunning: ReturnType<typeof vi.fn>
		}
		interactions: SdkTaskControlCoordinatorOptions["interactions"] & { clearPending: ReturnType<typeof vi.fn> }
		messages: SdkTaskControlCoordinatorOptions["messages"] & {
			appendAndEmit: ReturnType<typeof vi.fn>
			appendMessages: ReturnType<typeof vi.fn>
			cancelPendingSave: ReturnType<typeof vi.fn>
			finalizeMessagesForSave: ReturnType<typeof vi.fn>
		}
		taskHistory: SdkTaskControlCoordinatorOptions["taskHistory"] & {
			findHistoryItem: ReturnType<typeof vi.fn>
			getClineMessages: ReturnType<typeof vi.fn>
			isLegacyTask: ReturnType<typeof vi.fn>
		}
		getTask: ReturnType<typeof vi.fn>
		setTask: ReturnType<typeof vi.fn>
		resetMessageTranslator: ReturnType<typeof vi.fn>
		postStateToWebview: ReturnType<typeof vi.fn>
	}

	return {
		coordinator: new SdkTaskControlCoordinator(options),
		options,
		state,
	}
}

interface MakeCoordinatorInput {
	activeSession: ReturnType<typeof makeActiveSession>
	task: ReturnType<typeof makeTask>
	hasHistoryItem: boolean
	clineMessages: ClineMessage[]
	isLegacyTask: boolean
}

function makeActiveSession() {
	return {
		sessionId: "session-123",
		sdkHost: {
			abort: vi.fn().mockResolvedValue(undefined),
			stop: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockResolvedValue(undefined),
		},
		unsubscribe: vi.fn(),
		isRunning: true,
	}
}

function makeTask(taskId: string, messages: ClineMessage[] = []) {
	return {
		taskId,
		messageStateHandler: {
			getClineMessages: vi.fn(() => messages),
			clear: vi.fn(),
		},
	}
}
