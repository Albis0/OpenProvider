import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ProviderFailoverRow } from "./ProviderFailoverRow"

const navigateToSettings = vi.hoisted(() => vi.fn())
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ navigateToSettings }),
}))

describe("ProviderFailoverRow", () => {
	afterEach(() => {
		vi.clearAllMocks()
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
