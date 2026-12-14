import type { ApiProvider } from "@shared/api"
import { getNextFallback } from "@shared/provider-failover"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useState } from "react"
import { ProviderCooldown, useCooldownClock } from "./ProviderCooldown"

interface ProviderRecoveryActionProps {
	providers: readonly ApiProvider[]
	retryTimes?: Record<string, number>
	disabled: boolean
	onRetry: (provider: ApiProvider) => Promise<void>
}

export function ProviderRecoveryAction({ providers, retryTimes, disabled, onRetry }: ProviderRecoveryActionProps) {
	const [retryFailedFor, setRetryFailedFor] = useState<ApiProvider>()
	const lastRetryAt = providers.reduce((latest, provider) => Math.max(latest, retryTimes?.[provider] ?? 0), 0)
	const now = useCooldownClock(lastRetryAt || undefined)
	const next = getNextFallback(providers, (provider) => retryTimes?.[provider], now)
	if (!next) {
		return null
	}

	if (next.retryAt !== undefined) {
		return <ProviderCooldown label={`Earliest fallback · ${next.provider}`} now={now} retryAt={next.retryAt} />
	}

	return (
		<div className="flex flex-col items-start gap-1">
			<VSCodeButton
				appearance="secondary"
				disabled={disabled}
				onClick={async () => {
					setRetryFailedFor(undefined)
					try {
						await onRetry(next.provider)
					} catch {
						setRetryFailedFor(next.provider)
					}
				}}>
				Retry with {next.provider}
			</VSCodeButton>
			{retryFailedFor === next.provider && (
				<p className="m-0 text-xs text-error" role="alert">
					Could not retry with this provider. Check Provider Priority and try again.
				</p>
			)}
		</div>
	)
}
