import type { ProviderFailoverNotice } from "@shared/provider-failover"
import { TriangleAlertIcon } from "lucide-react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { ProviderCooldown, useCooldownClock } from "./ProviderCooldown"

function parseNotice(text: string): ProviderFailoverNotice {
	try {
		const parsed: Partial<ProviderFailoverNotice> = JSON.parse(text)
		return {
			from: typeof parsed.from === "string" ? parsed.from : "",
			to: typeof parsed.to === "string" ? parsed.to : "",
			summary: typeof parsed.summary === "string" ? parsed.summary : text,
			unavailable: parsed.unavailable === true ? true : undefined,
			nextBackup: typeof parsed.nextBackup === "string" ? parsed.nextBackup : undefined,
		}
	} catch {
		return { from: "", to: "", summary: text }
	}
}

export function ProviderFailoverRow({ text }: { text: string }) {
	const { navigateToSettings, providerRetryAt } = useExtensionState()
	const { from, to, summary, unavailable, nextBackup } = parseNotice(text)
	const retryAt = nextBackup ? providerRetryAt?.[nextBackup] : undefined
	const now = useCooldownClock(retryAt)

	return (
		<div className="my-2 rounded-sm border-l-2 border-warning bg-quote px-3 py-2.5">
			<div className="flex items-center gap-2">
				<TriangleAlertIcon className="size-3 shrink-0 text-warning" />
				<span className="text-base font-semibold text-foreground">
					{to ? "Provider switched" : "Provider switch unavailable"}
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
					<span className="text-descriptionForeground">now answering</span>
				</div>
			)}
			{summary && <div className="mt-1.5 break-words pl-5 text-sm text-descriptionForeground">{summary}</div>}
			{unavailable && (
				<div className="mt-1.5 flex flex-col items-start gap-1 pl-5">
					{nextBackup && retryAt !== undefined && (
						<ProviderCooldown label={`Earliest fallback · ${nextBackup}`} remainingMs={retryAt - now} />
					)}
					<button
						className="border-none bg-transparent p-0 text-xs text-link hover:underline"
						onClick={() => navigateToSettings("provider-priority")}
						type="button">
						Open Provider Priority
					</button>
				</div>
			)}
		</div>
	)
}
