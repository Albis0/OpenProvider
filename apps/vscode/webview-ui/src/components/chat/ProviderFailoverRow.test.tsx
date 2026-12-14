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
