import type { ClineMessage, ExtensionState, TurnState } from "@shared/ExtensionMessage"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import type { ChatState, MessageHandlers } from "../../types/chatTypes"
import { ActionButtons } from "./ActionButtons"

// Render VSCodeButton as a native button so `disabled` is observable in the DOM.
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeButton: ({ children, disabled, onClick }: { children?: ReactNode; disabled?: boolean; onClick?: () => void }) => (
		<button disabled={disabled} onClick={onClick} type="button">
			{children}
		</button>
	),
}))

const mockTurnState = vi.fn<() => TurnState | undefined>(() => undefined)
const mockCooldownState = vi.fn<() => Pick<ExtensionState, "providerRetryAt" | "providerRecovery" | "currentTaskItem">>(
	() => ({}),
)
const retryWithProvider = vi.hoisted(() => vi.fn())
vi.mock("@/services/grpc-client", () => ({ TaskServiceClient: { retryWithProvider } }))
vi.mock("../../../../../context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		turnState: mockTurnState(),
		apiConfiguration: { planModeApiProvider: "gemini", actModeApiProvider: "nvidia" },
		...mockCooldownState(),
	}),
}))

function fileApprovalAsk(ts: number, path: string): ClineMessage {
	return {
		ts,
		type: "ask",
		ask: "tool",
		text: JSON.stringify({ tool: "newFileCreated", path }),
		partial: false,
	}
}

function makeChatState(): ChatState {
	return {
		inputValue: "",
		selectedImages: [],
		selectedFiles: [],
		setInputValue: vi.fn(),
		setSelectedImages: vi.fn(),
		setSelectedFiles: vi.fn(),
		setSendingDisabled: vi.fn(),
	} as unknown as ChatState
}

describe("ActionButtons", () => {
	it("shows a live countdown beside Retry for the provider in the active mode", () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		try {
			mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 2 })
			mockCooldownState.mockReturnValue({
				providerRetryAt: { gemini: Date.now() + 90_000, nvidia: Date.now() + 2_000 },
			})
			const task: ClineMessage = { ts: 1, type: "say", say: "task" }
			const failed: ClineMessage = { ts: 2, type: "ask", ask: "api_req_failed" }
			const props = {
				chatState: makeChatState(),
				messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
				messages: [task, failed],
				task,
			}
			const { rerender } = render(<ActionButtons {...props} mode="act" />)
			expect(screen.getByText("nvidia is rate limited · cooldown ends in 2s")).toBeInTheDocument()
			expect(screen.getByText(/^Retry after /)).toBeVisible()
			expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled()

			act(() => vi.advanceTimersByTime(2000))
			expect(screen.queryByText(/cooldown ends in/)).not.toBeInTheDocument()

			rerender(<ActionButtons {...props} mode="plan" />)
			expect(screen.getByText("gemini is rate limited · cooldown ends in 1m 28s")).toBeInTheDocument()
		} finally {
			mockCooldownState.mockReset()
			mockTurnState.mockReset()
			vi.useRealTimers()
		}
	})

	it("updates the fallback forecast and retries the same failed turn once a backup is ready", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		try {
			mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 7 })
			const providerRecovery = { taskId: "task-1", turnSeq: 7, providers: ["gemini", "groq"] as const }
			const start = Date.now()
			mockCooldownState.mockReturnValue({
				providerRecovery: { ...providerRecovery, providers: [...providerRecovery.providers] },
				providerRetryAt: { gemini: start + 5000, groq: start + 2000 },
			})
			const task: ClineMessage = { ts: 1, type: "say", say: "task" }
			const failed: ClineMessage = { ts: 2, type: "ask", ask: "api_req_failed" }
			const props = {
				chatState: makeChatState(),
				messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
				messages: [task, failed],
				mode: "act" as const,
				task,
			}
			const { rerender } = render(<ActionButtons {...props} />)
			expect(screen.getByText("Earliest fallback · groq · cooldown ends in 2s")).toBeInTheDocument()
			expect(screen.queryByRole("button", { name: /Retry with/ })).not.toBeInTheDocument()

			mockCooldownState.mockReturnValue({
				providerRecovery: { ...providerRecovery, providers: [...providerRecovery.providers] },
				providerRetryAt: { gemini: start + 5000, groq: start + 7000 },
			})
			rerender(<ActionButtons {...props} />)
			expect(screen.getByText("Earliest fallback · gemini · cooldown ends in 5s")).toBeInTheDocument()

			mockCooldownState.mockReturnValue({
				providerRecovery: { ...providerRecovery, providers: [...providerRecovery.providers] },
				providerRetryAt: { gemini: start + 5000, groq: start + 3000 },
			})
			rerender(<ActionButtons {...props} />)
			act(() => vi.advanceTimersByTime(3000))
			retryWithProvider.mockRejectedValueOnce(new Error("groq became unavailable"))
			await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry with groq" })))
			expect(screen.getByRole("alert")).toHaveTextContent("Could not retry with groq")
			expect(retryWithProvider).toHaveBeenNthCalledWith(1, expect.objectContaining({ providerId: "groq" }))

			act(() => vi.advanceTimersByTime(2000))
			// Groq moved into the collapsed list, but the failure still belongs to this turn.
			expect(screen.getByRole("alert")).toHaveTextContent("Could not retry with groq")
			retryWithProvider.mockResolvedValue({})
			await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry with gemini" })))
			expect(retryWithProvider).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ taskId: "task-1", turnSeq: 7, providerId: "gemini" }),
			)
			expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()

			mockTurnState.mockReturnValue({ phase: "error", anchorTs: 3, seq: 8 })
			rerender(<ActionButtons {...props} />)
			expect(screen.queryByRole("button", { name: /Retry with/ })).not.toBeInTheDocument()
		} finally {
			retryWithProvider.mockReset()
			mockCooldownState.mockReset()
			mockTurnState.mockReset()
			vi.useRealTimers()
		}
	})

	it("shows all backup deadlines in local time and unlocks each provider at its exact deadline", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		try {
			const start = Date.now()
			const local = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" })
			mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 9 })
			mockCooldownState.mockReturnValue({
				providerRecovery: {
					taskId: "task-1",
					turnSeq: 9,
					providers: ["gemini", "cerebras", "groq"],
					modelIds: { groq: "groq-model", gemini: "gemini-model" },
				},
				providerRetryAt: { gemini: start + 5000, cerebras: start + 1750, groq: start + 250 },
			})
			const task: ClineMessage = { ts: 1, type: "say", say: "task" }
			const props = {
				chatState: makeChatState(),
				messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
				messages: [task],
				mode: "act" as const,
				task,
			}
			const { rerender } = render(<ActionButtons {...props} />)
			const toggle = screen.getByRole("button", { name: "Other backups (2)" })
			expect(toggle).toHaveAttribute("aria-expanded", "false")
			expect(screen.getByText("groq-model")).toBeVisible()
			expect(screen.getByText(`Retry after ${local.format(start + 250)}`)).toBeVisible()
			fireEvent.click(toggle)
			expect(toggle).toHaveAttribute("aria-expanded", "true")
			const list = within(screen.getByRole("list", { name: "Other backups" }))
			const rows = list.getAllByRole("listitem")
			expect(rows[0]).toHaveTextContent("cerebras")
			expect(rows[0]).toHaveTextContent("Model unknown")
			expect(rows[1]).toHaveTextContent("gemini")
			expect(rows[1]).toHaveTextContent("gemini-model")
			expect(list.getByText(`Retry after ${local.format(start + 1750)}`)).toBeVisible()
			expect(list.getByText(`Retry after ${local.format(start + 5000)}`)).toBeVisible()
			act(() => vi.advanceTimersByTime(249))
			expect(screen.queryByRole("button", { name: /Retry with/ })).not.toBeInTheDocument()
			act(() => vi.advanceTimersByTime(1))
			expect(screen.getByRole("button", { name: "Retry with groq" })).toBeEnabled()
			act(() => vi.advanceTimersByTime(1500))
			expect(screen.getByRole("button", { name: "Retry with cerebras" })).toBeEnabled()
			expect(screen.queryByRole("button", { name: "Retry with gemini" })).not.toBeInTheDocument()
			expect(retryWithProvider).not.toHaveBeenCalled()
			retryWithProvider.mockResolvedValueOnce({})
			await act(async () => fireEvent.click(list.getByRole("button", { name: "Retry with groq" })))
			expect(retryWithProvider).toHaveBeenCalledOnce()
			expect(retryWithProvider).toHaveBeenCalledWith(
				expect.objectContaining({ taskId: "task-1", turnSeq: 9, providerId: "groq", expectedModelId: "groq-model" }),
			)
			expect(screen.getByRole("button", { name: "Retry with cerebras" })).toBeDisabled()
			expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()

			// The backend may reuse the same anchor for a different failed turn.
			mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 10 })
			mockCooldownState.mockReturnValue({
				providerRecovery: { taskId: "task-1", turnSeq: 10, providers: ["gemini", "groq"] },
			})
			rerender(<ActionButtons {...props} />)
			expect(screen.getByRole("button", { name: "Retry with gemini" })).toBeEnabled()
			expect(screen.getByRole("button", { name: "Other backups (1)" })).toHaveAttribute("aria-expanded", "false")
		} finally {
			retryWithProvider.mockReset()
			mockCooldownState.mockReset()
			mockTurnState.mockReset()
			vi.useRealTimers()
		}
	})

	it("asks for a fresh retry if the model changed after the button was rendered", async () => {
		try {
			mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 12 })
			const selectModel = (model: string) =>
				mockCooldownState.mockReturnValue({
					providerRecovery: { taskId: "task-1", turnSeq: 12, providers: ["groq"], modelIds: { groq: model } },
				})
			selectModel("old-model")
			const task: ClineMessage = { ts: 1, type: "say", say: "task" }
			const props = {
				chatState: makeChatState(),
				messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
				messages: [task],
				mode: "act" as const,
				task,
			}
			const { rerender } = render(<ActionButtons {...props} />)
			retryWithProvider.mockRejectedValueOnce(new Error("model changed"))
			await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry with groq" })))
			selectModel("new-model")
			rerender(<ActionButtons {...props} />)
			expect(screen.getByRole("alert")).toHaveTextContent("The model changed for groq from old-model to new-model")
			expect(screen.getByText("new-model")).toBeVisible()
			expect(retryWithProvider).toHaveBeenCalledOnce()
			expect(retryWithProvider).toHaveBeenCalledWith(expect.objectContaining({ expectedModelId: "old-model" }))
			retryWithProvider.mockResolvedValueOnce({})
			await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry with groq" })))
			expect(retryWithProvider).toHaveBeenLastCalledWith(expect.objectContaining({ expectedModelId: "new-model" }))
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
		} finally {
			retryWithProvider.mockReset()
			mockCooldownState.mockReset()
			mockTurnState.mockReset()
		}
	})

	it("keeps an unanchored retry locked and shows the clicked model while the session restarts", async () => {
		try {
			const task: ClineMessage = { ts: 1, type: "say", say: "task" }
			const executeButtonAction = vi.fn()
			const props = {
				task,
				messages: [task],
				mode: "act" as const,
				chatState: makeChatState(),
				messageHandlers: { executeButtonAction } as unknown as MessageHandlers,
			}
			mockTurnState.mockReturnValue({ phase: "error", seq: 15 })
			mockCooldownState.mockReturnValue({
				providerRecovery: {
					taskId: "task-1",
					turnSeq: 15,
					providers: ["groq", "gemini"],
					modelIds: { groq: "selected-model" },
				},
			})
			let fail!: () => void
			retryWithProvider.mockImplementationOnce(
				() =>
					new Promise<void>((_, reject) => {
						fail = () => reject(new Error("private provider data"))
					}),
			)
			const { rerender } = render(<ActionButtons {...props} />)
			fireEvent.click(screen.getByRole("button", { name: "Retry with groq" }))
			expect(screen.getByRole("status")).toHaveTextContent("Switching to groq · selected-model")
			const status: ClineMessage = { ts: 3, type: "say", say: "provider_failover" }
			rerender(<ActionButtons {...props} messages={[task, status]} />)
			fireEvent.click(screen.getByRole("button", { name: "Other backups (1)" }))
			fireEvent.click(screen.getByRole("button", { name: "Retry with gemini" }))
			fireEvent.click(screen.getByRole("button", { name: "Retry" }))
			expect(screen.getByRole("button", { name: "Start New Task" })).toBeDisabled()
			expect(retryWithProvider).toHaveBeenCalledOnce()
			expect(executeButtonAction).not.toHaveBeenCalled()
			mockCooldownState.mockReturnValue({ providerRecovery: null })
			rerender(<ActionButtons {...props} messages={[task, status]} />)
			expect(screen.getByRole("status")).toHaveTextContent("Switching to groq · selected-model")
			expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()
			await act(async () => fail())
			expect(screen.getByRole("alert")).toHaveTextContent("Could not resume with groq")
			expect(screen.queryByText(/private provider data/)).not.toBeInTheDocument()
			expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled()
			expect(screen.queryByRole("status")).not.toBeInTheDocument()
		} finally {
			retryWithProvider.mockReset()
			mockCooldownState.mockReset()
			mockTurnState.mockReset()
		}
	})

	it("ignores a late rejection from another task with the same turn number", async () => {
		try {
			const task: ClineMessage = { ts: 1, type: "say", say: "task" }
			const props = {
				task,
				messages: [task],
				mode: "act" as const,
				chatState: makeChatState(),
				messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
			}
			mockTurnState.mockReturnValue({ phase: "error", seq: 42 })
			mockCooldownState.mockReturnValue({ providerRecovery: { taskId: "first", turnSeq: 42, providers: ["groq"] } })
			let fail!: () => void
			retryWithProvider.mockImplementationOnce(
				() =>
					new Promise<void>((_, reject) => {
						fail = () => reject(new Error("old task"))
					}),
			)
			const { rerender } = render(<ActionButtons {...props} />)
			fireEvent.click(screen.getByRole("button", { name: "Retry with groq" }))
			mockCooldownState.mockReturnValue({ providerRecovery: { taskId: "second", turnSeq: 42, providers: ["gemini"] } })
			rerender(<ActionButtons {...props} />)
			expect(screen.queryByRole("status")).not.toBeInTheDocument()
			retryWithProvider.mockResolvedValueOnce({})
			await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry with gemini" })))
			await act(async () => fail())
			expect(screen.getByRole("status")).toHaveTextContent("Switching to gemini · Model unknown")
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
			expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()
			expect(retryWithProvider).toHaveBeenCalledTimes(2)
			mockTurnState.mockReturnValue({ phase: "streaming", seq: 43 })
			rerender(<ActionButtons {...props} />)
			expect(screen.queryByRole("status")).not.toBeInTheDocument()
		} finally {
			retryWithProvider.mockReset()
			mockCooldownState.mockReset()
			mockTurnState.mockReset()
		}
	})

	it("hides another task's backups and reports a cooldown that starts during a retry", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		try {
			const task: ClineMessage = { ts: 1, type: "say", say: "task" }
			const props = {
				task,
				messages: [task],
				mode: "act" as const,
				chatState: makeChatState(),
				messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
			}
			const currentTaskItem = { id: "current", ts: 1, task: "Test", tokensIn: 0, tokensOut: 0, totalCost: 0 }
			const providerRecovery: NonNullable<ExtensionState["providerRecovery"]> = {
				taskId: "current",
				turnSeq: 22,
				providers: ["groq", "gemini"],
			}
			mockTurnState.mockReturnValue({ phase: "error", seq: 22 })
			mockCooldownState.mockReturnValue({ currentTaskItem, providerRecovery: { ...providerRecovery, taskId: "other" } })
			const { rerender } = render(<ActionButtons {...props} />)
			expect(screen.queryByRole("button", { name: /Retry with/ })).not.toBeInTheDocument()
			mockCooldownState.mockReturnValue({ currentTaskItem, providerRecovery })
			rerender(<ActionButtons {...props} />)
			retryWithProvider.mockRejectedValueOnce(new Error("unavailable"))
			await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry with groq" })))
			mockCooldownState.mockReturnValue({ currentTaskItem, providerRecovery, providerRetryAt: { groq: Date.now() + 1750 } })
			rerender(<ActionButtons {...props} />)
			expect(screen.getByRole("alert")).toHaveTextContent("groq went on cooldown")
			expect(screen.getByRole("button", { name: "Retry with gemini" })).toBeEnabled()
			act(() => vi.advanceTimersByTime(1750))
			expect(screen.getByRole("alert")).not.toHaveTextContent("cooldown")
			expect(screen.getByRole("button", { name: "Retry with groq" })).toBeEnabled()
			expect(retryWithProvider).toHaveBeenCalledOnce()
		} finally {
			retryWithProvider.mockReset()
			mockCooldownState.mockReset()
			mockTurnState.mockReset()
			vi.useRealTimers()
		}
	})

	it("does not render a scroll button when there are no action buttons", () => {
		mockTurnState.mockReturnValue(undefined)
		const task: ClineMessage = {
			ts: 1,
			type: "ask",
			ask: "followup",
			text: "Anything else?",
			partial: false,
		}

		render(
			<ActionButtons
				chatState={makeChatState()}
				messageHandlers={{ executeButtonAction: vi.fn() } as unknown as MessageHandlers}
				messages={[task]}
				mode="act"
				task={task}
			/>,
		)

		expect(screen.queryByRole("button")).not.toBeInTheDocument()
		expect(screen.queryByLabelText("Scroll to bottom")).not.toBeInTheDocument()
		expect(screen.queryByLabelText("Scroll to top")).not.toBeInTheDocument()
	})

	it("re-enables the buttons when a second identical approval ask arrives", async () => {
		// Regression: the button configs are shared singletons, so two consecutive
		// "create file" asks return the same object. Clicking the first latches a
		// local processing flag; the latch must clear when the next ask arrives so
		// the user can act on it.
		mockTurnState.mockReturnValue({ phase: "awaiting_approval", anchorTs: 1, seq: 1 })
		const executeButtonAction = vi.fn().mockResolvedValue(undefined)
		const messageHandlers = {
			executeButtonAction,
		} as unknown as MessageHandlers

		const task = fileApprovalAsk(1, "/notes.txt")
		const props = {
			task,
			chatState: makeChatState(),
			messageHandlers,
			mode: "act" as const,
		}

		const { rerender } = render(<ActionButtons {...props} messages={[task]} />)

		const save = screen.getByRole("button", { name: "Save" })
		expect(save).not.toBeDisabled()

		// Approving latches the processing flag, disabling the buttons.
		fireEvent.click(save)
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

		// A second create-file ask arrives. Its config is the same object as the
		// first, but the anchored timestamp changes — buttons must re-enable.
		const secondAsk = fileApprovalAsk(2, "/notes2.txt")
		mockTurnState.mockReturnValue({ phase: "awaiting_approval", anchorTs: 2, seq: 2 })
		rerender(<ActionButtons {...props} messages={[task, secondAsk]} />)

		expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled()
		expect(screen.getByRole("button", { name: "Reject" })).not.toBeDisabled()
	})
})
