import { StringRequest } from "@shared/proto/cline/common"
import { TaskResponse } from "@shared/proto/cline/task"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { showTaskWithId } from "@/core/controller/task/showTaskWithId"
import { sendChatButtonClickedEvent } from "@/core/controller/ui/subscribeToChatButtonClicked"
import { HostProvider } from "@/hosts/host-provider"
import { ShowMessageType } from "@/shared/proto/host/window"
import type { Controller } from "./SdkController"

vi.mock("@/core/controller/ui/subscribeToChatButtonClicked", () => ({ sendChatButtonClickedEvent: vi.fn() }))
vi.mock("@/hosts/host-provider", () => ({ HostProvider: { window: { showMessage: vi.fn().mockResolvedValue({}) } } }))
vi.mock("@/shared/services/Logger", () => ({ Logger: { error: vi.fn() } }))

describe("history navigation", () => {
	const request = StringRequest.create({ value: "task" })
	const open = vi.fn()
	const controller = { showTaskWithId: open } as unknown as Controller

	beforeEach(() => vi.clearAllMocks())

	it("navigates after a successful open", async () => {
		const response = TaskResponse.create({ id: "task" })
		open.mockResolvedValueOnce(response)
		await expect(showTaskWithId(controller, request)).resolves.toBe(response)
		expect(open).toHaveBeenCalledWith("task")
		expect(sendChatButtonClickedEvent).toHaveBeenCalledOnce()
		expect(HostProvider.window.showMessage).not.toHaveBeenCalled()
	})

	it("does not reopen the chat panel for a superseded selection", async () => {
		open.mockResolvedValueOnce(undefined)
		await expect(showTaskWithId(controller, request)).resolves.toEqual(TaskResponse.create())
		expect(sendChatButtonClickedEvent).not.toHaveBeenCalled()
		expect(HostProvider.window.showMessage).not.toHaveBeenCalled()
	})

	it("shows an error and stays in history when the conversation cannot be loaded", async () => {
		const error = new Error("unreadable file")
		open.mockRejectedValueOnce(error)
		await expect(showTaskWithId(controller, request)).rejects.toBe(error)
		expect(HostProvider.window.showMessage).toHaveBeenCalledWith({
			type: ShowMessageType.ERROR,
			message: expect.stringContaining("Could not open this conversation"),
		})
		expect(sendChatButtonClickedEvent).not.toHaveBeenCalled()
	})
})
