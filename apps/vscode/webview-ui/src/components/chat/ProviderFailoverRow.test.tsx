import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ProviderFailoverRow } from "./ProviderFailoverRow"

const { navigateToSettings, getRetryTimes } = vi.hoisted(() => ({
	navigateToSettings: vi.fn(),
	getRetryTimes: vi.fn<() => Record<string, number> | undefined>(),
}))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ navigateToSettings, providerRetryAt: getRetryTimes() }),
}))

describe("ProviderFailoverRow", () => {
	afterEach(() => {
		vi.clearAllMocks()
		getRetryTimes.mockReset()
		vi.useRealTimers()
	})

	it("shows the old provider's retry time, follows extensions, and hides it once cleared", () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		const retryAt = Date.now() + 2000
		const text = JSON.stringify({ from: "nvidia", to: "groq", summary: "429", fromRetryAt: retryAt })
		const { rerender } = render(<ProviderFailoverRow text={text} />)
		const countdown = screen.getByText("nvidia is rate limited · cooldown ends in 2s")
		expect(countdown).toHaveAttribute("datetime", new Date(retryAt).toISOString())
		expect(screen.getByText(/^Retry after /)).toBeInTheDocument()
		act(() => vi.advanceTimersByTime(1000))
		expect(screen.getByText("nvidia is rate limited · cooldown ends in 1s")).toBeInTheDocument()

		getRetryTimes.mockReturnValue({ nvidia: retryAt + 4000 })
		rerender(<ProviderFailoverRow text={text} />)
		expect(screen.getByText("nvidia is rate limited · cooldown ends in 5s")).toBeInTheDocument()

		getRetryTimes.mockReturnValue({})
		rerender(<ProviderFailoverRow text={text} />)
		expect(screen.queryByText(/cooldown ends in/)).not.toBeInTheDocument()
	})

	it.each([
		"nvidia",
		undefined,
		{ bad: true },
	])("distinguishes the selected provider from the active session (%j)", (observed) => {
		const text = JSON.stringify({
			unavailable: true,
			summary: "Check your provider.",
			providerReview: { expected: "groq", observed },
		})
		render(<ProviderFailoverRow text={text} />)
		expect(screen.getByText("Retry paused · groq")).toBeVisible()
		expect(screen.getByText("Selected provider")).toBeVisible()
		expect(screen.getByText("groq")).toBeVisible()
		expect(screen.getByText("Session provider")).toBeVisible()
		expect(screen.getByText(typeof observed === "string" ? observed : "Provider unknown")).toBeVisible()
		expect(screen.queryByText("Provider switched")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Open API Configuration" }))
		expect(navigateToSettings).toHaveBeenCalledWith("api-config")
	})

	it("tracks the interrupted backup's cooldown without claiming a successful switch", () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		const retryAt = Date.now() + 2500
		const text = JSON.stringify({ unavailable: true, from: "groq", to: "", fromRetryAt: retryAt, summary: "Switch paused." })
		const { rerender } = render(<ProviderFailoverRow text={text} />)
		expect(screen.getByText("groq is rate limited · cooldown ends in 3s")).toBeVisible()
		expect(screen.getByText(/^Retry after /)).toBeVisible()
		expect(screen.queryByText("Provider switched")).not.toBeInTheDocument()
		getRetryTimes.mockReturnValue({ groq: retryAt + 1000 })
		rerender(<ProviderFailoverRow text={text} />)
		expect(screen.getByText("groq is rate limited · cooldown ends in 4s")).toBeVisible()
		act(() => vi.advanceTimersByTime(3500))
		expect(screen.queryByText(/cooldown ends in/)).not.toBeInTheDocument()
	})

	it("shows the old and new model alongside a provider switch", () => {
		render(
			<ProviderFailoverRow
				text={JSON.stringify({
					from: "nvidia",
					to: "groq",
					fromModelId: "source-model",
					toModelId: "destination-model",
					summary: "429",
				})}
			/>,
		)

		expect(screen.getByText("nvidia")).toBeInTheDocument()
		expect(screen.getByText("groq")).toBeInTheDocument()
		expect(screen.getByText("source-model")).toBeInTheDocument()
		expect(screen.getByText("destination-model")).toBeInTheDocument()
	})

	it.each(["settings", "session"])("shows the approved model and the %s model with a link to API settings", (source) => {
		render(
			<ProviderFailoverRow
				text={JSON.stringify({
					unavailable: true,
					summary: "Review the model before retrying.",
					modelReview: { provider: "groq", source, expected: "approved-model", observed: "changed-model" },
				})}
			/>,
		)
		expect(screen.getByText("Retry paused · groq")).toBeVisible()
		expect(screen.getByText("Approved")).toBeVisible()
		expect(screen.getByText("approved-model")).toBeVisible()
		expect(screen.getByText(source === "settings" ? "Settings" : "Session")).toBeVisible()
		expect(screen.getByText("changed-model")).toBeVisible()
		expect(screen.queryByText("Provider switched")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Open API Configuration" }))
		expect(navigateToSettings).toHaveBeenCalledWith("api-config")
	})

	it("renders an unreported model safely in a saved notice", () => {
		render(
			<ProviderFailoverRow
				text={JSON.stringify({
					unavailable: true,
					summary: "Could not verify the model.",
					modelReview: { provider: "groq", source: "session", expected: "approved-model", observed: { bad: true } },
				})}
			/>,
		)
		expect(screen.getByText("Model unknown")).toBeVisible()
		expect(screen.getByText("approved-model")).toBeVisible()
	})

	it("opens API Configuration for missing credentials without showing a model mismatch", () => {
		const text = JSON.stringify({
			unavailable: true,
			summary: "Credentials for groq are no longer available.",
			missingCredentials: true,
		})
		render(<ProviderFailoverRow text={text} />)
		expect(screen.getByText("Credentials for groq are no longer available.")).toBeVisible()
		expect(screen.queryByText("Approved")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Open API Configuration" }))
		expect(navigateToSettings).toHaveBeenCalledWith("api-config")
	})

	it("shows the failed fallback reason and opens Provider Priority", () => {
		render(<ProviderFailoverRow text={JSON.stringify({ unavailable: true, summary: "Backups were on cooldown." })} />)

		expect(screen.getByText("Backups were on cooldown.")).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Open Provider Priority" }))
		expect(navigateToSettings).toHaveBeenCalledWith("provider-priority")
	})

	it("keeps the plain-text notices in saved conversations", () => {
		render(<ProviderFailoverRow text="An older provider notice." />)

		expect(screen.getByText("An older provider notice.")).toBeInTheDocument()
		expect(screen.queryByRole("button", { name: "Open Provider Priority" })).not.toBeInTheDocument()
	})
})
