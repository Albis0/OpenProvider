import type { ApiProvider } from "@shared/api"
import type { ExtensionState } from "@shared/ExtensionMessage"
import { type FallbackOption, getFallbackSchedule } from "@shared/provider-failover"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { ChevronDownIcon } from "lucide-react"
import { useId, useState } from "react"
import { ProviderCooldown, useCooldownClock } from "./ProviderCooldown"

interface ProviderRetryFeedbackProps {
	provider: ApiProvider
	modelId: string
	failed: boolean
	recovery: ExtensionState["providerRecovery"]
	retryAt?: number
}

/** Keep the clicked choice visible even if backups move, collapse, or disappear during a rebuild. */
export function ProviderRetryFeedback({ provider, modelId, failed, recovery, retryAt }: ProviderRetryFeedbackProps) {
	const now = useCooldownClock(failed ? retryAt : undefined)
	if (!failed) {
		return (
			<p className="m-0 break-all text-xs text-description" role="status">
				Switching to <strong>{provider}</strong> · {modelId ? <code>{modelId}</code> : "Model unknown"}
			</p>
		)
	}

	const available = recovery?.providers.includes(provider)
	const currentModel = recovery?.modelIds?.[provider] ?? ""
	let message = `Could not retry with ${provider}. Check Provider Priority and try again.`
	if (retryAt !== undefined && retryAt > now) {
		message = `${provider} went on cooldown. Retry after ${new Date(retryAt).toLocaleString()} or choose another provider.`
	} else if (!available) {
		message = `Could not resume with ${provider}. Check the latest provider notice or review your settings.`
	} else if (modelId !== currentModel) {
		message = `The model changed for ${provider} from ${modelId || "Model unknown"} to ${currentModel || "Model unknown"}. Review it before retrying.`
	}
	return (
		<p className="m-0 break-words text-xs text-error" role="alert">
			{message}
		</p>
	)
}

interface ProviderRecoveryActionProps {
	providers: readonly ApiProvider[]
	modelIds?: Record<string, string>
	retryTimes?: Record<string, number>
	disabled: boolean
	onRetry: (provider: ApiProvider, expectedModelId: string) => Promise<void>
}

export function ProviderRecoveryAction({ providers, modelIds, retryTimes, disabled, onRetry }: ProviderRecoveryActionProps) {
	const [expanded, setExpanded] = useState(false)
	const listId = useId()
	const now = useCooldownClock(providers.map((provider) => retryTimes?.[provider] ?? 0))
	const [next, ...others] = getFallbackSchedule(providers, (provider) => retryTimes?.[provider], now)
	if (!next) {
		return null
	}

	const renderOption = ({ provider, retryAt }: FallbackOption) => {
		const modelId = modelIds?.[provider] ?? ""
		const descriptionId = `${listId}-model-${provider}`
		const model = (
			<div className="max-w-full break-all text-xs text-description" id={descriptionId}>
				{modelId ? (
					<>
						Model <code>{modelId}</code>
					</>
				) : (
					"Model unknown"
				)}
			</div>
		)
		if (retryAt !== undefined) {
			return (
				<>
					<ProviderCooldown
						label={provider === next.provider ? `Earliest fallback · ${provider}` : provider}
						now={now}
						retryAt={retryAt}
						showRetryTime
					/>
					{model}
				</>
			)
		}

		return (
			<div className="flex flex-col items-start gap-1">
				<VSCodeButton
					appearance="secondary"
					aria-describedby={descriptionId}
					disabled={disabled}
					onClick={() => void onRetry(provider, modelId)}>
					Retry with {provider}
				</VSCodeButton>
				{model}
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
