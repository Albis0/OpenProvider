import type { CoreSessionEvent } from "@cline/core"
import type { ClineMessage, TurnPhase } from "@shared/ExtensionMessage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { MessageTranslatorState, translateSessionEvent } from "./message-translator"
import { PROVIDER_FAILURE_ERROR_TYPE, PROVIDER_FAILURE_PHASE } from "./provider-failure-telemetry"
import { SdkSessionEventCoordinator, type SdkSessionEventCoordinatorOptions } from "./sdk-session-event-coordinator"

vi.mock("@/shared/services/Logger", () => ({
	Logger: {
		error: vi.fn(),
		log: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
	},
}))

describe("SdkSessionEventCoordinator", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("translates and emits session messages, then posts state", async () => {
		const message: ClineMessage = { ts: 1, type: "say", say: "text", text: "hello" }
		const { coordinator, options, event } = makeCoordinator({
			translation: {
				messages: [message],
				sessionEnded: false,
				turnComplete: false,
			},
		})

		coordinator.handleSessionEvent(event)
		await Promise.resolve()

		expect(options.messages.appendAndEmit).toHaveBeenCalledWith([message], event)
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("filters late completion messages after cancellation", async () => {
		const { coordinator, options, event } = makeCoordinator({
			activeSession: makeActiveSession({ isRunning: false }),
			translation: {
				messages: [
					{ ts: 1, type: "ask", ask: "completion_result", text: "" },
					{ ts: 2, type: "say", say: "text", text: "kept" },
				],
				sessionEnded: false,
				turnComplete: false,
			},
		})

		coordinator.handleSessionEvent(event)
		await Promise.resolve()

		expect(options.messages.appendAndEmit).toHaveBeenCalledWith([{ ts: 2, type: "say", say: "text", text: "kept" }], event)
	})

	it("ignores stale events from inactive sessions", async () => {
		const { coordinator, options, event } = makeCoordinator({
			translation: {
				messages: [{ ts: 1, type: "say", say: "text", text: "stale" }],
				sessionEnded: false,
				turnComplete: false,
			},
		})
		const staleEvent = {
			...event,
			payload: { ...event.payload, sessionId: "old-session" },
		} as CoreSessionEvent

		await coordinator.handleSessionEvent(staleEvent)

		expect(options.translateSessionEvent).not.toHaveBeenCalled()
		expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		expect(options.postStateToWebview).not.toHaveBeenCalled()
	})

	it("marks turns complete through the session lifecycle", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options, event } = makeCoordinator({
			activeSession,
			translation: {
				messages: [],
				sessionEnded: false,
				turnComplete: true,
			},
		})

		await coordinator.handleSessionEvent(event)

		expect(options.sessions.setRunning).toHaveBeenCalledWith(false)
	})

	it.each([
		{ reason: "completed", clearsCooldown: true },
		{ reason: "completed", parentAgentId: "parent", clearsCooldown: false },
		{ reason: "completed", cancelled: true, clearsCooldown: false },
		{ reason: "aborted", clearsCooldown: false },
		{ reason: "error", clearsCooldown: false },
	] as const)("reports successful provider turns for cooldown clearing (%j)", async (input) => {
		const onProviderTurnCompleted = vi.fn()
		const { coordinator } = makeCoordinator({
			onProviderTurnCompleted,
			getTurnPhase: () => ("cancelled" in input ? "resumable" : "streaming"),
			translation: { messages: [], sessionEnded: false, turnComplete: true },
		})
		await coordinator.handleSessionEvent({
			type: "agent_event",
			payload: {
				sessionId: "session-123",
				event: {
					type: "done",
					reason: input.reason,
					text: "result",
					iterations: 1,
					...("parentAgentId" in input ? { parentAgentId: input.parentAgentId } : {}),
				},
			},
		})

		if (input.clearsCooldown) {
			expect(onProviderTurnCompleted).toHaveBeenCalledExactlyOnceWith("session-123")
		} else {
			expect(onProviderTurnCompleted).not.toHaveBeenCalled()
		}
	})

	it("posts state on turn end even when the turn-complete event carries NO messages", async () => {
		// The `done` handler emits no transcript message, so a turn-complete event has
		// messages.length === 0 while the phase changes to completed/awaiting_followup. State must
		// be posted on turn end regardless of message count, or the footer stays stuck on the
		// previous phase (e.g. scroll-arrows / streaming).
		const { coordinator, options, event } = makeCoordinator({
			translation: {
				messages: [],
				sessionEnded: false,
				turnComplete: true,
			},
		})

		await coordinator.handleSessionEvent(event)

		expect(options.setTurnPhase).toHaveBeenCalledWith("awaiting_followup")
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("marks a submitted queued prompt as a new streaming turn", async () => {
		const message: ClineMessage = { ts: 1, type: "say", say: "user_feedback", text: "queued prompt" }
		const { coordinator, options } = makeCoordinator({
			translation: {
				messages: [message],
				sessionEnded: false,
				turnComplete: false,
			},
		})
		const clearTurnOutcome = vi.spyOn(options.messageTranslatorState, "clearTurnOutcome")
		const event: CoreSessionEvent = {
			type: "pending_prompt_submitted",
			payload: {
				sessionId: "session-123",
				id: "pending-1",
				prompt: "queued prompt",
				delivery: "queue",
				attachmentCount: 0,
			},
		} as CoreSessionEvent

		await coordinator.handleSessionEvent(event)

		expect(clearTurnOutcome).toHaveBeenCalledOnce()
		expect(options.sessions.beginTurn).toHaveBeenCalledWith("session-123")
		expect(options.sessions.setRunning).toHaveBeenCalledWith(true)
		expect(options.setTurnPhase).toHaveBeenCalledWith("streaming")
		expect(options.messages.appendAndEmit).toHaveBeenCalledWith([message], event)
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("preserves provider history and turn outcome when steering a running turn", async () => {
		const { coordinator, options } = makeCoordinator()
		const clear = vi.spyOn(options.messageTranslatorState, "clearTurnOutcome")
		await coordinator.handleSessionEvent({
			type: "pending_prompt_submitted",
			payload: { sessionId: "session-123", id: "p", prompt: "steer", delivery: "steer", attachmentCount: 0 },
		} as CoreSessionEvent)

		expect(options.sessions.beginTurn).not.toHaveBeenCalled()
		expect(clear).not.toHaveBeenCalled()
	})

	it("posts state for queued prompt turn start even when no transcript message is emitted", async () => {
		const { coordinator, options } = makeCoordinator({
			translation: {
				messages: [],
				sessionEnded: false,
				turnComplete: false,
			},
		})
		const event: CoreSessionEvent = {
			type: "pending_prompt_submitted",
			payload: {
				sessionId: "session-123",
				id: "pending-1",
				prompt: "",
				delivery: "queue",
				attachmentCount: 0,
			},
		} as CoreSessionEvent

		await coordinator.handleSessionEvent(event)

		expect(options.setTurnPhase).toHaveBeenCalledWith("streaming")
		expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("ignores a queued prompt submitted after cancellation", async () => {
		const { coordinator, options } = makeCoordinator({ getTurnPhase: () => "resumable" })
		await coordinator.handleSessionEvent({
			type: "pending_prompt_submitted",
			payload: { sessionId: "session-123", id: "p", prompt: "old", delivery: "queue", attachmentCount: 0 },
		} as CoreSessionEvent)
		expect(options.sessions.beginTurn).not.toHaveBeenCalled()
		expect(options.sessions.setRunning).not.toHaveBeenCalled()
		expect(options.setTurnPhase).not.toHaveBeenCalled()
		expect(options.translateSessionEvent).not.toHaveBeenCalled()
	})

	it("does NOT override the phase on a turn-complete straggler from an already-cancelled session", async () => {
		// After cancelTask sets phase "resumable" and aborts, the SDK may still emit a trailing
		// done/turnComplete. Because the session is no longer running, this straggler must NOT
		// set "awaiting_followup"/"completed" — doing so would clobber "resumable" and the footer
		// would lose the Resume Task button (showing scroll-arrows).
		const { coordinator, options, event } = makeCoordinator({
			activeSession: makeActiveSession({ isRunning: false }),
			translation: {
				messages: [],
				sessionEnded: false,
				turnComplete: true,
			},
		})

		await coordinator.handleSessionEvent(event)

		expect(options.setTurnPhase).not.toHaveBeenCalled()
	})

	it("updates task usage when the active session has a start result", async () => {
		const { coordinator, options, event } = makeCoordinator({
			task: { taskId: "task-1" },
			translation: {
				messages: [],
				sessionEnded: false,
				turnComplete: false,
				usage: { tokensIn: 3, tokensOut: 4, cacheReads: 5, cacheWrites: 0, totalCost: 0.01 },
			},
		})

		await coordinator.handleSessionEvent(event)

		expect(options.taskHistory.updateTaskUsage).toHaveBeenCalledWith("task-1", {
			tokensIn: 3,
			tokensOut: 4,
			cacheReads: 5,
			cacheWrites: 0,
			totalCost: 0.01,
		})
	})

	it("zeros usage and api request message cost for free Cline models", async () => {
		const { coordinator, options, event } = makeCoordinator({
			isClineFreeModel: vi.fn().mockResolvedValue(true),
			task: { taskId: "task-1" },
			translation: {
				messages: [
					{
						ts: 1,
						type: "say",
						say: "api_req_started",
						text: JSON.stringify({ tokensIn: 10, tokensOut: 5, cost: 0.0016 }),
					},
				],
				sessionEnded: false,
				turnComplete: false,
				usage: { tokensIn: 10, tokensOut: 5, totalCost: 0.0016 },
			},
		})

		await coordinator.handleSessionEvent(event)

		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[
				{
					ts: 1,
					type: "say",
					say: "api_req_started",
					text: JSON.stringify({ tokensIn: 10, tokensOut: 5, cost: 0 }),
				},
			],
			event,
		)
		expect(options.taskHistory.updateTaskUsage).toHaveBeenCalledWith("task-1", {
			tokensIn: 10,
			tokensOut: 5,
			totalCost: 0,
		})
	})

	it("leaves mistake-limit recovery to the SDK callback instead of mutating tool-error events", async () => {
		const message: ClineMessage = { ts: 1, type: "say", say: "tool", text: "{}", partial: false }
		const { coordinator, options, event } = makeCoordinator({
			translation: {
				messages: [message],
				sessionEnded: false,
				turnComplete: false,
				toolError: true,
			},
		})

		await coordinator.handleSessionEvent(event)

		expect(options.messages.appendAndEmit).toHaveBeenCalledWith([message], event)
		expect(options.sessions.setRunning).not.toHaveBeenCalled()
	})

	it("captures provider failure telemetry for SDK agent errors", async () => {
		const error = new Error("provider failed")
		const { coordinator, options } = makeCoordinator()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-123",
				event: {
					type: "error",
					error,
				},
			},
		} as unknown as CoreSessionEvent

		await coordinator.handleSessionEvent(event)

		expect(options.captureProviderApiError).toHaveBeenCalledWith({
			sessionId: "session-123",
			error,
			errorType: PROVIDER_FAILURE_ERROR_TYPE.SDK_AGENT_ERROR,
			failurePhase: PROVIDER_FAILURE_PHASE.STREAMING,
		})
	})

	it("does not capture provider failure telemetry for SDK agent errors without an error payload", async () => {
		const { coordinator, options } = makeCoordinator()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-123",
				event: {
					type: "error",
				},
			},
		} as unknown as CoreSessionEvent

		await coordinator.handleSessionEvent(event)

		expect(options.captureProviderApiError).not.toHaveBeenCalled()
	})

	it("captures provider failure telemetry when the SDK finishes a turn with reason error", async () => {
		const { coordinator, options } = makeCoordinator()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-123",
				event: {
					type: "done",
					reason: "error",
					text: "stream failed before assistant output",
					iterations: 1,
				},
			},
		} as unknown as CoreSessionEvent

		await coordinator.handleSessionEvent(event)

		expect(options.captureProviderApiError).toHaveBeenCalledWith({
			sessionId: "session-123",
			error: "stream failed before assistant output",
			errorType: PROVIDER_FAILURE_ERROR_TYPE.SDK_AGENT_DONE_ERROR,
			failurePhase: PROVIDER_FAILURE_PHASE.STREAMING,
		})
	})

	describe("provider failover", () => {
		const RATE_LIMIT = "You exceeded your current quota. Please retry in 44.9s."

		/** The three messages one agent error fans out into. */
		const failureMessages = (error: string): ClineMessage[] => [
			{ ts: 1, type: "say", say: "error", text: error, partial: false },
			{
				ts: 2,
				type: "say",
				say: "api_req_started",
				text: JSON.stringify({ streamingFailedMessage: error }),
				partial: false,
			},
			{ ts: 3, type: "ask", ask: "api_req_failed", text: error, partial: false },
		]

		const errorEvent = {
			type: "agent_event",
			payload: { sessionId: "session-123", event: { type: "error", error: RATE_LIMIT } },
		} as unknown as CoreSessionEvent

		it("offers the failure to failover", async () => {
			const handleProviderFailure = vi.fn(async () => false)
			const { coordinator } = makeCoordinator({ handleProviderFailure })

			await coordinator.handleSessionEvent(errorEvent)

			expect(handleProviderFailure).toHaveBeenCalledWith({ error: RATE_LIMIT, sessionId: "session-123" })
		})

		it("keeps a recoverable SDK error as information while the main turn is running", async () => {
			const handleProviderFailure = vi.fn(async () => true)
			const { coordinator, options } = makeCoordinator({ handleProviderFailure })
			const event: CoreSessionEvent = {
				type: "agent_event",
				payload: {
					sessionId: "session-123",
					event: { type: "error", error: new Error(RATE_LIMIT), recoverable: true, iteration: 1 },
				},
			}
			options.translateSessionEvent.mockImplementationOnce(translateSessionEvent)

			await coordinator.handleSessionEvent(event)

			expect(handleProviderFailure).not.toHaveBeenCalled()
			expect(options.captureProviderApiError).not.toHaveBeenCalled()
			expect(options.setTurnPhase).not.toHaveBeenCalled()
			expect(options.sessions.setRunning).not.toHaveBeenCalled()
			expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
				[expect.objectContaining({ type: "say", say: "info", text: RATE_LIMIT })],
				event,
			)
		})

		it("does not switch the main task when a subagent reports a terminal provider error", async () => {
			const handleProviderFailure = vi.fn(async () => true)
			const { coordinator, options } = makeCoordinator({ handleProviderFailure })
			options.translateSessionEvent.mockImplementationOnce(translateSessionEvent)

			await coordinator.handleSessionEvent({
				type: "agent_event",
				payload: {
					sessionId: "session-123",
					event: {
						type: "error",
						error: new Error(RATE_LIMIT),
						recoverable: false,
						iteration: 1,
						parentAgentId: "main-agent",
					},
				},
			})

			expect(handleProviderFailure).not.toHaveBeenCalled()
			expect(options.captureProviderApiError).not.toHaveBeenCalled()
			expect(options.setTurnPhase).not.toHaveBeenCalled()
			expect(options.sessions.setRunning).not.toHaveBeenCalled()
			expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		})

		it("clears every surface of the failure once the task has moved on", async () => {
			// All three go, or the user is left looking at a failed request and a
			// Retry button for a turn that is still running. Filtering only
			// say:"error" is exactly the bug this covers, seen on Gemini.
			const { coordinator, options } = makeCoordinator({
				handleProviderFailure: async () => true,
				translation: { messages: failureMessages(RATE_LIMIT), sessionEnded: false, turnComplete: true },
			})

			await coordinator.handleSessionEvent(errorEvent)

			expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		})

		it("clears a structured Error and its serialized retry message when switching", async () => {
			const raw = 'Request "rejected"\nRetry later'
			const error = Object.assign(new Error(raw), { statusCode: 429, retryAfterMs: 30_000 })
			const payload = JSON.stringify({ message: raw, providerId: "nvidia" })
			const messages = failureMessages(payload)
			messages[0].text = raw
			const { coordinator, options } = makeCoordinator({
				handleProviderFailure: async () => true,
				translation: { messages, sessionEnded: false, turnComplete: true },
			})

			await coordinator.handleSessionEvent({
				type: "agent_event",
				payload: { sessionId: "session-123", event: { type: "error", error, recoverable: false, iteration: 1 } },
			})

			expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
			expect(options.setTurnPhase).not.toHaveBeenCalled()
		})

		it("keeps the turn open and releases the old session when the SDK reports it idle", async () => {
			const { coordinator, options } = makeCoordinator({
				handleProviderFailure: async () => true,
				translation: { messages: failureMessages(RATE_LIMIT), sessionEnded: false, turnComplete: true },
			})

			await coordinator.handleSessionEvent(errorEvent)

			expect(options.sessions.setRunning).not.toHaveBeenCalledWith(false)

			await coordinator.handleSessionEvent({
				type: "status",
				payload: { sessionId: "session-123", status: "idle" },
			})

			expect(options.sessions.setRunning).toHaveBeenCalledWith(false)
			expect(options.setTurnPhase).not.toHaveBeenCalled()
		})

		it("leaves an unrelated message in the same batch alone", async () => {
			const unrelated: ClineMessage = { ts: 4, type: "say", say: "text", text: "still useful", partial: false }
			const { coordinator, options } = makeCoordinator({
				handleProviderFailure: async () => true,
				translation: {
					messages: [...failureMessages(RATE_LIMIT), unrelated],
					sessionEnded: false,
					turnComplete: true,
				},
			})

			await coordinator.handleSessionEvent(errorEvent)

			expect(options.messages.appendAndEmit).toHaveBeenCalledWith([unrelated], expect.anything())
		})

		it("shows the error untouched when failover did not act", async () => {
			const messages = failureMessages(RATE_LIMIT)
			const { coordinator, options } = makeCoordinator({
				handleProviderFailure: async () => false,
				translation: { messages, sessionEnded: false, turnComplete: true },
			})

			await coordinator.handleSessionEvent(errorEvent)

			expect(options.messages.appendAndEmit).toHaveBeenCalledWith(messages, expect.anything())
			expect(options.setTurnPhase).toHaveBeenCalledWith("error", 3)
		})

		it.each([
			["awaiting_followup", true],
			["resumable", false],
		] as const)("handles a settled send with a pending failure in phase %s", async (phase, showsRetry) => {
			const activeSession = makeActiveSession()
			const { coordinator, options } = makeCoordinator({
				activeSession,
				getTurnPhase: () => phase,
				handleProviderFailure: async () => {
					activeSession.isRunning = false
					return false
				},
				translation: { messages: failureMessages(RATE_LIMIT), sessionEnded: false, turnComplete: true },
			})
			await coordinator.handleSessionEvent(errorEvent)

			if (showsRetry) {
				expect(options.setTurnPhase).toHaveBeenCalledWith("error", 3)
			} else {
				expect(options.setTurnPhase).not.toHaveBeenCalled()
				expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
			}
		})

		it("does not switch providers for a late error after cancellation", async () => {
			const handleProviderFailure = vi.fn().mockResolvedValue(true)
			const { coordinator, options } = makeCoordinator({
				getTurnPhase: () => "resumable",
				handleProviderFailure,
				translation: { messages: failureMessages(RATE_LIMIT), sessionEnded: false, turnComplete: true },
			})
			await coordinator.handleSessionEvent(errorEvent)
			expect(handleProviderFailure).not.toHaveBeenCalled()
			expect(options.captureProviderApiError).not.toHaveBeenCalled()
			expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
			expect(options.setTurnPhase).not.toHaveBeenCalled()
		})

		it("surfaces the error when failover throws", async () => {
			// A failover that blows up must not cost the user both the error and
			// the turn — that is strictly worse than the rate limit it started on.
			const messages = failureMessages(RATE_LIMIT)
			const { coordinator, options } = makeCoordinator({
				handleProviderFailure: async () => {
					throw new Error("switch exploded")
				},
				translation: { messages, sessionEnded: false, turnComplete: true },
			})

			await expect(coordinator.handleSessionEvent(errorEvent)).resolves.not.toThrow()
			expect(options.messages.appendAndEmit).toHaveBeenCalledWith(messages, expect.anything())
		})
	})
})

function makeCoordinator(input: Partial<MakeCoordinatorInput> = {}) {
	const event: CoreSessionEvent = {
		type: "agent_event",
		payload: {
			sessionId: "session-123",
			event: { type: "done", success: true },
		},
	} as unknown as CoreSessionEvent
	const activeSession = input.activeSession ?? makeActiveSession()
	const options = {
		messageTranslatorState: new MessageTranslatorState(),
		sessions: {
			getActiveSession: vi.fn(() => activeSession),
			beginTurn: vi.fn(),
			setRunning: vi.fn(),
		},
		messages: {
			appendAndEmit: vi.fn(),
		},
		taskHistory: {
			updateTaskUsage: vi.fn(),
		},
		getTask: vi.fn(() => input.task),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		setTurnPhase: vi.fn(),
		getTurnPhase: input.getTurnPhase,
		captureProviderApiError: vi.fn(),
		onProviderTurnCompleted: input.onProviderTurnCompleted,
		translateSessionEvent: vi.fn(() => input.translation ?? { messages: [], sessionEnded: false, turnComplete: false }),
		isClineFreeModel: input.isClineFreeModel,
		handleProviderFailure: input.handleProviderFailure,
	} as unknown as SdkSessionEventCoordinatorOptions & {
		sessions: SdkSessionEventCoordinatorOptions["sessions"] & {
			getActiveSession: ReturnType<typeof vi.fn>
			setRunning: ReturnType<typeof vi.fn>
		}
		messages: SdkSessionEventCoordinatorOptions["messages"] & { appendAndEmit: ReturnType<typeof vi.fn> }
		taskHistory: SdkSessionEventCoordinatorOptions["taskHistory"] & { updateTaskUsage: ReturnType<typeof vi.fn> }
		postStateToWebview: ReturnType<typeof vi.fn>
		captureProviderApiError: ReturnType<typeof vi.fn>
		translateSessionEvent: ReturnType<typeof vi.fn>
		messageTranslatorState: MessageTranslatorState
	}

	return {
		coordinator: new SdkSessionEventCoordinator(options),
		options,
		event,
	}
}

function makeActiveSession(input: Partial<{ isRunning: boolean }> = {}) {
	return {
		sessionId: "session-123",
		sdkHost: {},
		unsubscribe: vi.fn(),
		startResult: { sessionId: "session-123" },
		isRunning: input.isRunning ?? true,
	}
}

interface MakeCoordinatorInput {
	activeSession: ReturnType<typeof makeActiveSession>
	task: { taskId: string }
	getTurnPhase: () => TurnPhase
	onProviderTurnCompleted: (sessionId: string) => void
	isClineFreeModel: () => Promise<boolean>
	handleProviderFailure: (failure: { error: unknown; sessionId: string }) => Promise<boolean>
	translation: {
		messages: ClineMessage[]
		sessionEnded: boolean
		turnComplete: boolean
		toolError?: boolean
		usage?: {
			tokensIn: number
			tokensOut: number
			cacheWrites?: number
			cacheReads?: number
			totalCost?: number
		}
	}
}
