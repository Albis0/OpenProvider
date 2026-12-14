import type { ApiProvider } from "@shared/api"
import { DEFAULT_FAILOVER_ORDER } from "@shared/provider-failover"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { ModelsServiceClient, StateServiceClient } from "@/services/grpc-client"
import ProviderPrioritySection from "./ProviderPrioritySection"

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: vi.fn() }))
vi.mock("@/hooks/useProviderListings", () => ({ useProviderListings: () => ({ providers: [] }) }))
vi.mock("@/services/grpc-client", () => ({
	ModelsServiceClient: { getProviderFailoverStatus: vi.fn() },
	StateServiceClient: { updateSettings: vi.fn() },
}))

const updateSettings = vi.mocked(StateServiceClient.updateSettings)
const getProviderFailoverStatus = vi.mocked(ModelsServiceClient.getProviderFailoverStatus)

function setSavedOrder(
	providerFailoverOrder?: ApiProvider[],
	providerRetryAt?: Record<string, number>,
	state: Partial<ExtensionStateContextType> = {},
) {
	vi.mocked(useExtensionState).mockReturnValue({
		providerFailoverOrder,
		providerRetryAt,
		...state,
	} as ExtensionStateContextType)
}

function openProviderPriority(onOpenApiConfiguration = vi.fn()) {
	return render(<ProviderPrioritySection onOpenApiConfiguration={onOpenApiConfiguration} renderSectionHeader={() => null} />)
}

describe("Provider Priority fallback order", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		updateSettings.mockResolvedValue({})
		getProviderFailoverStatus.mockResolvedValue({ providers: [] })
		setSavedOrder()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("shows the defaults when the order is unset", async () => {
		openProviderPriority()

		expect(screen.getAllByRole("listitem")).toHaveLength(DEFAULT_FAILOVER_ORDER.length)
		expect(screen.queryByRole("button", { name: "Restore default order" })).not.toBeInTheDocument()
		expect(updateSettings).not.toHaveBeenCalled()
		await waitFor(() => expect(getProviderFailoverStatus).toHaveBeenCalledOnce())
	})

	it("previews the next available backup for the current mode as a cooldown expires", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		const order: ApiProvider[] = ["nvidia", "gemini", "cerebras", "groq"]
		const state = { mode: "plan", apiConfiguration: { planModeApiProvider: "nvidia", actModeApiProvider: "groq" } } as const
		const retryTimes = { gemini: Date.now() + 1000 }
		setSavedOrder(order, retryTimes, state)
		getProviderFailoverStatus.mockResolvedValue({
			providers: order.map((providerId) => ({ providerId, hasCredentials: providerId !== "cerebras" })),
		})
		const openApiConfiguration = vi.fn()
		const view = openProviderPriority(openApiConfiguration)
		await act(async () => {})
		const [nvidia, gemini, cerebras, groq] = screen.getAllByRole("listitem")
		expect(within(nvidia).getByText("Current provider")).toBeInTheDocument()
		expect(within(cerebras).getByText("No credentials · skipped")).toBeInTheDocument()
		expect(within(groq).getByText("Next available fallback")).toBeInTheDocument()

		act(() => vi.advanceTimersByTime(1000))
		expect(within(gemini).getByText("Next available fallback")).toBeInTheDocument()

		setSavedOrder(order, retryTimes, { ...state, providerFailoverMode: "stop" })
		view.rerender(<ProviderPrioritySection onOpenApiConfiguration={openApiConfiguration} renderSectionHeader={() => null} />)
		expect(screen.queryByText("Next available fallback")).not.toBeInTheDocument()
	})

	it("marks the first eligible fallback to come off cooldown when all backups are waiting", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		const order: ApiProvider[] = ["nvidia", "gemini", "cerebras", "groq"]
		const now = Date.now()
		setSavedOrder(
			order,
			{ nvidia: now + 1000, gemini: now + 10_000, cerebras: now + 1000, groq: now + 3000 },
			{
				mode: "act",
				apiConfiguration: { actModeApiProvider: "nvidia" },
			},
		)
		getProviderFailoverStatus.mockResolvedValue({
			providers: order.map((providerId) => ({ providerId, hasCredentials: providerId !== "cerebras" })),
		})
		openProviderPriority()
		await act(async () => {})
		const groq = screen.getAllByRole("listitem")[3]
		expect(within(groq).getByText("Earliest fallback · cooldown ends in 3s")).toBeInTheDocument()
		expect(screen.queryByText("Next available fallback")).not.toBeInTheDocument()

		act(() => vi.advanceTimersByTime(3000))
		expect(within(groq).getByText("Next available fallback")).toBeInTheDocument()
		expect(screen.queryByText(/Earliest fallback/)).not.toBeInTheDocument()
	})

	it("restores the saved switching mode after an error and lets the user retry", async () => {
		const resolveSave = vi.fn<() => void>()
		updateSettings
			.mockRejectedValueOnce(new Error("Save failed"))
			.mockImplementationOnce(() => new Promise((resolve) => resolveSave.mockImplementation(() => resolve({}))))
		openProviderPriority()
		const automatic = screen.getByRole("radio", { name: "Switch automatically" })
		fireEvent.click(automatic)
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the switching mode")
		expect(screen.getByRole("radio", { name: "Ask first" })).toBeChecked()

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))
		expect(automatic).toBeDisabled()
		expect(automatic).toBeChecked()
		expect(updateSettings).toHaveBeenCalledTimes(2)
		expect(updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ providerFailoverMode: "auto" }))
		await act(async () => resolveSave())
		expect(screen.queryByRole("alert")).not.toBeInTheDocument()
	})

	it("shows a single fallback per provider and saves canonical IDs on the next edit", async () => {
		setSavedOrder(["openai-compatible", "groq", "openai"] as ApiProvider[])
		getProviderFailoverStatus.mockResolvedValue({
			providers: [{ providerId: "openai", hasCredentials: true }],
		})
		openProviderPriority()

		const [openai, groq] = screen.getAllByRole("listitem")
		expect(await within(openai).findByText("Credentials found")).toBeInTheDocument()
		expect(screen.getAllByRole("listitem")).toHaveLength(2)
		fireEvent.click(within(groq).getByRole("button", { name: "Move groq up" }))
		expect(updateSettings).toHaveBeenCalledWith(
			expect.objectContaining({ providerFailoverOrder: ["groq", "openai"], providerFailoverOrderSet: true }),
		)
		await waitFor(() => expect(within(groq).getByRole("button", { name: "Move groq up" })).toBeEnabled())
	})

	it("shows missing keys, opens API Configuration, and rechecks when reopened", async () => {
		setSavedOrder(["groq", "nvidia"])
		getProviderFailoverStatus.mockResolvedValue({
			providers: [
				{ providerId: "groq", hasCredentials: false },
				{ providerId: "nvidia", hasCredentials: true },
			],
		})
		const openApiConfiguration = vi.fn()
		const { unmount } = openProviderPriority(openApiConfiguration)

		const [groq, nvidia] = screen.getAllByRole("listitem")
		expect(await within(groq).findByText("No credentials · skipped")).toBeInTheDocument()
		expect(within(nvidia).getByText("Credentials found")).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Open API Configuration" }))
		expect(openApiConfiguration).toHaveBeenCalledOnce()

		unmount()
		getProviderFailoverStatus.mockResolvedValue({
			providers: [
				{ providerId: "groq", hasCredentials: true },
				{ providerId: "nvidia", hasCredentials: true },
			],
		})
		openProviderPriority(openApiConfiguration)
		expect(await screen.findAllByText("Credentials found")).toHaveLength(2)
		expect(screen.queryByRole("button", { name: "Open API Configuration" })).not.toBeInTheDocument()
	})

	it("keeps credential status unknown after a failed check and retries on request", async () => {
		setSavedOrder(["nvidia"])
		getProviderFailoverStatus.mockRejectedValueOnce(new Error("Check failed"))
		getProviderFailoverStatus.mockResolvedValue({ providers: [{ providerId: "nvidia", hasCredentials: true }] })
		openProviderPriority()

		expect(await screen.findByRole("status")).toHaveTextContent("Could not check saved credentials")
		expect(screen.queryByText("No credentials · skipped")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Check again" }))
		expect(await screen.findByText("Credentials found")).toBeInTheDocument()
	})

	it("counts down a rate limit received while settings are open", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		setSavedOrder(["nvidia"])
		const openApiConfiguration = vi.fn()
		const { rerender } = openProviderPriority(openApiConfiguration)

		const retryAt = Date.now() + 150_000
		setSavedOrder(["nvidia"], { nvidia: retryAt })
		await act(async () => {
			rerender(<ProviderPrioritySection onOpenApiConfiguration={openApiConfiguration} renderSectionHeader={() => null} />)
		})
		const countdown = screen.getByText("Rate limited · cooldown ends in 2m 30s")
		expect(countdown).toHaveAttribute("datetime", new Date(retryAt).toISOString())
		const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }).format(retryAt)
		expect(screen.getByText(`Retry after ${localTime}`)).toBeInTheDocument()
		act(() => vi.advanceTimersByTime(149_000))
		expect(screen.getByText("Rate limited · cooldown ends in 1s")).toBeInTheDocument()
		act(() => vi.advanceTimersByTime(1000))
		expect(screen.queryByText(/cooldown ends in/)).not.toBeInTheDocument()
	})

	it("shows a rate-limited provider even when the fallback list is empty", () => {
		setSavedOrder([], { nvidia: Date.now() + 300_000 })
		openProviderPriority()

		expect(screen.getByText("Recent rate limits outside the fallback list")).toBeInTheDocument()
		expect(screen.getByText("nvidia")).toBeInTheDocument()
		expect(screen.getByText(/cooldown ends in/)).toBeInTheDocument()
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
