import type { ApiConfiguration, ApiProvider } from "@shared/api"
import { hasProviderFailoverCredentials } from "@/sdk/cline-session-factory"
import type { Empty } from "@/shared/proto/cline/common"
import { ProviderFailoverStatusResponse } from "@/shared/proto/cline/models"
import { DEFAULT_FAILOVER_ORDER, normalizeFailoverOrder } from "@/shared/provider-failover"

export async function getProviderFailoverStatus(
	controller: {
		previewFailoverModel?(provider: ApiProvider, config: ApiConfiguration): string | undefined
		stateManager: {
			getApiConfiguration(): ApiConfiguration
			getGlobalSettingsKey(key: "providerFailoverOrder"): readonly string[] | undefined
		}
	},
	_request: Empty,
): Promise<ProviderFailoverStatusResponse> {
	const { stateManager } = controller
	const order = normalizeFailoverOrder(stateManager.getGlobalSettingsKey("providerFailoverOrder") ?? DEFAULT_FAILOVER_ORDER)
	const config = stateManager.getApiConfiguration()
	return ProviderFailoverStatusResponse.create({
		providers: order.map((providerId) => {
			const hasCredentials = hasProviderFailoverCredentials(providerId, config)
			const modelId = hasCredentials ? controller.previewFailoverModel?.(providerId, config) : undefined
			return { providerId, hasCredentials, modelId }
		}),
	})
}
