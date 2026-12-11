import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ProviderFailoverRow } from "./ProviderFailoverRow"

const { navigateToSettings, getRetryTimes } = vi.hoisted(() => ({
	navigateToSettings: vi.fn(),
	getRetryTimes: vi.fn<() => Record<string, number>>(),
}))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ navigateToSettings, providerRetryAt: getRetryTimes() }),
}))

describe("ProviderFailoverRow", () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.clearAllMocks()
	})

	it("shows the earliest backup countdown and opens Provider Priority", () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		getRetryTimes.mockReturnValue({ nvidia: Date.now() + 60_000, groq: Date.now() + 2_000 })
		render(
			<ProviderFailoverRow
				text={JSON.stringify({ unavailable: true, nextBackup: "groq", summary: "Backups were on cooldown." })}
			/>,
		)

		expect(screen.getByText("Earliest fallback · groq · cooldown ends in 2s")).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Open Provider Priority" }))
		expect(navigateToSettings).toHaveBeenCalledWith("provider-priority")
		act(() => vi.advanceTimersByTime(2000))
		expect(screen.queryByText(/cooldown ends in/)).not.toBeInTheDocument()
	})

	it("keeps the plain-text notices in saved conversations", () => {
		render(<ProviderFailoverRow text="An older provider notice." />)

		expect(screen.getByText("An older provider notice.")).toBeInTheDocument()
		expect(screen.queryByRole("button", { name: "Open Provider Priority" })).not.toBeInTheDocument()
	})
})
