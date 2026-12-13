import type { ApiProvider } from "@shared/api"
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
	const [retryFailed, setRetryFailed] = useState(false)
	const next = providers.reduce<{ provider: ApiProvider; retryAt: number } | undefined>((earliest, provider) => {
		const retryAt = retryTimes?.[provider] ?? 0
		return !earliest || retryAt < earliest.retryAt ? { provider, retryAt } : earliest
	}, undefined)
	const now = useCooldownClock(next?.retryAt || undefined)
	if (!next) {
		return null
	}

	if (next.retryAt > now) {
		return <ProviderCooldown label={`Earliest fallback · ${next.provider}`} now={now} retryAt={next.retryAt} />
	}

	return (
		<div className="flex flex-col items-start gap-1">
			<VSCodeButton
				appearance="secondary"
				disabled={disabled}
				onClick={async () => {
					setRetryFailed(false)
					try {
						await onRetry(next.provider)
					} catch {
						setRetryFailed(true)
					}
				}}>
				Retry with {next.provider}
			</VSCodeButton>
			{retryFailed && (
				<p className="m-0 text-xs text-error" role="alert">
					Could not retry with this provider. Check Provider Priority and try again.
				</p>
			)}
		</div>
	)
}
