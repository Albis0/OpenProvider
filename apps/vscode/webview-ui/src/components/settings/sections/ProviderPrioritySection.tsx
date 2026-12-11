import type { ApiProvider } from "@shared/api"
import { toLegacyApiProvider } from "@shared/model-catalog/provider-helpers"
import { Empty } from "@shared/proto/cline/common"
import { UpdateSettingsRequest } from "@shared/proto/cline/state"
import { DEFAULT_FAILOVER_ORDER, type FailoverMode } from "@shared/provider-failover"
import { VSCodeRadio, VSCodeRadioGroup } from "@vscode/webview-ui-toolkit/react"
import { ChevronDown, ChevronUp, X } from "lucide-react"
import React, { useEffect, useMemo, useState } from "react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useProviderListings } from "@/hooks/useProviderListings"
import { ModelsServiceClient, StateServiceClient } from "@/services/grpc-client"
import Section from "../Section"

interface ProviderPrioritySectionProps {
	renderSectionHeader: (tabId: string) => JSX.Element | null
	onOpenApiConfiguration: () => void
}

const FREE_PROVIDER_SLOTS = 5

const MODE_OPTIONS: Array<{ value: FailoverMode; label: string; description: string }> = [
	{
		value: "ask",
		label: "Ask first",
		description: "Show a prompt when a provider is rate limited, and wait for your choice.",
	},
	{
		value: "auto",
		label: "Switch silently",
		description: "Move to the next provider in the list without interrupting the task.",
	},
	{
		value: "stop",
		label: "Never switch",
		description: "Stay on the selected provider and surface the error as it is today.",
	},
]

function persistMode(mode: FailoverMode): void {
	StateServiceClient.updateSettings(UpdateSettingsRequest.create({ providerFailoverMode: mode })).catch((error) => {
		console.error("Failed to update provider failover mode:", error)
	})
}

function CooldownCountdown({ remainingMs }: { remainingMs: number }) {
	const seconds = Math.ceil(remainingMs / 1000)
	const hours = Math.floor(seconds / 3600)
	const minutes = Math.floor((seconds % 3600) / 60)
	const remainingSeconds = seconds % 60
	const duration = hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${remainingSeconds}s` : `${remainingSeconds}s`
	return <div className="text-xs text-description tabular-nums">Rate limited · cooldown ends in {duration}</div>
}

const ProviderPrioritySection: React.FC<ProviderPrioritySectionProps> = ({ renderSectionHeader, onOpenApiConfiguration }) => {
	const { providerFailoverMode, providerFailoverOrder, providerRetryAt } = useExtensionState()
	const { providers } = useProviderListings()
	const [savingOrder, setSavingOrder] = useState(false)
	const [saveFailed, setSaveFailed] = useState(false)
	const [credentialsById, setCredentialsById] = useState<ReadonlyMap<string, boolean>>(new Map())
	const [credentialsCheckFailed, setCredentialsCheckFailed] = useState(false)
	const [credentialsRetry, setCredentialsRetry] = useState(0)
	const [now, setNow] = useState(Date.now)

	const mode: FailoverMode = providerFailoverMode ?? "ask"

	const order = providerFailoverOrder ?? DEFAULT_FAILOVER_ORDER
	const retryTimes = Object.entries(providerRetryAt ?? {})
	const lastRetryAt = Math.max(0, ...retryTimes.map(([, retryAt]) => retryAt))
	useEffect(() => {
		if (!lastRetryAt) {
			return
		}
		let timer: ReturnType<typeof setTimeout>
		const tick = () => {
			const currentTime = Date.now()
			setNow(currentTime)
			const remainingMs = lastRetryAt - currentTime
			if (remainingMs > 0) {
				timer = setTimeout(tick, Math.min(1000, remainingMs))
			}
		}
		tick()
		return () => clearTimeout(timer)
	}, [lastRetryAt])
	const activeRetryTimes = new Map(retryTimes.filter(([, retryAt]) => retryAt > now))
	const orderedIds = new Set<string>(order.map(toLegacyApiProvider))
	const cooldownsOutsideOrder = [...activeRetryTimes].filter(([providerId]) => !orderedIds.has(providerId))

	// State snapshots can recreate the array even when its contents are unchanged.
	const orderKey = order.length ? JSON.stringify(order) : ""
	useEffect(() => {
		setCredentialsCheckFailed(false)
		if (!orderKey) {
			setCredentialsById(new Map())
			return
		}
		let cancelled = false
		ModelsServiceClient.getProviderFailoverStatus(Empty.create())
			.then(({ providers }) => {
				if (!cancelled) {
					setCredentialsById(new Map(providers.map(({ providerId, hasCredentials }) => [providerId, hasCredentials])))
				}
			})
			.catch(() => {
				if (!cancelled) {
					setCredentialsById(new Map())
					setCredentialsCheckFailed(true)
				}
			})
		return () => {
			cancelled = true
		}
	}, [orderKey, credentialsRetry])
	const hasMissingCredentials = order.some((providerId) => credentialsById.get(providerId) === false)
	const usesDefaultOrder =
		order.length === DEFAULT_FAILOVER_ORDER.length &&
		order.every((provider, index) => provider === DEFAULT_FAILOVER_ORDER[index])

	// The catalog is the source of display names; ids the catalog does not know
	// still render (by id) rather than silently disappearing from the user's list.
	const displayNameById = useMemo(() => {
		const map = new Map<string, string>()
		for (const provider of providers) {
			map.set(toLegacyApiProvider(provider.id), provider.name)
		}
		return map
	}, [providers])

	// Everything in the catalog that is not already in the list, so the add
	// dropdown never offers a duplicate.
	const addableProviders = useMemo(() => {
		const inOrder = new Set<string>(order)
		return providers.filter((provider) => !inOrder.has(provider.id)).sort((a, b) => a.name.localeCompare(b.name))
	}, [providers, order])

	const atFreeLimit = order.length >= FREE_PROVIDER_SLOTS

	const commit = (next: readonly ApiProvider[]) => {
		setSavingOrder(true)
		setSaveFailed(false)
		void StateServiceClient.updateSettings(
			UpdateSettingsRequest.create({
				providerFailoverOrder: [...next],
				providerFailoverOrderSet: true,
			}),
		)
			.catch((error) => {
				console.error("Failed to update provider failover order:", error)
				setSaveFailed(true)
			})
			.finally(() => setSavingOrder(false))
	}

	const move = (index: number, direction: -1 | 1) => {
		const target = index + direction
		if (target < 0 || target >= order.length) {
			return
		}
		const next = [...order]
		;[next[index], next[target]] = [next[target], next[index]]
		commit(next)
	}

	const remove = (index: number) => {
		commit(order.filter((_, i) => i !== index))
	}

	const add = (providerId: string) => {
		if (order.includes(providerId as ApiProvider) || atFreeLimit) {
			return
		}
		commit([...order, providerId as ApiProvider])
	}

	return (
		<div>
			{renderSectionHeader("provider-priority")}
			<Section>
				<div className="mb-5">
					<label className="block font-medium mb-1" htmlFor="provider-failover-mode">
						When a provider hits its rate limit
					</label>
					<VSCodeRadioGroup
						id="provider-failover-mode"
						onChange={(event) => {
							const value = (event.target as HTMLInputElement | null)?.value
							if (value !== mode && (value === "ask" || value === "auto" || value === "stop")) {
								persistMode(value)
							}
						}}
						orientation="vertical"
						value={mode}>
						{MODE_OPTIONS.map((option) => (
							<VSCodeRadio key={option.value} value={option.value}>
								{option.label}
								<p className="text-xs mt-0 mb-0 text-description">{option.description}</p>
							</VSCodeRadio>
						))}
					</VSCodeRadioGroup>
				</div>

				<div className="mb-3">
					<label className="block font-medium mb-1" htmlFor="provider-failover-order">
						Fallback order
					</label>
					<p className="text-xs mt-0 mb-2 text-description">Providers with credentials are tried in order.</p>

					<ul aria-busy={savingOrder} className="list-none p-0 m-0 flex flex-col gap-1" id="provider-failover-order">
						{order.map((providerId, index) => {
							const canonicalId = toLegacyApiProvider(providerId)
							const retryAt = activeRetryTimes.get(canonicalId)
							return (
								<li
									className="flex items-center gap-2 py-1.5 px-2 rounded-(--radius-surface) border border-hairline hover:bg-surface-hover transition-colors"
									key={providerId}>
									<span className="text-xs w-4 text-description">{index + 1}</span>
									<div className="min-w-0 flex-1">
										<div className="truncate">{displayNameById.get(canonicalId) ?? providerId}</div>
										{credentialsById.has(providerId) && (
											<div className="text-xs text-description">
												{credentialsById.get(providerId)
													? "Credentials found"
													: "No credentials · skipped"}
											</div>
										)}
										{retryAt !== undefined && <CooldownCountdown remainingMs={retryAt - now} />}
									</div>
									<button
										aria-label={`Move ${providerId} up`}
										className="bg-transparent border-none cursor-pointer text-foreground disabled:opacity-30 disabled:cursor-default p-1"
										disabled={savingOrder || index === 0}
										onClick={() => move(index, -1)}
										type="button">
										<ChevronUp className="w-4 h-4" />
									</button>
									<button
										aria-label={`Move ${providerId} down`}
										className="bg-transparent border-none cursor-pointer text-foreground disabled:opacity-30 disabled:cursor-default p-1"
										disabled={savingOrder || index === order.length - 1}
										onClick={() => move(index, 1)}
										type="button">
										<ChevronDown className="w-4 h-4" />
									</button>
									<button
										aria-label={`Remove ${providerId}`}
										className="bg-transparent border-none cursor-pointer text-foreground disabled:opacity-30 disabled:cursor-default p-1"
										disabled={savingOrder}
										onClick={() => remove(index)}
										type="button">
										<X className="w-4 h-4" />
									</button>
								</li>
							)
						})}
					</ul>

					{cooldownsOutsideOrder.length > 0 && (
						<div className="mt-3">
							<div className="font-medium">Recent rate limits outside the fallback list</div>
							<ul className="list-none p-0 my-1 space-y-1">
								{cooldownsOutsideOrder.map(([providerId, retryAt]) => (
									<li key={providerId}>
										<div>{displayNameById.get(providerId) ?? providerId}</div>
										<CooldownCountdown remainingMs={retryAt - now} />
									</li>
								))}
							</ul>
						</div>
					)}

					{hasMissingCredentials && (
						<button
							className="mt-2 bg-transparent border-none cursor-pointer text-link text-xs p-0 hover:underline"
							onClick={onOpenApiConfiguration}
							type="button">
							Open API Configuration
						</button>
					)}
					{credentialsCheckFailed && (
						<div className="mt-2 text-xs" role="status">
							Could not check saved credentials.{" "}
							<button
								className="bg-transparent border-none cursor-pointer text-link p-0 hover:underline"
								onClick={() => setCredentialsRetry((attempt) => attempt + 1)}
								type="button">
								Check again
							</button>
						</div>
					)}

					{order.length === 0 && (
						<p className="text-xs mt-0 mb-0 text-description">
							The list is empty. OpenProvider will stay on the active provider.
						</p>
					)}

					<div className="mt-2 flex items-center gap-2">
						<Select
							disabled={savingOrder || atFreeLimit || addableProviders.length === 0}
							onValueChange={add}
							value="">
							<SelectTrigger className="w-full" size="sm">
								<SelectValue placeholder={atFreeLimit ? "All free slots used" : "Add a provider…"} />
							</SelectTrigger>
							<SelectContent>
								{addableProviders.map((provider) => (
									<SelectItem key={provider.id} value={provider.id}>
										{provider.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					{!usesDefaultOrder && (
						<button
							className="mt-2 bg-transparent border-none cursor-pointer text-link text-xs p-0 hover:underline disabled:opacity-50 disabled:cursor-default"
							disabled={savingOrder}
							onClick={() => commit(DEFAULT_FAILOVER_ORDER)}
							type="button">
							Restore default order
						</button>
					)}
					{saveFailed && (
						<p className="text-xs mt-2 mb-0" role="alert">
							Could not save the fallback order. Try again.
						</p>
					)}
				</div>

				<p className="text-xs mt-4 mb-0 text-description">
					Switching happens mid-task: the interrupted turn resumes on the new provider and keeps the conversation. Each
					provider is tried at most once per turn.
				</p>
			</Section>
		</div>
	)
}

export default ProviderPrioritySection
