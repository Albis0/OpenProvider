import { Empty } from "@shared/proto/cline/common"
import type { RetryWithProviderRequest } from "@shared/proto/cline/task"
import type { Controller } from ".."

export async function retryWithProvider(controller: Controller, request: RetryWithProviderRequest): Promise<Empty> {
	await controller.retryWithProvider(request.taskId, request.turnSeq, request.providerId, request.expectedModelId)
	return Empty.create()
}
