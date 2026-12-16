import type { ApiProvider } from "@shared/api"
import { DEFAULT_FAILOVER_ORDER } from "@shared/provider-failover"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { ModelsServiceClient, StateServiceClient } from "@/services/grpc-client"
import ProviderPrioritySection from "./ProviderPrioritySection"

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: vi.fn() }))
const providerListings = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/useProviderListings", () => ({ useProviderListings: providerListings }))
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
		providerListings.mockReturnValue({ providers: [] })
		updateSettings.mockResolvedValue({})
		getProviderFailoverStatus.mockResolvedValue({ providers: [] })
		setSavedOrder()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("suggests only ready backups and appends the selected provider without changing the active one", async () => {
		const ids = ["groq", "openai-compatible", "openai", "cerebras", "gemini", "nvidia"]
		providerListings.mockReturnValue({ providers: ids.map((id) => ({ id, name: id })) })
		setSavedOrder(
			["groq"],
			{ gemini: Date.now() + 90_000 },
			{ mode: "act", apiConfiguration: { actModeApiProvider: "nvidia" } },
		)
		getProviderFailoverStatus.mockResolvedValue({
			providers: ids.map((providerId) => ({
				providerId,
				hasCredentials: providerId !== "cerebras",
				modelId: providerId + "-model",
			})),
		})
		openProviderPriority()
		const group = within(await screen.findByRole("group", { name: "Ready to add" }))
		expect(getProviderFailoverStatus).toHaveBeenCalledWith(expect.objectContaining({ includeCatalog: true }))
		expect(group.getAllByRole("button")).toHaveLength(1)
		expect(group.getByText("openai-model")).toBeVisible()
		expect(screen.getByText("Backups in Act").parentElement).toHaveTextContent("1 ready")
		expect(updateSettings).not.toHaveBeenCalled()
		await act(async () => fireEvent.click(group.getByRole("button", { name: /Add openai/ })))
		expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({ providerFailoverOrder: ["groq", "openai"] }))
		expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument()
	})

	it("replaces a provider in a full list in one save and can undo the entire swap", async () => {
		const order: ApiProvider[] = ["nvidia", "groq", "gemini", "openrouter", "cerebras"]
		const apiConfiguration = { actModeApiProvider: "nvidia" } as const
		const state = { mode: "act", apiConfiguration } as const
		setSavedOrder(order, undefined, state)
		providerListings.mockReturnValue({
			providers: [
				{ id: "openai-compatible", name: "OpenAI" },
				{ id: "groq", name: "Groq" },
			],
		})
		getProviderFailoverStatus.mockResolvedValue({
			providers: [...order, "openai"].map((providerId) => ({
				providerId,
				hasCredentials: true,
				modelId: providerId + "-model",
			})),
		})
		const view = openProviderPriority()
		fireEvent.click(screen.getByRole("button", { name: "Replace groq" }))
		const select = screen.getByRole("combobox", { name: "Replace Groq at position 2" })
		expect(screen.getByRole("button", { name: "Save replacement" })).toBeDisabled()
		expect(within(select).queryByRole("option", { name: /Groq/ })).not.toBeInTheDocument()
		fireEvent.change(select, { target: { value: "openai" } })
		expect(await screen.findByText("openai-model")).toBeVisible()
		expect(screen.getByText("Next after replacement · OpenAI")).toBeVisible()
		expect(getProviderFailoverStatus).toHaveBeenLastCalledWith(expect.objectContaining({ includeCatalog: true }))
		expect(updateSettings).not.toHaveBeenCalled()
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save replacement" })))
		const next: ApiProvider[] = ["nvidia", "openai", "gemini", "openrouter", "cerebras"]
		expect(updateSettings).toHaveBeenCalledOnce()
		expect(updateSettings).toHaveBeenCalledWith(
			expect.objectContaining({ providerFailoverOrder: next, providerFailoverOrderSet: true }),
		)
		setSavedOrder(next, undefined, state)
		view.rerender(<ProviderPrioritySection onOpenApiConfiguration={vi.fn()} renderSectionHeader={() => null} />)
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Undo" })))
		expect(updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ providerFailoverOrder: order }))
	})

	it("forecasts missing credentials and cooldowns without saving the draft", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		setSavedOrder(
			["groq", "gemini"],
			{ cerebras: Date.now() + 1250 },
			{ mode: "plan", apiConfiguration: { planModeApiProvider: "nvidia" } },
		)
		providerListings.mockReturnValue({
			providers: [
				{ id: "openai", name: "OpenAI" },
				{ id: "cerebras", name: "Cerebras" },
			],
		})
		getProviderFailoverStatus.mockResolvedValue({
			providers: ["openai", "groq", "gemini", "cerebras"].map((providerId) => ({
				providerId,
				hasCredentials: providerId !== "openai",
				modelId: providerId + "-model",
			})),
		})
		openProviderPriority()
		await act(async () => {})
		fireEvent.click(screen.getByRole("button", { name: "Replace groq" }))
		const select = screen.getByLabelText("Replace groq at position 1")
		fireEvent.change(select, { target: { value: "openai" } })
		expect(screen.getByText(/Missing credentials. This backup/)).toBeVisible()
		expect(screen.getByText("Next after replacement · gemini")).toBeVisible()
		fireEvent.change(select, { target: { value: "cerebras" } })
		expect(screen.getByText("cerebras-model")).toBeVisible()
		expect(screen.getByText("Next after replacement · gemini")).toBeVisible()
		act(() => vi.advanceTimersByTime(1250))
		expect(screen.getByText("Next after replacement · Cerebras")).toBeVisible()
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(screen.queryByRole("button", { name: "Save replacement" })).not.toBeInTheDocument()
		expect(updateSettings).not.toHaveBeenCalled()
	})

	it("drops a replacement when a new saved order arrives", async () => {
		providerListings.mockReturnValue({ providers: [{ id: "openai", name: "OpenAI" }] })
		setSavedOrder(["groq", "gemini"])
		const view = openProviderPriority()
		fireEvent.click(screen.getByRole("button", { name: "Replace groq" }))
		fireEvent.change(screen.getByLabelText("Replace groq at position 1"), { target: { value: "openai" } })
		setSavedOrder(["gemini", "groq"])
		await act(async () =>
			view.rerender(<ProviderPrioritySection onOpenApiConfiguration={vi.fn()} renderSectionHeader={() => null} />),
		)
		expect(screen.queryByRole("button", { name: "Save replacement" })).not.toBeInTheDocument()
		expect(updateSettings).not.toHaveBeenCalled()
	})

	it("checks no additional providers when the list is full", async () => {
		providerListings.mockReturnValue({ providers: [{ id: "openai", name: "OpenAI" }] })
		openProviderPriority()
		await waitFor(() =>
			expect(getProviderFailoverStatus).toHaveBeenCalledWith(expect.objectContaining({ includeCatalog: false })),
		)
		expect(screen.getByRole("combobox", { name: "Add a provider" })).toBeDisabled()
		expect(screen.queryByRole("group", { name: "Ready to add" })).not.toBeInTheDocument()
	})

	it("can reload a failed catalog without changing a saved order", async () => {
		const refresh = vi.fn()
		providerListings.mockReturnValue({ providers: [], error: new Error("unavailable"), refresh })
		setSavedOrder(["groq"])
		getProviderFailoverStatus.mockResolvedValue({ providers: [{ providerId: "groq", hasCredentials: true }] })
		openProviderPriority()
		expect(await screen.findByText("Credentials found")).toBeVisible()
		fireEvent.click(screen.getByRole("button", { name: "Reload providers" }))
		expect(refresh).toHaveBeenCalledOnce()
		expect(updateSettings).not.toHaveBeenCalled()
	})

	it("offers undo only after the change is saved and restores the previous order", async () => {
		setSavedOrder(["groq", "gemini"])
		const view = openProviderPriority()
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove groq" })))
		expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument()
		setSavedOrder(["gemini"])
		view.rerender(<ProviderPrioritySection onOpenApiConfiguration={vi.fn()} renderSectionHeader={() => null} />)
		updateSettings.mockRejectedValueOnce(new Error("Save failed"))
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Undo" })))
		expect(screen.getByRole("alert")).toHaveTextContent("Could not save")
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })))
		expect(updateSettings).toHaveBeenCalledTimes(3)
		expect(updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ providerFailoverOrder: ["groq", "gemini"] }))
		expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument()
	})

	it("discards undo on an external change even if the old order returns", async () => {
		setSavedOrder(["groq", "gemini"])
		const view = openProviderPriority()
		const change = async (order: ApiProvider[]) => {
			setSavedOrder(order)
			await act(async () =>
				view.rerender(<ProviderPrioritySection onOpenApiConfiguration={vi.fn()} renderSectionHeader={() => null} />),
			)
		}
		let finish!: () => void
		updateSettings.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = () => resolve({})
				}),
		)
		fireEvent.click(screen.getByRole("button", { name: "Move groq down" }))
		await change(["gemini", "groq"])
		expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument()
		await act(async () => finish())
		expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled()
		await change(["groq", "gemini"])
		await change(["gemini", "groq"])
		expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument()
		expect(updateSettings).toHaveBeenCalledOnce()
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
		expect(screen.getByText("Backups in Plan").parentElement).toHaveTextContent(
			"1 ready · 1 on cooldown · 1 missing credentials",
		)

		act(() => vi.advanceTimersByTime(1000))
		expect(within(gemini).getByText("Next available fallback")).toBeInTheDocument()
		expect(screen.getByText("Backups in Plan").parentElement).toHaveTextContent("2 ready · 1 missing credentials")
		expect(getProviderFailoverStatus).toHaveBeenCalledOnce()

		setSavedOrder(order, retryTimes, { ...state, providerFailoverMode: "stop" })
		view.rerender(<ProviderPrioritySection onOpenApiConfiguration={openApiConfiguration} renderSectionHeader={() => null} />)
		expect(screen.queryByText("Next available fallback")).not.toBeInTheDocument()
		expect(screen.queryByText("Backups in Plan")).not.toBeInTheDocument()
		expect(screen.getByText("Automatic and prompted switching are off.")).toBeVisible()
	})

	it("refreshes model previews across modes even when the active provider stays the same", async () => {
		const apiConfiguration = { planModeApiProvider: "nvidia", actModeApiProvider: "nvidia" } as const
		const order: ApiProvider[] = ["nvidia", "groq", "gemini", "cerebras"]
		const response = (modelId: string) => ({
			providers: [
				{ providerId: "nvidia", hasCredentials: true, modelId: "active-model" },
				{ providerId: "groq", hasCredentials: true, modelId },
				{ providerId: "gemini", hasCredentials: true },
				{ providerId: "cerebras", hasCredentials: false, modelId: "missing-key-model" },
			],
		})
		getProviderFailoverStatus.mockResolvedValueOnce(response("planner")).mockResolvedValueOnce(response("coder"))
		setSavedOrder(order, undefined, { mode: "plan", apiConfiguration })
		const view = openProviderPriority()
		expect(await screen.findByText("planner")).toBeVisible()
		expect(screen.getByText("Model unknown")).toBeVisible()
		expect(screen.queryByText("active-model")).not.toBeInTheDocument()
		expect(screen.queryByText("missing-key-model")).not.toBeInTheDocument()
		setSavedOrder(order, undefined, { mode: "act", apiConfiguration })
		view.rerender(<ProviderPrioritySection onOpenApiConfiguration={vi.fn()} renderSectionHeader={() => null} />)
		expect(screen.queryByText("planner")).not.toBeInTheDocument()
		expect(await screen.findByText("coder")).toBeVisible()
		expect(screen.getByText("Backups in Act")).toBeVisible()
		expect(updateSettings).not.toHaveBeenCalled()
	})

	it("does not promise a next provider until the check covers the whole order", async () => {
		setSavedOrder(["groq", "gemini"], undefined, { mode: "act", apiConfiguration: { actModeApiProvider: "nvidia" } })
		getProviderFailoverStatus
			.mockResolvedValueOnce({ providers: [{ providerId: "gemini", hasCredentials: true }] })
			.mockResolvedValueOnce({
				providers: [
					{ providerId: "groq", hasCredentials: true, modelId: "selected" },
					{ providerId: "gemini", hasCredentials: true },
				],
			})
		openProviderPriority()
		expect(await screen.findByText("Some providers could not be checked.")).toBeVisible()
		expect(screen.queryByText("Backups in Act")).not.toBeInTheDocument()
		expect(screen.queryByText("Next available fallback")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Check again" }))
		expect(await screen.findByText("selected")).toBeVisible()
		expect(screen.getByText("Backups in Act").parentElement).toHaveTextContent("2 ready")
		expect(within(screen.getAllByRole("listitem")[0]).getByText("Next available fallback")).toBeVisible()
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

		expect(await screen.findByText("Could not check saved credentials.")).toBeInTheDocument()
		expect(screen.queryByText("No credentials · skipped")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Check again" }))
		expect(await screen.findByText("Credentials found")).toBeInTheDocument()
	})

	it("refreshes credential availability on a config change and ignores stale results", async () => {
		const order: ApiProvider[] = ["groq", "gemini"]
		const apiConfiguration = { actModeApiProvider: "nvidia" } as const
		const settings = { mode: "act", apiConfiguration } as const
		const before = {
			providers: [
				{ providerId: "groq", hasCredentials: false },
				{ providerId: "gemini", hasCredentials: true },
			],
		}
		const after = {
			providers: [
				{ providerId: "groq", hasCredentials: true },
				{ providerId: "gemini", hasCredentials: true },
			],
		}
		setSavedOrder(order, undefined, { ...settings, providerCredentialRevision: 0 })
		getProviderFailoverStatus.mockResolvedValueOnce(before)
		const openApiConfiguration = vi.fn()
		const view = openProviderPriority(openApiConfiguration)
		const [groq, gemini] = screen.getAllByRole("listitem")
		expect(await within(gemini).findByText("Next available fallback")).toBeInTheDocument()

		const rerender = (revision: number) => {
			setSavedOrder([...order], undefined, { ...settings, providerCredentialRevision: revision })
			view.rerender(
				<ProviderPrioritySection onOpenApiConfiguration={openApiConfiguration} renderSectionHeader={() => null} />,
			)
		}
		rerender(0)
		expect(getProviderFailoverStatus).toHaveBeenCalledOnce()

		const finishOlderCheck = vi.fn<() => void>()
		getProviderFailoverStatus
			.mockImplementationOnce(() => new Promise((resolve) => finishOlderCheck.mockImplementation(() => resolve(before))))
			.mockResolvedValueOnce(after)
		rerender(1)
		expect(screen.getByRole("status")).toHaveTextContent("Checking credentials")
		expect(screen.queryByText("Next available fallback")).not.toBeInTheDocument()

		rerender(2)
		expect(await within(groq).findByText("Next available fallback")).toBeInTheDocument()
		await act(async () => finishOlderCheck())
		expect(within(groq).getByText("Next available fallback")).toBeInTheDocument()
		expect(getProviderFailoverStatus).toHaveBeenCalledTimes(3)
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

	it("shows the current provider outside the order for the selected mode and its cooldown only once", async () => {
		const order: ApiProvider[] = ["groq"]
		const apiConfiguration = { planModeApiProvider: "gemini", actModeApiProvider: "nvidia" } as const
		const retryTimes = { gemini: Date.now() + 300_000 }
		setSavedOrder(order, retryTimes, { mode: "plan", apiConfiguration })
		const openApiConfiguration = vi.fn()
		const view = openProviderPriority(openApiConfiguration)
		expect(screen.getByText("Current provider in Plan")).toBeInTheDocument()
		expect(screen.getByText("gemini")).toBeInTheDocument()
		expect(screen.getAllByText(/cooldown ends in/)).toHaveLength(1)
		expect(screen.queryByText("Recent rate limits outside the fallback list")).not.toBeInTheDocument()

		setSavedOrder(order, retryTimes, { mode: "act", apiConfiguration })
		await act(async () =>
			view.rerender(
				<ProviderPrioritySection onOpenApiConfiguration={openApiConfiguration} renderSectionHeader={() => null} />,
			),
		)
		expect(screen.getByText("Current provider in Act")).toBeInTheDocument()
		expect(screen.getByText("nvidia")).toBeInTheDocument()
		expect(screen.getByText("Recent rate limits outside the fallback list")).toBeInTheDocument()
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

	it("can retry the same order change after a save failure", async () => {
		setSavedOrder(["nvidia", "groq"])
		updateSettings.mockRejectedValueOnce(new Error("Save failed"))
		openProviderPriority()
		const move = screen.getByRole("button", { name: "Move groq up" })
		fireEvent.click(move)
		expect(move).toBeDisabled()
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the fallback order")

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))
		await waitFor(() => expect(move).toBeEnabled())
		expect(updateSettings).toHaveBeenLastCalledWith(
			expect.objectContaining({ providerFailoverOrder: ["groq", "nvidia"], providerFailoverOrderSet: true }),
		)
		expect(screen.queryByRole("alert")).not.toBeInTheDocument()
	})

	it("dismisses a failed edit when a new saved order arrives", async () => {
		setSavedOrder(["nvidia", "groq"])
		updateSettings.mockRejectedValueOnce(new Error("Save failed"))
		const openApiConfiguration = vi.fn()
		const view = openProviderPriority(openApiConfiguration)
		fireEvent.click(screen.getByRole("button", { name: "Remove nvidia" }))
		expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument()

		setSavedOrder(["nvidia", "gemini", "groq"])
		await act(async () =>
			view.rerender(
				<ProviderPrioritySection onOpenApiConfiguration={openApiConfiguration} renderSectionHeader={() => null} />,
			),
		)
		expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
		expect(updateSettings).toHaveBeenCalledOnce()
	})
})
