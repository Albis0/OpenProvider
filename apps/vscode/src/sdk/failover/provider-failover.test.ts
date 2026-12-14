import { mkdtempSync, rmdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ApiProvider } from "@shared/api"
import { DEFAULT_FAILOVER_ORDER } from "@shared/provider-failover"
import { ClineFileStorage } from "@shared/storage/ClineFileStorage"
import { describe, expect, it } from "vitest"
import { readGlobalStateFromStorage } from "@/core/storage/utils/state-helpers"
import { buildProviderSwitchPatch, selectNextProvider } from "./provider-failover"
import { parseRetryDelay } from "./rate-limit"

const allKeyed = () => true

function select(overrides: Partial<Parameters<typeof selectNextProvider>[0]> = {}) {
	return selectNextProvider({
		failedProviderId: undefined,
		exhausted: new Set(),
		hasCredentials: allKeyed,
		...overrides,
	})
}

describe("selectNextProvider", () => {
	it("returns the first configured provider", () => {
		expect(select({ configuredOrder: ["groq", "nvidia"] })).toEqual({ kind: "ready", provider: "groq" })
	})

	it("skips the provider that just failed", () => {
		expect(
			select({
				configuredOrder: ["groq", "nvidia"] as ApiProvider[],
				failedProviderId: "groq",
			}),
		).toEqual({ kind: "ready", provider: "nvidia" })
	})

	it("skips providers already exhausted this turn", () => {
		expect(
			select({
				configuredOrder: ["groq", "nvidia", "gemini"] as ApiProvider[],
				failedProviderId: "groq",
				exhausted: new Set(["nvidia"]),
			}),
		).toEqual({ kind: "ready", provider: "gemini" })
	})

	it("skips providers with no credentials", () => {
		expect(
			select({
				configuredOrder: ["groq", "nvidia"] as ApiProvider[],
				hasCredentials: (id) => id === "nvidia",
			}),
		).toEqual({ kind: "ready", provider: "nvidia" })
	})

	it("reports unavailable when every candidate is filtered out", () => {
		expect(
			select({
				configuredOrder: ["groq"] as ApiProvider[],
				failedProviderId: "groq",
			}),
		).toEqual({ kind: "unavailable" })
	})

	it("reports unavailable when nothing has credentials", () => {
		expect(
			select({
				configuredOrder: ["groq", "nvidia"] as ApiProvider[],
				hasCredentials: () => false,
			}),
		).toEqual({ kind: "unavailable" })
	})

	it("uses defaults for a fresh install and preserves an empty order loaded from disk", async () => {
		const directory = mkdtempSync(join(tmpdir(), "openprovider-failover-order-"))
		const settingsPath = join(directory, "globalState.json")
		try {
			const storage = new ClineFileStorage(settingsPath)
			const fresh = await readGlobalStateFromStorage(storage)
			expect(select({ configuredOrder: fresh.providerFailoverOrder })).toEqual({
				kind: "ready",
				provider: DEFAULT_FAILOVER_ORDER[0],
			})

			await storage.setBatch({ providerFailoverOrder: [] })
			const reopened = await readGlobalStateFromStorage(new ClineFileStorage(settingsPath))
			expect(reopened.providerFailoverOrder).toEqual([])
			expect(select({ configuredOrder: reopened.providerFailoverOrder })).toEqual({ kind: "unavailable" })
		} finally {
			rmSync(settingsPath, { force: true })
			rmdirSync(directory)
		}
	})

	// `openai-compatible` and `openai` are the same provider spelled two ways;
	// a spelling-only difference must not read as a different provider, or the
	// failed provider would be selected again immediately.
	it("compares providers by canonical spelling", () => {
		expect(
			select({
				configuredOrder: ["openai", "nvidia"] as ApiProvider[],
				failedProviderId: "openai-compatible",
			}),
		).toEqual({ kind: "ready", provider: "nvidia" })
	})

	it("does not count the active provider or a provider without credentials as a cooling backup", () => {
		expect(
			select({
				configuredOrder: ["openai", "nvidia"],
				activeProviderId: "openai",
				cooldownUntil: new Map([
					["openai", 120],
					["nvidia", 150],
				]),
				hasCredentials: (id) => id === "openai",
				now: () => 100,
			}),
		).toEqual({ kind: "unavailable" })
	})

	it("uses a canonical provider ID when a saved fallback contains an alias", () => {
		expect(select({ configuredOrder: ["openai-compatible", "openai", "groq"] as ApiProvider[] })).toEqual({
			kind: "ready",
			provider: "openai",
		})
	})

	it("returns the keyed cooling backups in priority order when every backup is waiting", () => {
		expect(
			select({
				configuredOrder: ["nvidia", "groq", "gemini"],
				hasCredentials: (id) => id !== "gemini",
				cooldownUntil: new Map([
					["nvidia", 180],
					["groq", 140],
					["gemini", 120],
				]),
				now: () => 100,
			}),
		).toEqual({ kind: "cooling", providers: ["nvidia", "groq"] })
	})
})

describe("buildProviderSwitchPatch", () => {
	it("writes the act-mode provider field", () => {
		expect(buildProviderSwitchPatch("groq" as ApiProvider, "act")).toEqual({ actModeApiProvider: "groq" })
	})

	it("writes the plan-mode provider field", () => {
		expect(buildProviderSwitchPatch("groq" as ApiProvider, "plan")).toEqual({ planModeApiProvider: "groq" })
	})
})

describe("parseRetryDelay", () => {
	it("reads Gemini's fractional seconds", () => {
		expect(parseRetryDelay("Please retry in 48.09s.")).toBe(48_090)
	})

	it("reads a compound minutes+seconds delay", () => {
		expect(parseRetryDelay("Please try again in 2m30s")).toBe(150_000)
	})

	it("reads retry-after", () => {
		expect(parseRetryDelay("retry-after: 30")).toBe(30_000)
	})

	it("reads explicit milliseconds", () => {
		expect(parseRetryDelay("try again in 500ms")).toBe(500)
	})

	it("returns undefined rather than guessing", () => {
		expect(parseRetryDelay("429 Too Many Requests")).toBeUndefined()
	})
	it.each([
		["Rate limit. Please retry in 1h20m.", 4_800_000],
		["Try again after 1 day 2 hours", 93_600_000],
		["Retry-after: 2s500ms", 2500],
		["Retry after 30", 30_000],
		["Retry in 30 requests", undefined],
		["Retry-after: 30 widgets", undefined],
		["Retry in 5m 6m", undefined],
		["Retry after your quota resets. Please try again in 18.25s.", 18_250],
		["Retry-after: n/a\r\nRetry-after: 45", 45_000],
	])("interprets %j as %s milliseconds", (message, expected) => {
		expect(parseRetryDelay(message)).toBe(expected)
	})
})
