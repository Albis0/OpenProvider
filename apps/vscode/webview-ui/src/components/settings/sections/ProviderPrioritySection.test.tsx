import type { ApiProvider } from "@shared/api"
import { DEFAULT_FAILOVER_ORDER } from "@shared/provider-failover"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { StateServiceClient } from "@/services/grpc-client"
import ProviderPrioritySection from "./ProviderPrioritySection"

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: vi.fn() }))
vi.mock("@/hooks/useProviderListings", () => ({ useProviderListings: () => ({ providers: [] }) }))
vi.mock("@/services/grpc-client", () => ({
	StateServiceClient: { updateSettings: vi.fn() },
}))

const updateSettings = vi.mocked(StateServiceClient.updateSettings)

function setSavedOrder(providerFailoverOrder?: ApiProvider[]) {
	vi.mocked(useExtensionState).mockReturnValue({ providerFailoverOrder } as ExtensionStateContextType)
}

function openProviderPriority() {
	return render(<ProviderPrioritySection renderSectionHeader={() => null} />)
}

describe("Provider Priority fallback order", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		updateSettings.mockResolvedValue({})
		setSavedOrder()
	})

	it("shows the defaults when the order is unset", () => {
		openProviderPriority()

		expect(screen.getAllByRole("listitem")).toHaveLength(DEFAULT_FAILOVER_ORDER.length)
		expect(screen.queryByRole("button", { name: "Restore default order" })).not.toBeInTheDocument()
		expect(updateSettings).not.toHaveBeenCalled()
	})

	it("saves an empty order when the last provider is removed and keeps it on reopening settings", async () => {
		setSavedOrder(["nvidia"])
		const { unmount } = openProviderPriority()
		fireEvent.click(screen.getByRole("button", { name: "Remove nvidia" }))
		await waitFor(() => expect(screen.getByRole("button", { name: "Remove nvidia" })).toBeEnabled())
		expect(updateSettings).toHaveBeenCalledWith(
			expect.objectContaining({ providerFailoverOrder: [], providerFailoverOrderSet: true }),
		)

		unmount()
		setSavedOrder([])
		openProviderPriority()
		expect(screen.queryAllByRole("listitem")).toHaveLength(0)
		expect(screen.getByText("The list is empty. OpenProvider will stay on the active provider.")).toBeInTheDocument()
	})

	it("can restore the built-in order after a save failure", async () => {
		setSavedOrder([])
		updateSettings.mockRejectedValueOnce(new Error("Save failed"))
		openProviderPriority()
		const restore = screen.getByRole("button", { name: "Restore default order" })
		fireEvent.click(restore)
		expect(restore).toBeDisabled()
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the fallback order")

		fireEvent.click(restore)
		await waitFor(() => expect(restore).toBeEnabled())
		expect(updateSettings).toHaveBeenLastCalledWith(
			expect.objectContaining({ providerFailoverOrder: DEFAULT_FAILOVER_ORDER, providerFailoverOrderSet: true }),
		)
		expect(screen.queryByRole("alert")).not.toBeInTheDocument()
	})
})
