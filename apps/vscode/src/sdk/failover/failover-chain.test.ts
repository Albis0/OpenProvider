import type { ApiConfiguration, ApiProvider } from "@shared/api"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { SdkSessionRebuildScheduler, type SdkSessionRebuildSchedulerOptions } from "../sdk-session-rebuild-scheduler"
import { classifyFailure } from "./failure-classifier"
import { SdkFailoverCoordinator } from "./sdk-failover-coordinator"

/**
 * End-to-end failover, with the provider error injected rather than waited for.
 *
 * This exists because the bug it covers was invisible to every other kind of
 * test. Each piece worked: the classifier classified, the selector selected,
 * the switcher switched — and the feature did nothing, because the thing that
 * calls them was hung off a callback the SDK never fires for provider errors.
 * Only a test that starts from a real provider error and asserts on the
 * observable outcome can catch that, and waiting for a live 429 to find out is
 * how it survived three releases.
 *
 * The seam is `classifyFailure` → `handleRateLimit`, i.e. exactly what
 * `SdkController.tryFailoverOnProviderFailure` does. The controller itself
 * needs an extension host, so the two-line body is mirrored here instead.
 */

/** Verbatim from NVIDIA, mid-task, 2026-08-08. */
const NVIDIA_RATE_LIMIT = "ResourceExhausted: Worker local total request limit reached (32/32)"

interface Harness {
	coordinator: SdkFailoverCoordinator
	messages: ClineMessage[]
	config: () => ApiConfiguration
	resumed: () => number
	setNow: (ms: number) => void
	/** Mirrors SdkController.tryFailoverOnProviderFailure. */
	fail: (error: unknown, providerId: string) => Promise<boolean>
}

function makeHarness(
	options: {
		mode?: "ask" | "auto" | "stop"
		order?: ApiProvider[]
		withKeys?: string[]
		answer?: string
		scheduleRebuild?: (next: ApiConfiguration) => Promise<void>
	} = {},
): Harness {
	const withKeys = options.withKeys ?? ["nvidia", "groq", "gemini"]
	let config: ApiConfiguration = { actModeApiProvider: "nvidia" } as ApiConfiguration
	const messages: ClineMessage[] = []
	let resumed = 0
	let now = 1_000_000

	const coordinator = new SdkFailoverCoordinator({
		getFailoverMode: () => options.mode ?? "auto",
		getFailoverOrder: () => options.order ?? (["nvidia", "groq", "gemini"] as ApiProvider[]),
		getMode: () => "act",
		getApiConfiguration: () => config,
		applyApiConfiguration: (next) => {
			config = next
			return options.scheduleRebuild?.(next)
		},
		hasCredentials: (providerId) => withKeys.includes(providerId),
		normalizeSwitch: (_previous, next) => next,
		emitMessages: (batch) => messages.push(...batch),
		waitForPendingRebuilds: async () => {},
		resumeTurn: () => {
			resumed += 1
			return true
		},
		askQuestion: async () => options.answer ?? "Switch to groq",
		now: () => now,
	})

	const fail = async (error: unknown, providerId: string): Promise<boolean> => {
		const classification = classifyFailure({
			error,
			providerId,
			priorFailuresThisTurn: coordinator.failureCountFor(providerId),
		})
		coordinator.recordFailure(providerId)
		if (!classification.shouldFailover) {
			return false
		}
		const outcome = await coordinator.handleRateLimit({
			failedProviderId: providerId,
			taskId: "task-1",
			summary: classification.summary,
			kind: classification.kind,
			retryAfterMs: classification.retryAfterMs,
		})
		return outcome.kind === "switched"
	}

	return {
		coordinator,
		messages,
		config: () => config,
		resumed: () => resumed,
		setNow: (ms) => {
			now = ms
		},
		fail,
	}
}

const bannerPayloads = (messages: ClineMessage[]) =>
	messages.filter((m) => m.say === "provider_failover").map((m) => JSON.parse(m.text ?? "{}"))

describe("failover chain, from a real provider error", () => {
	let harness: Harness

	beforeEach(() => {
		harness = makeHarness()
		harness.coordinator.beginTurn()
	})

	it("switches provider and resumes the turn on NVIDIA's real rate limit", async () => {
		const switched = await harness.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")

		expect(switched).toBe(true)
		expect(harness.config().actModeApiProvider).toBe("groq")
		// The turn continuing is the whole point; a switch that does not resume
		// leaves the user staring at a stopped task.
		expect(harness.resumed()).toBe(1)
	})

	it("tells the user, with both provider ids as data", async () => {
		await harness.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")

		expect(bannerPayloads(harness.messages)).toEqual([
			{ from: "nvidia", to: "groq", fromRetryAt: 1_120_000, summary: NVIDIA_RATE_LIMIT },
		])
	})

	it("switches on a provider code even when the message supplies no quota clue", async () => {
		const error = Object.assign(new Error("Request rejected"), { code: "rate_limit_exceeded" })

		expect(await harness.fail(error, "nvidia")).toBe(true)
		expect(harness.config().actModeApiProvider).toBe("groq")
		expect(harness.coordinator.getProviderRetryTimes()).toHaveProperty("nvidia")
	})

	it("uses a later valid text hint for the retry time after switching providers", async () => {
		const error = new Error("Rate limit reached. Retry after the quota resets. Please try again in 18.25s.")

		expect(await harness.fail(error, "nvidia")).toBe(true)
		expect(harness.coordinator.getProviderRetryTimes()).toEqual({ nvidia: 1_018_250 })
		expect(bannerPayloads(harness.messages).at(-1)).toMatchObject({ fromRetryAt: 1_018_250 })
	})

	it("walks down the chain as each provider gives out", async () => {
		await harness.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")
		await harness.fail(new Error(NVIDIA_RATE_LIMIT), "groq")

		expect(harness.config().actModeApiProvider).toBe("gemini")
		expect(harness.resumed()).toBe(2)
	})

	it("says so instead of going quiet when nothing is left", async () => {
		const solo = makeHarness({ withKeys: ["nvidia"] })
		solo.coordinator.beginTurn()

		const switched = await solo.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")

		expect(switched).toBe(false)
		// The regression that made this whole feature look broken: no switch AND
		// no explanation is indistinguishable from a dead code path.
		const [banner] = bannerPayloads(solo.messages)
		expect(banner.to).toBe("")
		expect(banner.summary).toMatch(/no other provider/i)
	})

	it("leaves errors alone that switching cannot fix", async () => {
		const switched = await harness.fail(new Error("401 Invalid API key provided"), "nvidia")

		expect(switched).toBe(false)
		expect(harness.config().actModeApiProvider).toBe("nvidia")
		expect(harness.messages).toHaveLength(0)
	})

	it("moves off a provider that fails twice with wording nobody recognises", async () => {
		const first = await harness.fail(new Error("something nobody has seen"), "nvidia")
		expect(first).toBe(false)

		const second = await harness.fail(new Error("something nobody has seen"), "nvidia")
		expect(second).toBe(true)
		expect(harness.config().actModeApiProvider).toBe("groq")
	})

	it("does nothing when the user set mode to stop", async () => {
		const stopped = makeHarness({ mode: "stop" })
		stopped.coordinator.beginTurn()

		expect(await stopped.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")).toBe(false)
		expect(stopped.config().actModeApiProvider).toBe("nvidia")
	})

	it("honours a refusal in ask mode", async () => {
		const asked = makeHarness({ mode: "ask", answer: "Stay and show the error" })
		asked.coordinator.beginTurn()

		expect(await asked.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")).toBe(false)
		expect(asked.config().actModeApiProvider).toBe("nvidia")
	})

	describe("cooldown across turns", () => {
		it("does not return to a provider that was just rate limited", async () => {
			await harness.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")
			expect(harness.config().actModeApiProvider).toBe("groq")

			// New turn: the per-turn exhausted set resets, but nvidia's quota has
			// not. Without a cooldown the next failure walks straight back onto it.
			harness.coordinator.beginTurn()
			await harness.fail(new Error(NVIDIA_RATE_LIMIT), "groq")

			expect(harness.config().actModeApiProvider).toBe("gemini")
		})

		it("returns to it once the cooldown expires", async () => {
			await harness.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")

			harness.setNow(1_000_000 + 200_000)
			harness.coordinator.beginTurn()
			await harness.fail(new Error(NVIDIA_RATE_LIMIT), "groq")

			expect(harness.config().actModeApiProvider).toBe("nvidia")
		})

		it("stops when the only fallback is cooling and reports why", async () => {
			const pair = makeHarness({ withKeys: ["nvidia", "groq"], order: ["nvidia", "groq"] as ApiProvider[] })
			pair.coordinator.beginTurn()

			await pair.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")
			expect(pair.config().actModeApiProvider).toBe("groq")

			pair.coordinator.beginTurn()
			const switched = await pair.fail(new Error(NVIDIA_RATE_LIMIT), "groq")

			expect(switched).toBe(false)
			expect(pair.config().actModeApiProvider).toBe("groq")
			expect(pair.resumed()).toBe(1)
			expect(bannerPayloads(pair.messages).at(-1)).toMatchObject({
				summary: expect.stringMatching(/were on cooldown/),
				unavailable: true,
			})
			expect(pair.coordinator.getRecoveryProviders("task-1")).toEqual(["nvidia"])
		})

		it("resumes the same task once on a cooled backup after an explicit retry", async () => {
			const pair = makeHarness({ withKeys: ["nvidia", "groq"], order: ["nvidia", "groq"] })
			const error = Object.assign(new Error("Rate limited"), { statusCode: 429, retryAfterMs: 3000 })
			await pair.fail(error, "nvidia")
			await pair.fail(new Error(NVIDIA_RATE_LIMIT), "groq")

			expect(await pair.coordinator.retryWithBackup("task-1", "nvidia", () => true)).toBe(false)
			pair.setNow(1_003_000)
			expect(await pair.coordinator.retryWithBackup("other-task", "nvidia", () => true)).toBe(false)
			expect(await pair.coordinator.retryWithBackup("task-1", "gemini", () => true)).toBe(false)

			const resume = vi.fn(() => true)
			const retry = pair.coordinator.retryWithBackup("task-1", "nvidia", resume)
			expect(await pair.coordinator.retryWithBackup("task-1", "nvidia", () => true)).toBe(false)
			expect(await retry).toBe(true)
			expect(pair.config().actModeApiProvider).toBe("nvidia")
			expect(resume).toHaveBeenCalledOnce()
			expect(pair.resumed()).toBe(1)
			expect(pair.coordinator.getRecoveryProviders("task-1")).toEqual([])
			expect(bannerPayloads(pair.messages).at(-1)).toMatchObject({
				from: "groq",
				to: "nvidia",
				fromRetryAt: 1_120_000,
			})
		})

		it("lets the user pick a lower-priority ready backup without changing fallback order", async () => {
			const order: ApiProvider[] = ["nvidia", "groq", "gemini"]
			const chain = makeHarness({ order })
			const limited = Object.assign(new Error("Rate limited"), { statusCode: 429, retryAfterMs: 3000 })
			await chain.fail(limited, "nvidia")
			await chain.fail(limited, "groq")
			await chain.fail(limited, "gemini")
			expect(chain.coordinator.getRecoveryProviders("task-1")).toEqual(["nvidia", "groq"])
			const resume = vi.fn(() => true)
			expect(await chain.coordinator.retryWithBackup("task-1", "groq", resume)).toBe(false)
			chain.setNow(1_003_000)
			expect(await chain.coordinator.retryWithBackup("task-1", "groq", resume)).toBe(true)
			expect(chain.config().actModeApiProvider).toBe("groq")
			expect(resume).toHaveBeenCalledOnce()
			expect(order).toEqual(["nvidia", "groq", "gemini"])
		})

		it("rechecks credentials and the failed turn before resuming", async () => {
			const keys = ["nvidia", "groq"]
			const pair = makeHarness({ withKeys: keys, order: ["nvidia", "groq"] })
			await pair.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")
			await pair.fail(new Error(NVIDIA_RATE_LIMIT), "groq")
			pair.setNow(1_120_000)

			keys.shift()
			expect(await pair.coordinator.retryWithBackup("task-1", "nvidia", () => true)).toBe(false)
			keys.push("nvidia")
			expect(await pair.coordinator.retryWithBackup("task-1", "nvidia", () => false)).toBe(false)
			expect(pair.resumed()).toBe(1)
			expect(bannerPayloads(pair.messages).at(-1)).toMatchObject({ unavailable: true })
		})

		it("honors the provider's reported delay in both the countdown and fallback", async () => {
			const error = Object.assign(new Error("Request rejected"), { statusCode: 429, retryAfterMs: 30_000 })
			expect(await harness.fail(error, "nvidia")).toBe(true)
			expect(harness.coordinator.getProviderRetryTimes()).toEqual({ nvidia: 1_030_000 })

			harness.setNow(1_030_000)
			harness.coordinator.beginTurn()
			expect(await harness.fail(new Error(NVIDIA_RATE_LIMIT), "groq")).toBe(true)
			expect(harness.config().actModeApiProvider).toBe("nvidia")
		})
	})

	describe("the second provider also failing", () => {
		/**
		 * The shape that hung a real task: nvidia handed off to gemini, gemini hit
		 * its own quota, and the turn sat on "Thinking..." until it was cancelled.
		 */
		it("does not switch onto the provider it is already using", async () => {
			await harness.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")
			expect(harness.config().actModeApiProvider).toBe("groq")

			// A stale provider id — the session still names the provider we left.
			// Without the active-provider guard this "switches" groq→groq, emits a
			// banner, and resumes straight back into the failure.
			const switched = await harness.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")

			expect(harness.config().actModeApiProvider).toBe("gemini")
			expect(switched).toBe(true)
		})

		it("gives up cleanly when the last provider fails too", async () => {
			const pair = makeHarness({ withKeys: ["nvidia", "groq"], order: ["nvidia", "groq"] as ApiProvider[] })
			pair.coordinator.beginTurn()

			await pair.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")
			const switched = await pair.fail(new Error(NVIDIA_RATE_LIMIT), "groq")

			// False is what closes the turn. Returning true here is what left the
			// spinner running forever.
			expect(switched).toBe(false)
			const banner = bannerPayloads(pair.messages).at(-1)
			expect(banner?.to).toBe("")
		})

		it("waits for the queued rebuild without blocking the failing session's event handler", async () => {
			const session = { isRunning: true } as NonNullable<
				ReturnType<SdkSessionRebuildSchedulerOptions["sessions"]["getActiveSession"]>
			>
			const scheduler = new SdkSessionRebuildScheduler({ sessions: { getActiveSession: () => session } })
			const rebuild = vi.fn().mockResolvedValue(undefined)
			const slow = makeHarness({
				scheduleRebuild: () => scheduler.request("provider", rebuild),
			})

			const outcome = await slow.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")

			expect(outcome).toBe(true)
			expect(slow.config().actModeApiProvider).toBe("groq")
			expect(rebuild).not.toHaveBeenCalled()
			expect(slow.resumed()).toBe(0)
			expect(bannerPayloads(slow.messages)).toEqual([])

			session.isRunning = false
			scheduler.sessionBecameIdle()
			await vi.waitFor(() => expect(slow.resumed()).toBe(1))
			expect(rebuild).toHaveBeenCalledOnce()
			expect(bannerPayloads(slow.messages)).toEqual([
				{ from: "nvidia", to: "groq", fromRetryAt: 1_120_000, summary: NVIDIA_RATE_LIMIT },
			])
		})
	})

	it("does not loop between two providers inside one turn", async () => {
		const pair = makeHarness({ withKeys: ["nvidia", "groq"], order: ["nvidia", "groq"] as ApiProvider[] })
		pair.coordinator.beginTurn()

		await pair.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")
		await pair.fail(new Error(NVIDIA_RATE_LIMIT), "groq")
		const third = await pair.fail(new Error(NVIDIA_RATE_LIMIT), "nvidia")

		// Both are exhausted for this turn, so there is nowhere left to go.
		expect(third).toBe(false)
	})
})

describe("the event path is what actually fires", () => {
	/**
	 * Guards the specific mistake this work fixed: failover hung off
	 * `onSendError`, which the SDK does not call for provider errors. If the
	 * hook is ever removed from the event coordinator's options this fails,
	 * rather than the feature going quietly dead again.
	 */
	it("keeps a provider-failure hook on the session event coordinator", async () => {
		const module = await import("../sdk-session-event-coordinator")
		const source = await import("node:fs/promises").then((fs) =>
			fs.readFile(new URL("../sdk-session-event-coordinator.ts", import.meta.url), "utf8"),
		)

		expect(module.SdkSessionEventCoordinator).toBeTypeOf("function")
		expect(source).toContain("handleProviderFailure")
		// It must be reached from the agent-error branch, not merely declared.
		expect(source).toMatch(/agentFailure[\s\S]{0,800}handleProviderFailure/)
	})
})

describe("classifier and coordinator agree", () => {
	it("passes the classified kind through to the question the user sees", async () => {
		const asked = makeHarness({ mode: "ask", answer: "Stay and show the error" })
		asked.coordinator.beginTurn()
		const askQuestion = vi.fn(async (_question: string, _options: string[]) => "Stay and show the error")

		const coordinator = new SdkFailoverCoordinator({
			getFailoverMode: () => "ask",
			getFailoverOrder: () => ["nvidia", "groq"] as ApiProvider[],
			getMode: () => "act",
			getApiConfiguration: () => ({ actModeApiProvider: "nvidia" }) as ApiConfiguration,
			applyApiConfiguration: () => {},
			hasCredentials: () => true,
			normalizeSwitch: (_p, n) => n,
			emitMessages: () => {},
			waitForPendingRebuilds: async () => {},
			resumeTurn: () => true,
			askQuestion,
		})

		await coordinator.handleRateLimit({
			failedProviderId: "nvidia",
			summary: "503 upstream",
			kind: "overloaded",
		})

		// Not "hit its rate limit" — saying the wrong reason trains the user to
		// stop reading the prompt.
		expect(askQuestion.mock.calls[0]?.[0]).toContain("is overloaded")
		expect(asked.messages).toHaveLength(0)
	})
})
