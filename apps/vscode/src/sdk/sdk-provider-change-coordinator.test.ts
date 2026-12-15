import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StateManager } from "@/core/storage/StateManager"
import { SdkProviderChangeCoordinator, type SdkProviderChangeCoordinatorOptions } from "./sdk-provider-change-coordinator"

vi.mock("@/shared/services/Logger", () => ({
	Logger: {
		error: vi.fn(),
		log: vi.fn(),
		warn: vi.fn(),
	},
}))

describe("SdkProviderChangeCoordinator", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("does nothing when the active mode provider did not change", () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		coordinator.handleApiConfigurationChanged(
			{ actModeApiProvider: "anthropic", planModeApiProvider: "openrouter" },
			{ actModeApiProvider: "anthropic", planModeApiProvider: "deepseek" },
		)

		expect(options.sessions.replaceActiveSession).not.toHaveBeenCalled()
	})

	it("does nothing when only the provider spelling changes", () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		// Stale snapshots can hold the SDK spelling (`openai-compatible`)
		// while new writes use the legacy spelling (`openai`); this is the
		// same provider, not a provider switch.
		coordinator.handleApiConfigurationChanged(
			{ actModeApiProvider: "openai-compatible" as never },
			{ actModeApiProvider: "openai" },
		)

		expect(options.sessions.replaceActiveSession).not.toHaveBeenCalled()
	})

	it("does nothing without an active session", () => {
		const { coordinator, options } = makeCoordinator()

		coordinator.handleApiConfigurationChanged({ actModeApiProvider: "anthropic" }, { actModeApiProvider: "deepseek" })

		expect(options.sessions.replaceActiveSession).not.toHaveBeenCalled()
	})

	it("restarts immediately when the active provider changes while idle", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		coordinator.handleApiConfigurationChanged({ actModeApiProvider: "anthropic" }, { actModeApiProvider: "deepseek" })

		await vi.waitFor(() => expect(options.sessions.replaceActiveSession).toHaveBeenCalledOnce())
		expect(options.sessionConfigBuilder.build).toHaveBeenCalledWith({ cwd: "/workspace", mode: "act" })
		expect(options.loadInitialMessages).toHaveBeenCalledWith(activeSession.sdkHost, "old-session")
		expect(options.buildStartSessionInput).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "old-session" }), {
			cwd: "/workspace",
			mode: "act",
		})
		expect(options.sessions.replaceActiveSession).toHaveBeenCalledWith({
			expectedSession: activeSession,
			startInput: { prompt: "start" },
			initialMessages: [{ role: "user", content: "hello" }],
			disposeReason: "providerChange",
		})
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("uses the current plan mode when plan provider changes", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession, mode: "plan" })

		coordinator.handleApiConfigurationChanged(
			{ planModeApiProvider: "anthropic", actModeApiProvider: "deepseek" },
			{ planModeApiProvider: "openrouter", actModeApiProvider: "deepseek" },
		)

		await vi.waitFor(() => expect(options.sessions.replaceActiveSession).toHaveBeenCalledOnce())
		expect(options.sessionConfigBuilder.build).toHaveBeenCalledWith({ cwd: "/workspace", mode: "plan" })
	})

	it("schedules the restart while the active session is running", () => {
		const activeSession = makeActiveSession({ isRunning: true })
		const { coordinator, options } = makeCoordinator({ activeSession })

		coordinator.handleApiConfigurationChanged({ actModeApiProvider: "anthropic" }, { actModeApiProvider: "deepseek" })

		expect(options.sessions.replaceActiveSession).not.toHaveBeenCalled()
		expect(options.rebuilds.request).toHaveBeenCalledWith("provider", expect.any(Function))
	})

	it("keeps the live working directory and workspace root when switching providers", async () => {
		const activeSession = {
			...makeActiveSession(),
			startResult: {
				sessionId: "old-session",
				runtimeConfig: { cwd: "/other/packages/web", workspaceRoot: "/other" },
				manifest: { cwd: "/stale", workspace_root: "/stale" },
			},
		}
		const { coordinator, options } = makeCoordinator({ activeSession })

		await coordinator.restartActiveSessionForProviderChange()

		expect(options.getWorkspaceRoot).not.toHaveBeenCalled()
		expect(options.sessionConfigBuilder.build).toHaveBeenCalledWith({
			cwd: "/other/packages/web",
			workspaceRoot: "/other",
			mode: "act",
		})
	})

	it("keeps the current session when a visible conversation cannot be loaded", async () => {
		const task = {
			taskId: "old-session",
			messageStateHandler: { getClineMessages: () => [{ type: "say", say: "task", text: "Fix the build" }] },
		}
		const { coordinator, options } = makeCoordinator({ activeSession: makeActiveSession(), task })
		options.loadInitialMessages.mockResolvedValueOnce([])

		await coordinator.restartActiveSessionForProviderChange()

		expect(options.sessions.replaceActiveSession).not.toHaveBeenCalled()
		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[expect.objectContaining({ say: "error", text: expect.stringContaining("conversation history") })],
			expect.anything(),
		)
	})

	it("allows a provider switch before the first message", async () => {
		const task = { taskId: "old-session", messageStateHandler: { getClineMessages: () => [] } }
		const { coordinator, options } = makeCoordinator({ activeSession: makeActiveSession(), task })
		options.loadInitialMessages.mockResolvedValueOnce([])
		await coordinator.restartActiveSessionForProviderChange()
		expect(options.sessions.replaceActiveSession).toHaveBeenCalledOnce()
	})

	it("updates the task id and model from the replacement session", async () => {
		const activeSession = makeActiveSession()
		const task = { taskId: "old-session", api: { getModel: () => ({ id: "old-model" }) } }
		const { coordinator, options } = makeCoordinator({ activeSession, task })
		options.sessions.replaceActiveSession.mockResolvedValueOnce({
			startResult: {
				sessionId: "new-session",
				manifest: { model: "old-model" },
				runtimeConfig: { modelId: "actual-runtime-model" },
			},
			sdkHost: {},
		})

		await coordinator.restartActiveSessionForProviderChange()

		expect(task.taskId).toBe("new-session")
		expect(task.api.getModel().id).toBe("actual-runtime-model")
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("runs a follow-up restart when another provider change lands during restart", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })
		let resolveFirstRestart: (() => void) | undefined
		options.sessions.replaceActiveSession.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveFirstRestart = () => {
					resolve({
						startResult: { sessionId: "new-session" },
						sdkHost: { send: vi.fn() },
					})
				}
			}),
		)

		const firstRestart = coordinator.restartActiveSessionForProviderChange()
		await vi.waitFor(() => expect(options.sessions.replaceActiveSession).toHaveBeenCalledOnce())

		const secondRestart = coordinator.restartActiveSessionForProviderChange()
		resolveFirstRestart?.()
		await firstRestart
		await secondRestart

		await vi.waitFor(() => expect(options.sessions.replaceActiveSession).toHaveBeenCalledTimes(2))
	})

	it("emits an error message when restart fails", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })
		options.sessions.replaceActiveSession.mockRejectedValue(new Error("boom"))

		await coordinator.restartActiveSessionForProviderChange()

		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[
				expect.objectContaining({
					type: "say",
					say: "error",
					text: "Failed to reload provider configuration: boom. The active session may still use the previous provider.",
				}),
			],
			{ type: "status", payload: { sessionId: "old-session", status: "error" } },
		)
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})
})

function makeCoordinator(input: Partial<MakeCoordinatorInput> = {}) {
	const activeSession = input.activeSession
	const config = {
		providerId: "deepseek",
		modelId: "deepseek-v4-flash",
		apiKey: "key",
	}
	const options = {
		stateManager: {
			getGlobalSettingsKey: vi.fn(() => input.mode ?? "act"),
		} as unknown as StateManager,
		sessions: {
			getActiveSession: vi.fn(() => activeSession),
			replaceActiveSession: vi.fn().mockResolvedValue({
				startResult: { sessionId: "new-session" },
				sdkHost: { send: vi.fn() },
			}),
		},
		messages: {
			appendAndEmit: vi.fn(),
		},
		sessionConfigBuilder: {
			build: vi.fn().mockResolvedValue(config),
		},
		getTask: vi.fn(() => input.task),
		getWorkspaceRoot: vi.fn().mockResolvedValue("/workspace"),
		loadInitialMessages: vi.fn().mockResolvedValue([{ role: "user", content: "hello" }]),
		buildStartSessionInput: vi.fn(() => ({ prompt: "start" })),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		rebuilds: {
			cancel: vi.fn(),
			request: vi.fn((_reason: string, rebuild: () => Promise<void>) => {
				if (!activeSession?.isRunning) {
					void rebuild()
				}
			}),
		},
	} as unknown as SdkProviderChangeCoordinatorOptions & {
		stateManager: StateManager & { getGlobalSettingsKey: ReturnType<typeof vi.fn> }
		sessions: SdkProviderChangeCoordinatorOptions["sessions"] & {
			getActiveSession: ReturnType<typeof vi.fn>
			replaceActiveSession: ReturnType<typeof vi.fn>
		}
		messages: SdkProviderChangeCoordinatorOptions["messages"] & { appendAndEmit: ReturnType<typeof vi.fn> }
		sessionConfigBuilder: SdkProviderChangeCoordinatorOptions["sessionConfigBuilder"] & {
			build: ReturnType<typeof vi.fn>
		}
		getTask: ReturnType<typeof vi.fn>
		getWorkspaceRoot: ReturnType<typeof vi.fn>
		loadInitialMessages: ReturnType<typeof vi.fn>
		buildStartSessionInput: ReturnType<typeof vi.fn>
		postStateToWebview: ReturnType<typeof vi.fn>
	}

	return {
		coordinator: new SdkProviderChangeCoordinator(options),
		options,
	}
}

interface MakeCoordinatorInput {
	activeSession: ReturnType<typeof makeActiveSession>
	mode: "act" | "plan"
	task: { taskId: string }
}

function makeActiveSession(input: { isRunning?: boolean } = {}) {
	return {
		sessionId: "old-session",
		sdkHost: {
			send: vi.fn(),
			stop: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockResolvedValue(undefined),
		},
		unsubscribe: vi.fn(),
		startResult: { sessionId: "old-session" },
		isRunning: input.isRunning ?? false,
	}
}
