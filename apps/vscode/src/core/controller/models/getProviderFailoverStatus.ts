import type { ApiConfiguration } from "@shared/api"
import { resolveApiKey } from "@/sdk/cline-session-factory"
import { toLegacyApiProvider } from "@/shared/model-catalog/provider-helpers"
import type { Empty } from "@/shared/proto/cline/common"
import { ProviderFailoverStatusResponse } from "@/shared/proto/cline/models"
import { DEFAULT_FAILOVER_ORDER } from "@/shared/provider-failover"

export async function getProviderFailoverStatus(
	controller: {
		stateManager: {
			getApiConfiguration(): ApiConfiguration
			getGlobalSettingsKey(key: "providerFailoverOrder"): readonly string[] | undefined
		}
	},
	_request: Empty,
): Promise<ProviderFailoverStatusResponse> {
	const { stateManager } = controller
	const order = stateManager.getGlobalSettingsKey("providerFailoverOrder") ?? DEFAULT_FAILOVER_ORDER
	const config = stateManager.getApiConfiguration()
	return ProviderFailoverStatusResponse.create({
		providers: order.map((providerId) => ({
			providerId,
			hasCredentials: Boolean(resolveApiKey(toLegacyApiProvider(providerId), config)),
		})),
	})
}
