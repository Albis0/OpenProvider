import { toLegacyApiProvider } from "@shared/model-catalog/provider-helpers"
import type { ProviderFailoverNotice } from "@shared/provider-failover"
import { TriangleAlertIcon } from "lucide-react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { ProviderCooldown, useCooldownClock } from "./ProviderCooldown"

function parseNotice(text: string): ProviderFailoverNotice {
	try {
		const parsed: Partial<ProviderFailoverNotice> = JSON.parse(text)
		const fromRetryAt = parsed.fromRetryAt
		const review = parsed.modelReview
		const provider = parsed.providerReview
		const paused = parsed.unavailable === true && !parsed.to
		return {
			from: typeof parsed.from === "string" ? parsed.from : "",
			to: typeof parsed.to === "string" ? parsed.to : "",
			fromModelId: typeof parsed.fromModelId === "string" ? parsed.fromModelId : undefined,
			toModelId: typeof parsed.toModelId === "string" ? parsed.toModelId : undefined,
			fromRetryAt:
				typeof fromRetryAt === "number" && Number.isFinite(new Date(fromRetryAt).getTime()) ? fromRetryAt : undefined,
			summary: typeof parsed.summary === "string" ? parsed.summary : text,
			unavailable: parsed.unavailable === true ? true : undefined,
			missingCredentials: paused && parsed.missingCredentials === true ? true : undefined,
			providerReview:
				paused && provider && typeof provider.expected === "string" && provider.expected
					? {
							expected: provider.expected,
							observed: typeof provider.observed === "string" ? provider.observed : undefined,
						}
					: undefined,
			modelReview:
				paused &&
				review &&
				typeof review.provider === "string" &&
				(review.source === "settings" || review.source === "session")
					? {
							provider: review.provider,
							source: review.source,
							expected: typeof review.expected === "string" ? review.expected : undefined,
							observed: typeof review.observed === "string" ? review.observed : undefined,
						}
					: undefined,
		}
	} catch {
		return { from: "", to: "", summary: text }
	}
}

export function ProviderFailoverRow({ text }: { text: string }) {
	const { navigateToSettings, providerRetryAt } = useExtensionState()
	const {
		from,
		to,
		fromModelId,
		toModelId,
		fromRetryAt,
		summary,
		unavailable,
		modelReview,
		providerReview,
		missingCredentials,
	} = parseNotice(text)
	const review = providerReview || modelReview
	const pausedProvider = providerReview?.expected || modelReview?.provider
	const unknown = providerReview ? "Provider unknown" : "Model unknown"
	const showApiConfig = !!review || missingCredentials
	const liveRetryAt = providerRetryAt ? providerRetryAt[toLegacyApiProvider(from)] : fromRetryAt
	const retryAt = from && (to || unavailable) && fromRetryAt !== undefined ? liveRetryAt : undefined
	const now = useCooldownClock(retryAt)

	return (
		<div className="my-2 rounded-sm border-l-2 border-warning bg-quote px-3 py-2.5">
			<div className="flex items-center gap-2">
				<TriangleAlertIcon className="size-3 shrink-0 text-warning" />
				<span className="text-base font-semibold text-foreground">
					{pausedProvider
						? `Retry paused · ${pausedProvider}`
						: to
							? "Provider switched"
							: "Provider switch unavailable"}
				</span>
			</div>
			{to && (
				<div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-5 text-base">
					<span className="rounded-sm bg-badge-background px-1.5 py-0.5 font-mono text-badge-foreground line-through opacity-70">
						{from}
					</span>
					<span className="text-descriptionForeground">→</span>
					<span className="rounded-sm bg-badge-background px-1.5 py-0.5 font-mono font-semibold text-badge-foreground">
						{to}
					</span>
				</div>
			)}
			{to && toModelId && (
				<div className="mt-1 break-words pl-5 text-xs text-descriptionForeground">
					Model{" "}
					{fromModelId && fromModelId !== toModelId && (
						<>
							<code>{fromModelId}</code> →{" "}
						</>
					)}
					<code>{toModelId}</code>
				</div>
			)}
			{review && (
				<dl className="m-0 mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 pl-5 text-xs">
					<dt className="text-descriptionForeground">{providerReview ? "Selected provider" : "Approved"}</dt>
					<dd className="m-0 break-all">
						<code>{review.expected || unknown}</code>
					</dd>
					<dt className="text-descriptionForeground">
						{providerReview ? "Session provider" : modelReview?.source === "session" ? "Session" : "Settings"}
					</dt>
					<dd className="m-0 break-all">
						<code>{review.observed || unknown}</code>
					</dd>
				</dl>
			)}
			{summary && <div className="mt-1.5 break-words pl-5 text-sm text-descriptionForeground">{summary}</div>}
			{retryAt !== undefined && retryAt > now && (
				<div className="mt-1.5 pl-5">
					<ProviderCooldown label={`${from} is rate limited`} now={now} retryAt={retryAt} showRetryTime />
				</div>
			)}
			{unavailable && (
				<div className="mt-1.5 flex flex-col items-start gap-1 pl-5">
					<button
						className="border-none bg-transparent p-0 text-xs text-link hover:underline"
						onClick={() => navigateToSettings(showApiConfig ? "api-config" : "provider-priority")}
						type="button">
						{showApiConfig ? "Open API Configuration" : "Open Provider Priority"}
					</button>
				</div>
			)}
		</div>
	)
}
