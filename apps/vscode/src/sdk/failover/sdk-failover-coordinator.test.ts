import { mkdtempSync, rmdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ApiConfiguration, ApiProvider } from "@shared/api"
import type { FailoverMode } from "@shared/provider-failover"
import { ClineFileStorage } from "@shared/storage/ClineFileStorage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { readWorkspaceStateFromStorage } from "@/core/storage/utils/state-helpers"
import { RATE_LIMIT_COOLDOWN_MS } from "./provider-failover"
import { SdkFailoverCoordinator, type SdkFailoverCoordinatorOptions } from "./sdk-failover-coordinator"

vi.mock("@/shared/services/Logger", () => ({
	Logger: { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))

function makeCoordinator(
	overrides: {
		mode?: FailoverMode
		order?: ApiProvider[]
		keyed?: string[]
		answer?: string
		now?: () => number
		cooldownStorage?: SdkFailoverCoordinatorOptions["cooldownStorage"]
		resolveSwitchModel?: SdkFailoverCoordinatorOptions["resolveSwitchModel"]
		getSessionProviderId?: SdkFailoverCoordinatorOptions["getSessionProviderId"]
		getSessionModelId?: SdkFailoverCoordinatorOptions["getSessionModelId"]
		pendingRebuild?: Promise<void>
	} = {},
) {
	let config: ApiConfiguration = { actModeApiProvider: "nvidia" } as ApiConfiguration
	const applyApiConfiguration = vi.fn((next: ApiConfiguration) => {
		config = next
		return overrides.pendingRebuild
	})
	const resumeTurn = vi.fn(() => true)
	const emitMessages = vi.fn()
	const keyed = overrides.keyed ?? ["gemini", "cerebras", "groq", "openrouter", "nvidia"]
	const askQuestion = vi.fn(async () => overrides.answer ?? "Switch to groq")
	const onCooldownChanged = vi.fn()

	const coordinator = new SdkFailoverCoordinator({
		getFailoverMode: () => overrides.mode ?? "auto",
		getFailoverOrder: () => overrides.order ?? (["nvidia", "groq"] as ApiProvider[]),
		getMode: () => "act",
		getApiConfiguration: () => config,
		applyApiConfiguration,
		hasCredentials: (providerId) => keyed.includes(providerId),
		normalizeSwitch: (_previous, next) => next,
		resolveSwitchModel: overrides.resolveSwitchModel,
		getSessionProviderId: overrides.getSessionProviderId,
		getSessionModelId: overrides.getSessionModelId,
		emitMessages,
		waitForPendingRebuilds: async () => {},
		resumeTurn,
		askQuestion,
		now: overrides.now,
		cooldownStorage: overrides.cooldownStorage,
		onCooldownChanged,
	})

	return {
		coordinator,
		applyApiConfiguration,
		resumeTurn,
		emitMessages,
		askQuestion,
		onCooldownChanged,
		getConfig: () => config,
	}
}

const attempt = (failedProviderId: string | undefined = "nvidia") => ({
	failedProviderId,
	summary: "429 Too Many Requests",
})

describe("SdkFailoverCoordinator", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("switches to the next provider and resumes the turn", async () => {
		const { coordinator, applyApiConfiguration, resumeTurn, getConfig } = makeCoordinator()

		const outcome = await coordinator.handleRateLimit(attempt())

		expect(outcome).toEqual({ kind: "switched", to: "groq" })
		expect(applyApiConfiguration).toHaveBeenCalledTimes(1)
		expect(getConfig().actModeApiProvider).toBe("groq")
		expect(resumeTurn).toHaveBeenCalledTimes(1)
	})

	it("includes the rate-limited provider's retry time in its switch notice", async () => {
		const now = 1_000_000
		const { coordinator, emitMessages } = makeCoordinator({ now: () => now })

		await coordinator.handleRateLimit({ ...attempt(), retryAfterMs: 30_000 })

		const [messages] = emitMessages.mock.calls[0]
		// Its own say type, so the chat row can render it as a banner rather
		// than as ordinary assistant prose the user scrolls past.
		expect(messages[0].say).toBe("provider_failover")

		// Both provider ids travel as data. The row shows them as `from → to`,
		// which only works if neither is buried in a sentence.
		expect(JSON.parse(messages[0].text)).toEqual({
			from: "nvidia",
			to: "groq",
			fromRetryAt: now + 30_000,
			summary: "429 Too Many Requests",
		})
	})

	it.each([
		["the backup is unavailable", (): boolean => false],
		[
			"resuming throws",
			(): boolean => {
				throw new Error("backup not ready")
			},
		],
	] as const)("reports a failed handoff when %s", async (_description, resume) => {
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator()
		const onResumeFailed = vi.fn()
		resumeTurn.mockImplementationOnce(resume)

		await coordinator.handleRateLimit({ ...attempt(), onResumeFailed })

		expect(resumeTurn).toHaveBeenCalledWith("groq")
		expect(emitMessages).toHaveBeenCalledOnce()
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).toMatchObject({
			unavailable: true,
			summary: "Could not resume the request on groq. Select Retry to continue.",
		})
		expect(onResumeFailed).toHaveBeenCalledOnce()
	})

	it.each([
		"nvidia",
		"cerebras",
		undefined,
	])("checks the session provider (%s) before comparing the approved model", async (reported) => {
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			order: ["nvidia", "groq", "gemini", "cerebras"],
			resolveSwitchModel: (id) => `${id}-model`,
			getSessionProviderId: () => reported,
			getSessionModelId: () => "old-model",
		})
		const onResumeFailed = vi.fn()
		await coordinator.handleRateLimit({ ...attempt(), taskId: "task", onResumeFailed })
		await vi.waitFor(() => expect(onResumeFailed).toHaveBeenCalledOnce())
		expect(resumeTurn).not.toHaveBeenCalled()
		const notice = JSON.parse(emitMessages.mock.calls[0][0][0].text)
		expect(notice.providerReview).toEqual({ expected: "groq", observed: reported })
		expect(notice.modelReview).toBeUndefined()
		expect(notice.to).toBe("")
		expect(coordinator.getRecoveryProviders("task")).toEqual(reported === "cerebras" ? ["gemini"] : ["gemini", "cerebras"])
		expect(coordinator.getRecoveryOptions("task")?.modelIds.gemini).toBe("gemini-model")
	})

	it("accepts equivalent session provider spellings", async () => {
		const { coordinator, resumeTurn } = makeCoordinator({
			order: ["nvidia", "openai"],
			keyed: ["nvidia", "openai"],
			getSessionProviderId: () => "openai-compatible",
		})
		await coordinator.handleRateLimit(attempt())
		expect(resumeTurn).toHaveBeenCalledWith("openai")
	})

	it("keeps remaining backups after a failed manual handoff and waits for an explicit choice", async () => {
		let now = 1000
		let runtime = "nvidia"
		const { coordinator, applyApiConfiguration, resumeTurn } = makeCoordinator({
			order: ["nvidia", "groq", "gemini"],
			now: () => now,
			cooldownStorage: { read: () => ({ groq: 2000, gemini: 2000 }), write: vi.fn() },
			getSessionProviderId: () => runtime,
		})
		await coordinator.handleRateLimit({ ...attempt(), taskId: "task" })
		now = 2000
		expect(await coordinator.retryWithBackup("task", "groq", resumeTurn)).toBe(false)
		expect(resumeTurn).not.toHaveBeenCalled()
		expect(coordinator.getRecoveryProviders("other")).toEqual([])
		expect(coordinator.getRecoveryProviders("task")).toEqual(["gemini"])
		expect(applyApiConfiguration).toHaveBeenCalledOnce()
		runtime = "gemini"
		expect(await coordinator.retryWithBackup("task", "gemini", resumeTurn)).toBe(true)
		expect(resumeTurn).toHaveBeenCalledOnce()
		expect(coordinator.getRecoveryOptions("task")).toBeUndefined()
	})

	it("offers another backup even if the rebuild rejects", async () => {
		let reject!: (error: Error) => void
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({
			order: ["nvidia", "groq", "gemini"],
			pendingRebuild: new Promise<void>((_, fail) => {
				reject = fail
			}),
		})
		const onResumeFailed = vi.fn()
		await coordinator.handleRateLimit({ ...attempt(), taskId: "task", onResumeFailed })
		reject(new Error("private settings"))
		await vi.waitFor(() => expect(onResumeFailed).toHaveBeenCalledOnce())
		expect(resumeTurn).not.toHaveBeenCalled()
		expect(emitMessages.mock.calls[0][0][0].text).not.toContain("private settings")
		expect(coordinator.getRecoveryProviders("task")).toEqual(["gemini"])
	})

	it("drops the handoff when the turn is cancelled during the rebuild", async () => {
		let finishRebuild!: () => void
		const pendingRebuild = new Promise<void>((resolve) => {
			finishRebuild = resolve
		})
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({ pendingRebuild, order: ["nvidia", "groq", "gemini"] })
		const onResumeFailed = vi.fn()
		const isCurrentTurn = vi.fn(() => true)

		await coordinator.handleRateLimit({ ...attempt(), taskId: "task", isCurrentTurn, onResumeFailed })
		isCurrentTurn.mockReturnValue(false)
		finishRebuild()
		await vi.waitFor(() => expect(isCurrentTurn).toHaveBeenCalledTimes(2))

		expect(resumeTurn).not.toHaveBeenCalled()
		expect(emitMessages).not.toHaveBeenCalled()
		expect(onResumeFailed).not.toHaveBeenCalled()
		expect(coordinator.getRecoveryOptions("task")).toBeUndefined()
	})

	it("shares a handoff across failure notifications from the same session", async () => {
		const { coordinator, applyApiConfiguration, askQuestion } = makeCoordinator({
			mode: "ask",
			order: ["nvidia", "groq", "gemini"],
		})
		const sourceSession = {}

		const streamed = coordinator.handleRateLimit({ ...attempt(), sourceSession })
		const repeated = coordinator.handleRateLimit({ ...attempt(), sourceSession })
		expect(repeated).toBe(streamed)
		expect(await streamed).toEqual({ kind: "switched", to: "groq" })

		// Another terminal notification can arrive after configuration already
		// names the backup, while the failed session is still being replaced.
		const late = await coordinator.handleRateLimit({ ...attempt("groq"), sourceSession })
		expect(late).toEqual({ kind: "switched", to: "groq" })
		expect(coordinator.getProviderRetryTimes()).toHaveProperty("nvidia")
		expect(coordinator.getProviderRetryTimes()).not.toHaveProperty("groq")
		expect(askQuestion).toHaveBeenCalledOnce()
		expect(applyApiConfiguration).toHaveBeenCalledOnce()
	})

	it.each([
		"removed from the order",
		"missing credentials",
		"on cooldown",
	] as const)("returns to Retry if the backup is %s when the rebuild finishes", async (change) => {
		let finishRebuild!: () => void
		const pendingRebuild = new Promise<void>((resolve) => {
			finishRebuild = resolve
		})
		const order: ApiProvider[] = ["nvidia", "groq", "gemini"]
		const keyed = ["nvidia", "gemini", "groq"]
		let cooldowns: Record<string, number> = {}
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({
			order,
			keyed,
			pendingRebuild,
			now: () => 1_000_000,
			cooldownStorage: {
				read: () => cooldowns,
				write: (retryTimes) => {
					cooldowns = retryTimes
				},
			},
		})
		const onResumeFailed = vi.fn()

		await coordinator.handleRateLimit({ ...attempt(), taskId: "task", onResumeFailed })
		switch (change) {
			case "removed from the order":
				order.splice(1, 1)
				break
			case "missing credentials":
				keyed.pop()
				break
			case "on cooldown":
				cooldowns.groq = 1_030_000
				break
		}
		finishRebuild()
		await vi.waitFor(() => expect(onResumeFailed).toHaveBeenCalledOnce())

		expect(resumeTurn).not.toHaveBeenCalled()
		const notice = JSON.parse(emitMessages.mock.calls[0][0][0].text)
		expect(notice.unavailable).toBe(true)
		expect(coordinator.getRecoveryProviders("task")).toEqual(["gemini"])
		if (change === "missing credentials") {
			expect(notice.missingCredentials).toBe(true)
		} else if (change === "on cooldown") {
			expect(notice).toMatchObject({ from: "groq", to: "", fromRetryAt: 1_030_000 })
		} else {
			expect(notice.summary).toContain("groq is no longer in Provider Priority")
		}
	})

	it("records the retry time without switching in stop mode", async () => {
		const now = 1_000_000
		const { coordinator, applyApiConfiguration, onCooldownChanged, resumeTurn } = makeCoordinator({
			mode: "stop",
			now: () => now,
		})

		const outcome = await coordinator.handleRateLimit(attempt())

		expect(outcome).toEqual({ kind: "disabled" })
		expect(coordinator.getProviderRetryTimes()).toEqual({ nvidia: now + RATE_LIMIT_COOLDOWN_MS })
		expect(onCooldownChanged).toHaveBeenCalledOnce()
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(resumeTurn).not.toHaveBeenCalled()
	})

	it("keeps the longer reported delay across turns and clears it at expiration", async () => {
		let now = 1_000_000
		const { coordinator, onCooldownChanged } = makeCoordinator({ mode: "stop", now: () => now })
		const retryAt = now + 150_000
		await coordinator.handleRateLimit({ ...attempt("openai-compatible"), retryAfterMs: 150_000 })
		coordinator.beginTurn()
		now += 1000
		await coordinator.handleRateLimit({ ...attempt("openai"), retryAfterMs: 30_000 })

		expect(coordinator.getProviderRetryTimes()).toEqual({ openai: retryAt })
		expect(onCooldownChanged).toHaveBeenCalledOnce()
		now = retryAt
		expect(coordinator.getProviderRetryTimes()).toEqual({})
	})

	it("leaves the cooldown empty for temporary overload", async () => {
		const { coordinator, emitMessages, onCooldownChanged } = makeCoordinator()
		await coordinator.handleRateLimit({ ...attempt(), kind: "overloaded", retryAfterMs: 150_000 })

		expect(coordinator.getProviderRetryTimes()).toEqual({})
		expect(onCooldownChanged).not.toHaveBeenCalled()
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).not.toHaveProperty("fromRetryAt")
	})

	it("restores active cooldowns from a reopened workspace and skips them while routing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "openprovider-workspace-cooldowns-"))
		const file = join(dir, "workspaceState.json")
		const createCooldownStorage = () => {
			const storage = new ClineFileStorage(file)
			return {
				read: () => readWorkspaceStateFromStorage(storage).providerRetryAt,
				write: (retryTimes: Record<string, number>) => {
					storage.setBatch({ providerRetryAt: retryTimes })
				},
			}
		}
		try {
			let now = 1_000_000
			const first = makeCoordinator({ mode: "stop", now: () => now, cooldownStorage: createCooldownStorage() })
			await first.coordinator.handleRateLimit({ ...attempt("groq"), retryAfterMs: 90_000 })
			await first.coordinator.handleRateLimit({ ...attempt("gemini"), retryAfterMs: 10_000 })

			now += 20_000
			const reopened = makeCoordinator({
				now: () => now,
				order: ["groq", "gemini"],
				cooldownStorage: createCooldownStorage(),
			})
			expect(reopened.coordinator.getProviderRetryTimes()).toEqual({ groq: 1_090_000 })
			expect(await reopened.coordinator.handleRateLimit(attempt())).toEqual({ kind: "switched", to: "gemini" })
			expect(createCooldownStorage().read()).not.toHaveProperty("gemini")
		} finally {
			rmSync(file, { force: true })
			rmdirSync(dir)
		}
	})

	it("clears only the recovered provider across stored aliases and discards invalid deadlines", () => {
		let stored: unknown = { openai: 1_040_000, "openai-compatible": 1_050_000, groq: 1_030_000, nvidia: "later" }
		const write = vi.fn((retryTimes: Record<string, number>) => {
			stored = retryTimes
		})
		const { coordinator, onCooldownChanged } = makeCoordinator({
			now: () => 1_000_000,
			cooldownStorage: { read: () => stored, write },
		})
		expect(coordinator.getProviderRetryTimes()).toEqual({ openai: 1_050_000, groq: 1_030_000 })

		coordinator.clearProviderCooldown("openai-compatible")
		coordinator.clearProviderCooldown("openai")

		expect(coordinator.getProviderRetryTimes()).toEqual({ groq: 1_030_000 })
		expect(write).toHaveBeenCalledExactlyOnceWith({ groq: 1_030_000 })
		expect(onCooldownChanged).toHaveBeenCalledOnce()
	})

	it("reports exhaustion when no keyed provider remains", async () => {
		const { coordinator, resumeTurn } = makeCoordinator({ keyed: ["nvidia"] })

		const outcome = await coordinator.handleRateLimit(attempt())

		expect(outcome).toEqual({ kind: "exhausted" })
		expect(resumeTurn).not.toHaveBeenCalled()
	})

	it.each(["ask", "auto"] as const)("keeps the active provider when the saved order is empty in %s mode", async (mode) => {
		const { coordinator, applyApiConfiguration, askQuestion, emitMessages, resumeTurn, getConfig } = makeCoordinator({
			mode,
			order: [],
		})

		expect(await coordinator.handleRateLimit(attempt())).toEqual({ kind: "disabled" })
		expect(getConfig().actModeApiProvider).toBe("nvidia")
		expect(coordinator.getProviderRetryTimes()).toHaveProperty("nvidia")
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(askQuestion).not.toHaveBeenCalled()
		expect(emitMessages).not.toHaveBeenCalled()
		expect(resumeTurn).not.toHaveBeenCalled()
	})

	// The whole point of the exhausted set: a second rate limit in the same turn
	// must not send us back to the provider that already failed.
	it("does not return to a provider already rate limited this turn", async () => {
		const { coordinator } = makeCoordinator({
			order: ["nvidia", "groq", "gemini"] as ApiProvider[],
		})

		await coordinator.handleRateLimit(attempt("nvidia"))
		const second = await coordinator.handleRateLimit(attempt("groq"))

		expect(second).toEqual({ kind: "switched", to: "gemini" })

		const third = await coordinator.handleRateLimit(attempt("gemini"))
		expect(third).toEqual({ kind: "exhausted" })
	})

	// The failover retry is itself a send, so it re-enters beginTurn(). If that
	// cleared the set, the chain above would loop instead of terminating.
	it("keeps its memory when the retry it started re-enters beginTurn", async () => {
		let coordinator: SdkFailoverCoordinator
		const applyApiConfiguration = vi.fn()
		let config = { actModeApiProvider: "nvidia" } as ApiConfiguration

		coordinator = new SdkFailoverCoordinator({
			getFailoverMode: () => "auto",
			getFailoverOrder: () => ["nvidia", "groq", "gemini"] as ApiProvider[],
			getMode: () => "act",
			getApiConfiguration: () => config,
			applyApiConfiguration: (next) => {
				config = next
				applyApiConfiguration(next)
			},
			hasCredentials: () => true,
			normalizeSwitch: (_previous, next) => next,
			emitMessages: vi.fn(),
			waitForPendingRebuilds: async () => {},
			// Simulates the real send path calling back into beginTurn().
			resumeTurn: () => {
				coordinator.beginTurn()
				return true
			},
			askQuestion: async () => "",
		})

		await coordinator.handleRateLimit(attempt("nvidia"))
		const second = await coordinator.handleRateLimit(attempt("groq"))

		expect(second).toEqual({ kind: "switched", to: "gemini" })
	})

	it("previews the same model as a real handoff without changing the active session", async () => {
		const { coordinator, getConfig, applyApiConfiguration, resumeTurn, emitMessages } = makeCoordinator({
			resolveSwitchModel: (_provider, mode, config) => {
				if (config.actModeApiProvider === "gemini") throw new Error("unreadable selection")
				return `${mode}-${config.actModeApiProvider}-model`
			},
		})
		expect(coordinator.previewFallbackModel("nvidia", getConfig())).toBeUndefined()
		expect(coordinator.previewFallbackModel("gemini", getConfig())).toBeUndefined()
		const preview = coordinator.previewFallbackModel("groq", getConfig())
		expect(preview).toBe("act-groq-model")
		expect(getConfig().actModeApiProvider).toBe("nvidia")
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(resumeTurn).not.toHaveBeenCalled()
		await coordinator.handleRateLimit(attempt())
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text).toModelId).toBe(preview)
	})

	it("previews configured backup models without switching or exposing credentials", async () => {
		const { coordinator, applyApiConfiguration, getConfig } = makeCoordinator({
			order: ["nvidia", "groq", "gemini", "cerebras"],
			now: () => 1000,
			cooldownStorage: { read: () => ({ groq: 5000, gemini: 6000, cerebras: 7000 }), write: vi.fn() },
			resolveSwitchModel: (provider, mode, config) => {
				if (provider === "cerebras") {
					throw new Error("unavailable model settings")
				}
				return provider === "groq" ? `${mode}-${config.actModeApiProvider}-saved` : undefined
			},
		})
		await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })
		expect(coordinator.getRecoveryOptions("other")).toBeUndefined()
		expect(coordinator.getRecoveryOptions("task-1")).toEqual({
			providers: ["groq", "gemini"],
			modelIds: { groq: "act-groq-saved" },
		})
		expect(getConfig().actModeApiProvider).toBe("nvidia")
		expect(applyApiConfiguration).not.toHaveBeenCalled()
	})

	it("rejects a stale backup preview before changing settings and accepts a refreshed choice", async () => {
		let now = 1000
		let model = "before"
		const { coordinator, applyApiConfiguration } = makeCoordinator({
			now: () => now,
			cooldownStorage: { read: () => ({ groq: 2000 }), write: vi.fn() },
			resolveSwitchModel: () => model,
			getSessionModelId: () => model,
		})
		await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })
		const preview = coordinator.getRecoveryOptions("task-1")
		const resume = vi.fn(() => true)
		now = 2000
		model = "after"
		expect(await coordinator.retryWithBackup("task-1", "groq", resume, { expectedModelId: preview?.modelIds.groq })).toBe(
			false,
		)
		expect(await coordinator.retryWithBackup("task-1", "groq", resume, { expectedModelId: "" })).toBe(false)
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(resume).not.toHaveBeenCalled()
		const updated = coordinator.getRecoveryOptions("task-1")
		expect(updated?.modelIds.groq).toBe("after")
		expect(await coordinator.retryWithBackup("task-1", "groq", resume, { expectedModelId: updated?.modelIds.groq })).toBe(
			true,
		)
		expect(resume).toHaveBeenCalledOnce()
	})

	it.each(["settings", "runtime", "task"])("stops manual recovery if the %s changes during the rebuild", async (change) => {
		let now = 1000
		let model = "approved"
		let runtime = "approved"
		let current = true
		let release!: () => void
		const { coordinator, emitMessages } = makeCoordinator({
			now: () => now,
			cooldownStorage: { read: () => ({ groq: 2000 }), write: vi.fn() },
			resolveSwitchModel: () => model,
			getSessionModelId: () => runtime,
			pendingRebuild: new Promise<void>((resolve) => {
				release = resolve
			}),
		})
		await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })
		emitMessages.mockClear()
		now = 2000
		const resume = vi.fn(() => true)
		const retry = coordinator.retryWithBackup("task-1", "groq", resume, {
			expectedModelId: "approved",
			isCurrentTurn: () => current,
		})
		if (change === "runtime") runtime = "different"
		if (change === "settings") model = "different"
		if (change === "task") current = false
		release()
		expect(await retry).toBe(false)
		expect(resume).not.toHaveBeenCalled()
		if (change === "task") {
			expect(emitMessages).not.toHaveBeenCalled()
		} else {
			expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).toMatchObject({
				unavailable: true,
				summary: expect.stringContaining("fallback model for groq changed"),
			})
		}
	})

	it("asks before switching in ask mode", async () => {
		const { coordinator, askQuestion, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			now: () => 1_000_000,
			resolveSwitchModel: () => "llama-3.3-70b-versatile",
			getSessionModelId: vi.fn().mockReturnValueOnce("source-model").mockReturnValue("llama-3.3-70b-versatile"),
		})

		const outcome = await coordinator.handleRateLimit({ ...attempt(), retryAfterMs: 45_000 })

		expect(askQuestion).toHaveBeenCalledTimes(1)
		const [question, options] = askQuestion.mock.calls[0] as unknown as [string, string[]]
		expect(question).toContain("nvidia")
		expect(question).toContain("groq")
		expect(question).toContain("Model on groq: llama-3.3-70b-versatile")
		expect(question).toContain("shares this conversation with groq")
		expect(question).toContain("Cooldown remaining at the time of this prompt · 45s")
		expect(options).toHaveLength(2)
		expect(outcome).toEqual({ kind: "switched", to: "groq" })
		expect(resumeTurn).toHaveBeenCalledTimes(1)
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).toMatchObject({
			fromModelId: "source-model",
			toModelId: "llama-3.3-70b-versatile",
		})
	})

	it.each(["different-model", undefined])("pauses an approved switch if the session reports %s", async (reported) => {
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			resolveSwitchModel: () => "approved-model",
			getSessionModelId: vi.fn().mockReturnValueOnce("source-model").mockReturnValue(reported),
		})
		const onResumeFailed = vi.fn()
		await coordinator.handleRateLimit({ ...attempt(), onResumeFailed })
		await vi.waitFor(() => expect(onResumeFailed).toHaveBeenCalledOnce())
		expect(resumeTurn).not.toHaveBeenCalled()
		expect(emitMessages).toHaveBeenCalledOnce()
		const notice = JSON.parse(emitMessages.mock.calls[0][0][0].text)
		expect(notice).toMatchObject({
			to: "",
			unavailable: true,
			modelReview: { provider: "groq", source: "session", expected: "approved-model" },
		})
		expect(notice.modelReview.observed).toBe(reported)
		expect(notice.summary).toContain(reported ? "changed before the retry" : "Could not verify")
	})

	it("keeps the approved model pending if the session cannot report model IDs", async () => {
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			resolveSwitchModel: () => "approved-model",
		})
		await coordinator.handleRateLimit(attempt())
		await vi.waitFor(() => expect(emitMessages).toHaveBeenCalledOnce())
		expect(resumeTurn).not.toHaveBeenCalled()
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text).modelReview).toEqual({
			provider: "groq",
			source: "session",
			expected: "approved-model",
		})
	})

	it("still reports the actual model after an automatic switch", async () => {
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({
			mode: "auto",
			resolveSwitchModel: () => "configured-model",
			getSessionModelId: vi.fn().mockReturnValueOnce("source-model").mockReturnValue("runtime-backup-model"),
		})
		await coordinator.handleRateLimit(attempt())
		await vi.waitFor(() => expect(resumeTurn).toHaveBeenCalledOnce())
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).toMatchObject({
			fromModelId: "source-model",
			toModelId: "runtime-backup-model",
		})
	})

	it("does not publish a model warning to another task after a stale confirmation", async () => {
		let current = true
		const { coordinator, askQuestion, applyApiConfiguration, emitMessages } = makeCoordinator({
			mode: "ask",
			resolveSwitchModel: () => (current ? "original" : "replacement"),
		})
		askQuestion.mockImplementationOnce(async () => {
			current = false
			return "Switch to groq"
		})
		expect(await coordinator.handleRateLimit({ ...attempt(), isCurrentTurn: () => current })).toEqual({ kind: "declined" })
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(emitMessages).not.toHaveBeenCalled()
	})

	it("does not show quota cooldown in an overload confirmation", async () => {
		const { coordinator, askQuestion } = makeCoordinator({ mode: "ask" })

		await coordinator.handleRateLimit({ ...attempt(), kind: "overloaded", retryAfterMs: 45_000 })

		expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining("nvidia is overloaded"), expect.any(Array))
		expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining("The model on groq is unknown."), expect.any(Array))
		expect(askQuestion).not.toHaveBeenCalledWith(expect.stringContaining("Cooldown remaining"), expect.any(Array))
	})

	it("stops the pending automatic retry if the policy changes to Ask first", async () => {
		let finishRebuild!: () => void
		const settings: { mode: FailoverMode; pendingRebuild: Promise<void> } = {
			mode: "auto",
			pendingRebuild: new Promise<void>((resolve) => {
				finishRebuild = resolve
			}),
		}
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator(settings)
		const onResumeFailed = vi.fn()

		await coordinator.handleRateLimit({ ...attempt(), onResumeFailed })
		settings.mode = "ask"
		finishRebuild()
		await vi.waitFor(() => expect(onResumeFailed).toHaveBeenCalledOnce())

		expect(resumeTurn).not.toHaveBeenCalled()
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).toMatchObject({
			unavailable: true,
			summary: expect.stringContaining("The switching mode changed to Ask first"),
		})
	})

	it("stops the confirmed retry when the selected model changes during the rebuild", async () => {
		let finishRebuild!: () => void
		let model = "approved-model"
		const { coordinator, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			resolveSwitchModel: () => model,
			pendingRebuild: new Promise<void>((resolve) => {
				finishRebuild = resolve
			}),
		})
		const onResumeFailed = vi.fn()

		await coordinator.handleRateLimit({ ...attempt(), onResumeFailed })
		model = "different-model"
		finishRebuild()
		await vi.waitFor(() => expect(onResumeFailed).toHaveBeenCalledOnce())

		expect(resumeTurn).not.toHaveBeenCalled()
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).toMatchObject({
			unavailable: true,
			summary: expect.stringContaining("The fallback model for groq changed before the retry"),
		})
	})

	it("does not switch when the approved model changed while the question was open", async () => {
		let model = "model-at-prompt"
		const { coordinator, askQuestion, applyApiConfiguration, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			resolveSwitchModel: () => model,
		})
		askQuestion.mockImplementationOnce(async () => {
			model = "model-after-prompt"
			return "Switch to groq"
		})

		expect(await coordinator.handleRateLimit(attempt())).toEqual({ kind: "declined" })
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(resumeTurn).not.toHaveBeenCalled()
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text).modelReview).toEqual({
			provider: "groq",
			source: "settings",
			expected: "model-at-prompt",
			observed: "model-after-prompt",
		})
	})

	it("stays put when the user declines", async () => {
		const { coordinator, applyApiConfiguration, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			answer: "Stay and show the error",
		})

		const outcome = await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })

		expect(outcome).toEqual({ kind: "declined" })
		expect(coordinator.getRecoveryOptions("task-1")).toBeUndefined()
		expect(emitMessages).not.toHaveBeenCalled()
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(resumeTurn).not.toHaveBeenCalled()
	})

	it.each([
		"",
		"no",
		"yes go ahead",
		"Switch to Gemini",
	])("requires the named switch choice in ask mode (%j)", async (answer) => {
		const { coordinator, applyApiConfiguration, resumeTurn } = makeCoordinator({ mode: "ask", answer })

		expect(await coordinator.handleRateLimit(attempt())).toEqual({ kind: "declined" })
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(resumeTurn).not.toHaveBeenCalled()
	})

	it("offers the updated order for manual retry when the approved provider was removed", async () => {
		const order: ApiProvider[] = ["nvidia", "groq", "gemini", "cerebras"]
		const { coordinator, askQuestion, applyApiConfiguration, resumeTurn, emitMessages } = makeCoordinator({
			mode: "ask",
			order,
		})
		askQuestion.mockImplementationOnce(async () => {
			order.splice(1, 3, "cerebras", "gemini")
			return "Switch to groq"
		})

		expect(await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })).toEqual({ kind: "declined" })
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text).summary).toContain("groq is no longer in Provider Priority")
		expect(coordinator.getRecoveryProviders("task-1")).toEqual(["cerebras", "gemini"])
		expect(coordinator.getRecoveryOptions("task-2")).toBeUndefined()
		expect(await coordinator.retryWithBackup("task-1", "groq", resumeTurn)).toBe(false)
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		expect(resumeTurn).not.toHaveBeenCalled()
		expect(await coordinator.retryWithBackup("task-1", "gemini", resumeTurn)).toBe(true)
		expect(applyApiConfiguration).toHaveBeenCalledWith(
			expect.objectContaining({ actModeApiProvider: "gemini" }),
			expect.anything(),
		)
		expect(resumeTurn).toHaveBeenCalledOnce()
	})

	it("links to API settings and filters out backups that lost credentials during confirmation", async () => {
		const keyed = ["nvidia", "gemini", "groq"]
		const { coordinator, askQuestion, emitMessages, applyApiConfiguration } = makeCoordinator({
			mode: "ask",
			order: ["nvidia", "groq", "cerebras", "gemini"],
			keyed,
			resolveSwitchModel: (provider) => `${provider}-model`,
		})
		askQuestion.mockImplementationOnce(async () => {
			keyed.pop()
			return "Switch to groq"
		})

		expect(await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })).toEqual({ kind: "declined" })
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text)).toMatchObject({
			summary: expect.stringContaining("Credentials for groq"),
			unavailable: true,
			missingCredentials: true,
		})
		expect(coordinator.getRecoveryOptions("task-1")).toEqual({ providers: ["gemini"], modelIds: { gemini: "gemini-model" } })
		expect(applyApiConfiguration).not.toHaveBeenCalled()
	})

	it("keeps a newly cooling backup visible but blocks retries until its deadline", async () => {
		let now = 1000
		const times: Record<string, number> = {}
		const { coordinator, askQuestion, emitMessages, applyApiConfiguration, resumeTurn } = makeCoordinator({
			mode: "ask",
			order: ["nvidia", "groq", "gemini"],
			now: () => now,
			cooldownStorage: { read: () => times, write: (changes) => Object.assign(times, changes) },
		})
		askQuestion.mockImplementationOnce(async () => {
			times.groq = 6000
			return "Switch to groq"
		})

		expect(await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })).toEqual({ kind: "declined" })
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text).summary).toContain("groq went on cooldown")
		expect(coordinator.getRecoveryProviders("task-1")).toEqual(["groq", "gemini"])
		expect(coordinator.getProviderRetryTimes().groq).toBe(6000)
		expect(await coordinator.retryWithBackup("task-1", "groq", resumeTurn)).toBe(false)
		expect(applyApiConfiguration).not.toHaveBeenCalled()
		now = 6000
		expect(resumeTurn).not.toHaveBeenCalled()
		expect(await coordinator.retryWithBackup("task-1", "groq", resumeTurn)).toBe(true)
		expect(resumeTurn).toHaveBeenCalledOnce()
	})

	it("offers no alternatives when switching is disabled during confirmation", async () => {
		const settings: { mode: FailoverMode } = { mode: "ask" }
		const { coordinator, askQuestion, emitMessages, applyApiConfiguration } = makeCoordinator(settings)
		askQuestion.mockImplementationOnce(async () => {
			settings.mode = "stop"
			return "Switch to groq"
		})

		expect(await coordinator.handleRateLimit({ ...attempt(), taskId: "task-1" })).toEqual({ kind: "declined" })
		expect(JSON.parse(emitMessages.mock.calls[0][0][0].text).summary).toContain("Never switch")
		settings.mode = "ask"
		expect(coordinator.getRecoveryOptions("task-1")).toBeUndefined()
		expect(applyApiConfiguration).not.toHaveBeenCalled()
	})

	it("does not ask when there is nothing to switch to", async () => {
		const { coordinator, askQuestion } = makeCoordinator({ mode: "ask", keyed: ["nvidia"] })

		const outcome = await coordinator.handleRateLimit(attempt())

		expect(outcome).toEqual({ kind: "exhausted" })
		expect(askQuestion).not.toHaveBeenCalled()
	})

	it("starts fresh on a genuinely new turn", async () => {
		const { coordinator } = makeCoordinator({ order: ["nvidia", "groq", "gemini"] as ApiProvider[] })

		await coordinator.handleRateLimit(attempt("nvidia"))
		coordinator.beginTurn()
		// The second failure comes from groq, because that is where the first
		// switch left us. Reporting nvidia again would be a stale id, which the
		// active-provider guard now treats as "already moved off that one".
		const afterNewTurn = await coordinator.handleRateLimit(attempt("groq"))

		expect(afterNewTurn).toEqual({ kind: "switched", to: "gemini" })
	})

	it("refuses to switch onto the provider already in use", async () => {
		// A stale failedProviderId used to produce a no-op switch: the banner
		// said it had moved, the resume went back to the same provider, and the
		// task looped there. Seen on Gemini, 2026-08-09.
		const { coordinator, getConfig } = makeCoordinator({ order: ["nvidia", "groq"] as ApiProvider[] })

		await coordinator.handleRateLimit(attempt("nvidia"))
		expect(getConfig().actModeApiProvider).toBe("groq")

		coordinator.beginTurn()
		const stale = await coordinator.handleRateLimit(attempt("nvidia"))

		expect(stale).toEqual({ kind: "exhausted" })
		expect(getConfig().actModeApiProvider).toBe("groq")
	})
})
