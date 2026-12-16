import type { ApiConfiguration, ApiProvider } from "@shared/api"
import { hasProviderFailoverCredentials } from "@/sdk/cline-session-factory"
import type { ProviderCatalog } from "@/sdk/model-catalog/contracts"
import { type ProviderFailoverStatusRequest, ProviderFailoverStatusResponse } from "@/shared/proto/cline/models"
import { DEFAULT_FAILOVER_ORDER, normalizeFailoverOrder } from "@/shared/provider-failover"
import { Logger } from "@/shared/services/Logger"

export async function getProviderFailoverStatus(
	controller: {
		getProviderCatalog?(): Pick<ProviderCatalog, "listProviders">
		previewFailoverModel?(provider: ApiProvider, config: ApiConfiguration): string | undefined
		stateManager: {
			getApiConfiguration(): ApiConfiguration
			getGlobalSettingsKey(key: "providerFailoverOrder"): readonly string[] | undefined
		}
	},
	request: ProviderFailoverStatusRequest,
): Promise<ProviderFailoverStatusResponse> {
	const { stateManager } = controller
	const order = stateManager.getGlobalSettingsKey("providerFailoverOrder") ?? DEFAULT_FAILOVER_ORDER
	let additional: string[] = []
	if (request.includeCatalog && controller.getProviderCatalog) {
		try {
			const listings = await controller.getProviderCatalog().listProviders()
			additional = listings.map(({ id }) => id.toString())
		} catch {
			// A catalog failure must not hide the status of saved backups.
			Logger.warn("[Failover] Could not list additional providers")
		}
	}
	const config = stateManager.getApiConfiguration()
	return ProviderFailoverStatusResponse.create({
		providers: normalizeFailoverOrder([...order, ...additional]).map((providerId) => {
			const hasCredentials = hasProviderFailoverCredentials(providerId, config)
			const modelId = hasCredentials ? controller.previewFailoverModel?.(providerId, config) : undefined
			return { providerId, hasCredentials, modelId }
		}),
	})
}
