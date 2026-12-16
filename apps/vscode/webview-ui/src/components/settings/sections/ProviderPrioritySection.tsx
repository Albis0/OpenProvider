import type { ApiProvider } from "@shared/api"
import { toLegacyApiProvider } from "@shared/model-catalog/provider-helpers"
import { type ProviderFailoverStatus, ProviderFailoverStatusRequest } from "@shared/proto/cline/models"
import { UpdateSettingsRequest } from "@shared/proto/cline/state"
import { DEFAULT_FAILOVER_ORDER, type FailoverMode, getFallbackSchedule, normalizeFailoverOrder } from "@shared/provider-failover"
import { ChevronDown, ChevronUp, X } from "lucide-react"
import React, { useEffect, useMemo, useState } from "react"
import { ProviderCooldown, useCooldownClock } from "@/components/chat/ProviderCooldown"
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
		description: "Ask you to confirm the named provider before switching.",
	},
	{
		value: "auto",
		label: "Switch automatically",
		description: "Move to the next provider in the list without interrupting the task.",
	},
	{
		value: "stop",
		label: "Never switch",
		description: "Stay on the selected provider and show its error.",
	},
]

const ProviderPrioritySection: React.FC<ProviderPrioritySectionProps> = ({ renderSectionHeader, onOpenApiConfiguration }) => {
	const {
		apiConfiguration,
		mode: taskMode,
		providerFailoverMode,
		providerFailoverOrder,
		providerRetryAt,
		providerCredentialRevision,
	} = useExtensionState()
	const { providers, error: catalogError, isLoading: loadingCatalog, refresh: refreshCatalog } = useProviderListings()
	const [pendingMode, setPendingMode] = useState<FailoverMode>()
	const [failedMode, setFailedMode] = useState<FailoverMode>()
	const [savingOrder, setSavingOrder] = useState(false)
	const [replacement, setReplacement] = useState<{ baseKey: string; target: ApiProvider; candidate?: ApiProvider }>()
	const [failedOrder, setFailedOrder] = useState<{ baseKey: string; next: readonly ApiProvider[]; undo: boolean }>()
	const [undoOrder, setUndoOrder] = useState<{ previous: readonly ApiProvider[]; savedKey: string; awaitingKey?: string }>()
	const [credentialCheck, setCredentialCheck] = useState<{
		key: string
		byProvider?: ReadonlyMap<string, ProviderFailoverStatus>
	}>()
	const [credentialsRetry, setCredentialsRetry] = useState(0)

	const mode: FailoverMode = providerFailoverMode ?? "ask"
	const selectedProvider = taskMode === "plan" ? apiConfiguration?.planModeApiProvider : apiConfiguration?.actModeApiProvider
	const activeProvider = selectedProvider ? toLegacyApiProvider(selectedProvider) : undefined

	const order = useMemo(() => normalizeFailoverOrder(providerFailoverOrder ?? DEFAULT_FAILOVER_ORDER), [providerFailoverOrder])
	const activeOutsideOrder = activeProvider && !order.includes(activeProvider) ? activeProvider : undefined
	const retryTimes = Object.entries(providerRetryAt ?? {})
	const now = useCooldownClock(retryTimes.map(([, retryAt]) => retryAt))
	const activeRetryTimes = new Map(retryTimes.filter(([, retryAt]) => retryAt > now))
	const activeOutsideRetryAt = activeOutsideOrder ? activeRetryTimes.get(activeOutsideOrder) : undefined
	const cooldownsOutsideOrder = [...activeRetryTimes].filter(([providerId]) => {
		const canonicalId = toLegacyApiProvider(providerId)
		return canonicalId !== activeOutsideOrder && !order.includes(canonicalId)
	})

	// State snapshots can recreate the array even when its contents are unchanged.
	const orderKey = JSON.stringify(order)
	const draft = replacement?.baseKey === orderKey ? replacement : undefined
	const atFreeLimit = order.length >= FREE_PROVIDER_SLOTS
	const includeCatalog = (!atFreeLimit || !!draft) && providers.length > 0
	const credentialCheckKey =
		order.length || includeCatalog
			? JSON.stringify([orderKey, taskMode, activeProvider, providerCredentialRevision, credentialsRetry, includeCatalog])
			: undefined
	const currentCheck = credentialCheck?.key === credentialCheckKey ? credentialCheck : undefined
	const statusById = currentCheck?.byProvider

	useEffect(() => {
		if (credentialCheckKey === undefined) {
			return
		}
		let cancelled = false
		ModelsServiceClient.getProviderFailoverStatus(ProviderFailoverStatusRequest.create({ includeCatalog }))
			.then(({ providers }) => {
				if (!cancelled) {
					setCredentialCheck({
						key: credentialCheckKey,
						byProvider: new Map(providers.map((status) => [toLegacyApiProvider(status.providerId), status])),
					})
				}
			})
			.catch(() => {
				if (!cancelled) {
					setCredentialCheck({ key: credentialCheckKey })
				}
			})
		return () => {
			cancelled = true
		}
	}, [credentialCheckKey, includeCatalog])

	useEffect(() => {
		if (replacement && replacement.baseKey !== orderKey) {
			setReplacement(undefined)
		}
		if (failedOrder && failedOrder.baseKey !== orderKey) {
			setFailedOrder(undefined)
		}
	}, [orderKey, failedOrder, replacement])

	// The settings snapshot can arrive before or after the save resolves.
	// Once confirmed, any other order invalidates the previous undo.
	useEffect(() => {
		if (!undoOrder) return
		if (orderKey === undoOrder.savedKey) {
			if (undoOrder.awaitingKey) setUndoOrder({ ...undoOrder, awaitingKey: undefined })
		} else if (orderKey !== undoOrder.awaitingKey) {
			setUndoOrder(undefined)
		}
	}, [orderKey, undoOrder])

	const hasMissingCredentials = order.some((id) => statusById?.get(id)?.hasCredentials === false)
	const incompleteCheck = statusById && order.some((id) => !statusById.has(id))
	const backups = order.filter((id) => id !== activeProvider)
	const scheduleFor = (ids: readonly ApiProvider[]) =>
		getFallbackSchedule(
			ids.filter((id) => id !== activeProvider && statusById?.get(id)?.hasCredentials),
			(id) => activeRetryTimes.get(id),
			now,
		)
	const schedule = scheduleFor(order)
	const nextFallback = activeProvider && mode !== "stop" && !incompleteCheck ? schedule[0] : undefined
	const ready = schedule.filter((entry) => entry.retryAt === undefined).length
	const waiting = schedule.length - ready
	const missing = backups.filter((id) => statusById?.get(id)?.hasCredentials === false).length
	const summary = [`${ready} ready`, waiting > 0 && `${waiting} on cooldown`, missing > 0 && `${missing} missing credentials`]
		.filter(Boolean)
		.join(" · ")
	const usesDefaultOrder =
		order.length === DEFAULT_FAILOVER_ORDER.length &&
		order.every((provider, index) => provider === DEFAULT_FAILOVER_ORDER[index])

	// The catalog is the source of display names; ids the catalog does not know
	// still render (by id) rather than silently disappearing from the user's list.
	const displayNameById = useMemo(() => {
		const map = new Map<ApiProvider, string>()
		for (const provider of providers) {
			map.set(toLegacyApiProvider(provider.id), provider.name)
		}
		return map
	}, [providers])

	const addableProviders = useMemo(() => {
		return [...displayNameById]
			.filter(([providerId]) => !order.includes(providerId))
			.sort(([, left], [, right]) => left.localeCompare(right))
	}, [displayNameById, order])

	const suggestions = addableProviders.filter(
		([id]) => id !== activeProvider && statusById?.get(id)?.hasCredentials && !activeRetryTimes.has(id),
	)

	const optionStatus = (id: ApiProvider) => {
		if (id === activeProvider) return "Current provider"
		if (!statusById?.has(id)) return ""
		if (!statusById.get(id)?.hasCredentials) return "No credentials"
		return activeRetryTimes.has(id) ? "On cooldown" : "Credentials found"
	}
	const candidate = addableProviders.find(([id]) => id === draft?.candidate)?.[0]
	const candidateStatus = candidate ? statusById?.get(candidate) : undefined
	const candidateRetryAt = candidate ? activeRetryTimes.get(candidate) : undefined
	const proposed = draft && candidate ? order.map((id) => (id === draft.target ? candidate : id)) : undefined
	const canForecast = proposed && activeProvider && mode !== "stop" && proposed.every((id) => statusById?.has(id))
	const forecast = canForecast ? scheduleFor(proposed)[0] : undefined

	const saveMode = async (value: FailoverMode) => {
		if (pendingMode || value === mode) {
			return
		}
		setPendingMode(value)
		setFailedMode(undefined)
		try {
			await StateServiceClient.updateSettings(UpdateSettingsRequest.create({ providerFailoverMode: value }))
		} catch (error) {
			console.error("Failed to update provider failover mode:", error)
			setFailedMode(value)
		} finally {
			setPendingMode(undefined)
		}
	}

	const commit = (next: readonly ApiProvider[], undo = false) => {
		setReplacement(undefined)
		setSavingOrder(true)
		setFailedOrder(undefined)
		void StateServiceClient.updateSettings(
			UpdateSettingsRequest.create({
				providerFailoverOrder: [...next],
				providerFailoverOrderSet: true,
			}),
		)
			.then(() => {
				setUndoOrder(undo ? undefined : { previous: order, savedKey: JSON.stringify(next), awaitingKey: orderKey })
			})
			.catch((error) => {
				console.error("Failed to update provider failover order:", error)
				setFailedOrder({ baseKey: orderKey, next, undo })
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

	const add = (value: string) => {
		const providerId = toLegacyApiProvider(value)
		if (order.includes(providerId) || atFreeLimit) {
			return
		}
		commit([...order, providerId])
	}

	return (
		<div>
			{renderSectionHeader("provider-priority")}
			<Section>
				<div className="mb-5">
					<fieldset
						aria-busy={pendingMode !== undefined}
						className="m-0 flex flex-col gap-1 border-0 p-0"
						disabled={pendingMode !== undefined}
						id="provider-failover-mode">
						<legend className="mb-1 p-0 font-medium">When a provider hits its rate limit</legend>
						{MODE_OPTIONS.map((option) => (
							<div className="flex items-start gap-2" key={option.value}>
								<input
									aria-describedby={`provider-failover-${option.value}-description`}
									checked={option.value === (pendingMode ?? mode)}
									className="mt-1 accent-(--vscode-button-background)"
									id={`provider-failover-${option.value}`}
									name="provider-failover-mode"
									onChange={() => void saveMode(option.value)}
									type="radio"
									value={option.value}
								/>
								<div>
									<label htmlFor={`provider-failover-${option.value}`}>{option.label}</label>
									<p
										className="m-0 text-xs text-description"
										id={`provider-failover-${option.value}-description`}>
										{option.description}
									</p>
								</div>
							</div>
						))}
					</fieldset>
					{failedMode && failedMode !== mode && (
						<div className="mt-2 text-xs" role="alert">
							Could not save the switching mode.{" "}
							<button
								className="bg-transparent border-none cursor-pointer text-link p-0 hover:underline"
								onClick={() => void saveMode(failedMode)}
								type="button">
								Try again
							</button>
						</div>
					)}
				</div>

				{activeOutsideOrder && (
					<div className="mb-3 rounded-(--radius-surface) border border-hairline px-2 py-1.5">
						<div className="text-xs text-description">Current provider in {taskMode === "plan" ? "Plan" : "Act"}</div>
						<div className="truncate">{displayNameById.get(activeOutsideOrder) ?? activeOutsideOrder}</div>
						{activeOutsideRetryAt !== undefined && (
							<ProviderCooldown now={now} retryAt={activeOutsideRetryAt} showRetryTime />
						)}
					</div>
				)}

				<div className="mb-3">
					<label className="block font-medium mb-1" htmlFor="provider-failover-order">
						Fallback order
					</label>
					<p className="text-xs mt-0 mb-2 text-description">
						Backups are tried in order. Model previews use saved settings without sending a request.
					</p>
					{activeProvider && order.length > 0 && (
						<div aria-live="polite" className="mb-2 text-xs text-description">
							{mode === "stop" ? (
								"Automatic and prompted switching are off."
							) : backups.length === 0 ? (
								"Only the current provider is listed. Add another provider as a backup."
							) : statusById && !incompleteCheck ? (
								<>
									<strong>Backups in {taskMode === "plan" ? "Plan" : "Act"}</strong> · {summary}
								</>
							) : null}
						</div>
					)}

					<ul aria-busy={savingOrder} className="list-none p-0 m-0 flex flex-col gap-1" id="provider-failover-order">
						{order.map((providerId, index) => {
							const retryAt = activeRetryTimes.get(providerId)
							const status = statusById?.get(providerId)
							return (
								<li
									className="flex flex-wrap items-center gap-2 py-1.5 px-2 rounded-(--radius-surface) border border-hairline hover:bg-surface-hover transition-colors"
									key={providerId}>
									<span className="text-xs w-4 text-description">{index + 1}</span>
									<div className="min-w-0 flex-1">
										<div className="truncate">{displayNameById.get(providerId) ?? providerId}</div>
										{providerId === activeProvider && (
											<div className="text-xs text-description">Current provider</div>
										)}
										{providerId === nextFallback?.provider && nextFallback.retryAt === undefined && (
											<div className="text-xs text-description">Next available fallback</div>
										)}
										{status?.hasCredentials && providerId !== activeProvider && (
											<div className="break-all text-xs text-description">
												{status.modelId ? (
													<>
														Model <code>{status.modelId}</code>
													</>
												) : (
													"Model unknown"
												)}
											</div>
										)}
										{status && (
											<div className="text-xs text-description">
												{status.hasCredentials ? "Credentials found" : "No credentials · skipped"}
											</div>
										)}
										{retryAt !== undefined && (
											<ProviderCooldown
												label={providerId === nextFallback?.provider ? "Earliest fallback" : undefined}
												now={now}
												retryAt={retryAt}
												showRetryTime
											/>
										)}
										{addableProviders.length > 0 && (
											<button
												aria-expanded={draft?.target === providerId}
												aria-label={`Replace ${providerId}`}
												className="bg-transparent border-none cursor-pointer text-link text-xs p-0 hover:underline"
												disabled={savingOrder}
												onClick={() =>
													setReplacement(
														draft?.target === providerId
															? undefined
															: { baseKey: orderKey, target: providerId },
													)
												}
												type="button">
												Replace
											</button>
										)}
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
									{draft?.target === providerId && (
										<div className="basis-full min-w-0 flex flex-col gap-2 text-xs">
											<label htmlFor="replacement-provider">
												Replace {displayNameById.get(providerId) ?? providerId} at position {index + 1}
											</label>
											<select
												className="w-full min-w-0 rounded-sm bg-(--vscode-dropdown-background) text-(--vscode-dropdown-foreground) p-1"
												id="replacement-provider"
												onChange={(event) =>
													setReplacement({
														...draft,
														candidate: event.target.value
															? toLegacyApiProvider(event.target.value)
															: undefined,
													})
												}
												value={candidate ?? ""}>
												<option value="">Choose a replacement…</option>
												{addableProviders.map(([id, name]) => (
													<option key={id} value={id}>
														{[name, optionStatus(id)].filter(Boolean).join(" · ")}
													</option>
												))}
											</select>
											<div aria-live="polite" className="break-words text-description">
												{candidate &&
													(candidate === activeProvider ? (
														"The current provider is skipped during failover."
													) : !candidateStatus ? (
														"Replacement status unknown."
													) : !candidateStatus.hasCredentials ? (
														"Missing credentials. This backup will be skipped."
													) : (
														<>
															Model <code>{candidateStatus.modelId || "unknown"}</code>
															{candidateRetryAt !== undefined && (
																<ProviderCooldown
																	now={now}
																	retryAt={candidateRetryAt}
																	showRetryTime
																/>
															)}
														</>
													))}
												{canForecast && (
													<div>
														{forecast
															? (forecast.retryAt
																	? "First after cooldown"
																	: "Next after replacement") +
																" · " +
																(displayNameById.get(forecast.provider) ?? forecast.provider)
															: "No backup would be available."}
													</div>
												)}
											</div>
											<div className="flex gap-3">
												<button
													className="cursor-pointer text-link text-xs bg-transparent border-none p-0 hover:underline disabled:opacity-50"
													disabled={!proposed || savingOrder}
													onClick={() => proposed && commit(proposed)}
													type="button">
													Save replacement
												</button>
												<button
													className="cursor-pointer text-foreground text-xs bg-transparent border-none p-0 hover:underline"
													onClick={() => setReplacement(undefined)}
													type="button">
													Cancel
												</button>
											</div>
										</div>
									)}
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
										<div>{displayNameById.get(toLegacyApiProvider(providerId)) ?? providerId}</div>
										<ProviderCooldown now={now} retryAt={retryAt} showRetryTime />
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
					{credentialCheckKey !== undefined && !currentCheck && (
						<p className="mt-2 mb-0 text-xs text-description" role="status">
							Checking credentials…
						</p>
					)}
					{currentCheck && (!statusById || incompleteCheck) && (
						<div className="mt-2 text-xs" role="status">
							{incompleteCheck ? "Some providers could not be checked." : "Could not check saved credentials."}{" "}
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

					{!atFreeLimit && suggestions.length > 0 && (
						<div aria-label="Ready to add" className="mt-3 flex flex-col gap-1" role="group">
							<div className="text-xs font-medium">Ready to add</div>
							{suggestions.slice(0, FREE_PROVIDER_SLOTS - order.length).map(([id, name]) => (
								<button
									className="flex items-baseline justify-between gap-2 rounded-(--radius-surface) border border-hairline bg-transparent px-2 py-1 text-left text-xs hover:bg-surface-hover disabled:opacity-50"
									disabled={savingOrder}
									key={id}
									onClick={() => add(id)}
									type="button">
									<span className="shrink-0 text-link">Add {name}</span>
									<span className="truncate text-description" title={statusById?.get(id)?.modelId}>
										{statusById?.get(id)?.modelId || "Model unknown"}
									</span>
								</button>
							))}
						</div>
					)}
					{catalogError && (
						<div className="mt-2 text-xs" role="alert">
							Could not load the provider list.{" "}
							<button
								className="bg-transparent border-none cursor-pointer text-link p-0 hover:underline"
								disabled={loadingCatalog}
								onClick={() => void refreshCatalog()}
								type="button">
								Reload providers
							</button>
						</div>
					)}
					<div className="mt-2 flex items-center gap-2">
						<Select
							disabled={savingOrder || atFreeLimit || addableProviders.length === 0}
							onValueChange={add}
							value="">
							<SelectTrigger aria-label="Add a provider" className="w-full" size="sm">
								<SelectValue placeholder={atFreeLimit ? "All free slots used" : "Add a provider…"} />
							</SelectTrigger>
							<SelectContent>
								{addableProviders.map(([providerId, name]) => (
									<SelectItem key={providerId} textValue={name} value={providerId}>
										{name}
										<span className="text-description">{optionStatus(providerId)}</span>
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					{undoOrder?.savedKey === orderKey && !failedOrder && (
						<div className="mt-2 text-xs" role="status">
							Fallback order saved.{" "}
							<button
								className="bg-transparent border-none cursor-pointer text-link p-0 hover:underline disabled:opacity-50"
								disabled={savingOrder}
								onClick={() => commit(undoOrder.previous, true)}
								type="button">
								Undo
							</button>
						</div>
					)}
					{!usesDefaultOrder && (
						<button
							className="mt-2 bg-transparent border-none cursor-pointer text-link text-xs p-0 hover:underline disabled:opacity-50 disabled:cursor-default"
							disabled={savingOrder}
							onClick={() => commit(DEFAULT_FAILOVER_ORDER)}
							type="button">
							Restore default order
						</button>
					)}
					{failedOrder?.baseKey === orderKey && (
						<p className="text-xs mt-2 mb-0" role="alert">
							Could not save the fallback order.{" "}
							<button
								className="bg-transparent border-none cursor-pointer text-link p-0 hover:underline"
								onClick={() => commit(failedOrder.next, failedOrder.undo)}
								type="button">
								Try again
							</button>
						</p>
					)}
				</div>

				<p className="text-xs mt-4 mb-0 text-description">
					A switch shares the conversation with the new provider and resumes the interrupted turn. Each provider is
					tried at most once per turn.
				</p>
			</Section>
		</div>
	)
}

export default ProviderPrioritySection
