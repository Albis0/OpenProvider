import type { ApiProvider } from "@shared/api"
import { type FallbackOption, getFallbackSchedule } from "@shared/provider-failover"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { ChevronDownIcon } from "lucide-react"
import { useId, useState } from "react"
import { ProviderCooldown, useCooldownClock } from "./ProviderCooldown"

interface ProviderRecoveryActionProps {
	providers: readonly ApiProvider[]
	retryTimes?: Record<string, number>
	disabled: boolean
	onRetry: (provider: ApiProvider) => Promise<void>
}

export function ProviderRecoveryAction({ providers, retryTimes, disabled, onRetry }: ProviderRecoveryActionProps) {
	const [retryFailedFor, setRetryFailedFor] = useState<ApiProvider>()
	const [expanded, setExpanded] = useState(false)
	const listId = useId()
	const now = useCooldownClock(providers.map((provider) => retryTimes?.[provider] ?? 0))
	const [next, ...others] = getFallbackSchedule(providers, (provider) => retryTimes?.[provider], now)
	if (!next) {
		return null
	}

	const renderOption = ({ provider, retryAt }: FallbackOption) => {
		if (retryAt !== undefined) {
			return (
				<ProviderCooldown
					label={provider === next.provider ? `Earliest fallback · ${provider}` : provider}
					now={now}
					retryAt={retryAt}
					showRetryTime
				/>
			)
		}

		return (
			<div className="flex flex-col items-start gap-1">
				<VSCodeButton
					appearance="secondary"
					disabled={disabled}
					onClick={async () => {
						setRetryFailedFor(undefined)
						try {
							await onRetry(provider)
						} catch {
							setRetryFailedFor(provider)
						}
					}}>
					Retry with {provider}
				</VSCodeButton>
				{retryFailedFor === provider && (
					<p className="m-0 text-xs text-error" role="alert">
						Could not retry with this provider. Check Provider Priority and try again.
					</p>
				)}
			</div>
		)
	}

	return (
		<div className="flex min-w-0 flex-col gap-1">
			<div key={next.provider}>{renderOption(next)}</div>
			{others.length > 0 && (
				<>
					<button
						aria-controls={listId}
						aria-expanded={expanded}
						className="flex cursor-pointer items-center gap-1 self-start border-none bg-transparent p-0 text-xs text-link hover:underline"
						onClick={() => setExpanded((value) => !value)}
						type="button">
						<ChevronDownIcon aria-hidden="true" className={`size-3 ${expanded ? "rotate-180" : ""}`} />
						Other backups ({others.length})
					</button>
					<ul
						aria-label="Other backups"
						className="m-0 max-h-36 list-none overflow-y-auto border-l border-hairline py-0 pl-2"
						hidden={!expanded}
						id={listId}>
						{expanded &&
							others.map((option) => (
								<li className="py-1" key={option.provider}>
									{renderOption(option)}
								</li>
							))}
					</ul>
				</>
			)}
		</div>
	)
}
