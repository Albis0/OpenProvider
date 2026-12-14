import type { ClineMessage, ExtensionState, TurnState } from "@shared/ExtensionMessage"
import { act, fireEvent, render, screen } from "@testing-library/react"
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
const mockCooldownState = vi.fn<() => Pick<ExtensionState, "providerRetryAt" | "providerRecovery">>(() => ({}))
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
			expect(screen.getByRole("alert")).toHaveTextContent("Could not retry with this provider")
			expect(retryWithProvider).toHaveBeenNthCalledWith(1, expect.objectContaining({ providerId: "groq" }))

			act(() => vi.advanceTimersByTime(2000))
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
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
