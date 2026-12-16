import { StringRequest } from "@shared/proto/cline/common"
import { TaskResponse } from "@shared/proto/cline/task"
import { HostProvider } from "@/hosts/host-provider"
import { ShowMessageType } from "@/shared/proto/host/window"
import { Logger } from "@/shared/services/Logger"
import type { Controller } from ".."
import { sendChatButtonClickedEvent } from "../ui/subscribeToChatButtonClicked"

/**
 * Shows a task with the specified ID by loading its messages from disk.
 * Task lookup/loading is delegated to the SDK-backed controller.
 */
export async function showTaskWithId(controller: Controller, request: StringRequest): Promise<TaskResponse> {
	const response = await controller.showTaskWithId(request.value).catch((error) => {
		Logger.error("Error in showTaskWithId:", error)
		void HostProvider.window
			.showMessage({
				type: ShowMessageType.ERROR,
				message: "Could not open this conversation. Try reopening it from History.",
			})
			.catch((err) => Logger.error("Failed to show history error:", err))
		throw error
	})
	if (!response) {
		// A newer selection or a task reset has already superseded this request.
		return TaskResponse.create()
	}
	await sendChatButtonClickedEvent()
	return response
}
