import { useEffect, useState } from "react"

export function useCooldownClock(retryAt: number | undefined): number {
	const [now, setNow] = useState(Date.now)

	useEffect(() => {
		if (retryAt === undefined) {
			return
		}
		let timer: ReturnType<typeof setTimeout> | undefined
		const tick = () => {
			const currentTime = Date.now()
			setNow(currentTime)
			const remainingMs = retryAt - currentTime
			if (remainingMs > 0) {
				timer = setTimeout(tick, Math.min(1000, remainingMs))
			}
		}
		tick()
		return () => clearTimeout(timer)
	}, [retryAt])

	return now
}

const localRetryTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" })

export function ProviderCooldown({
	retryAt,
	now,
	label = "Rate limited",
	showRetryTime = false,
}: {
	retryAt: number
	now: number
	label?: string
	showRetryTime?: boolean
}) {
	const remainingMs = retryAt - now
	const deadline = new Date(retryAt)
	if (remainingMs <= 0 || !Number.isFinite(deadline.getTime())) {
		return null
	}
	const seconds = Math.ceil(remainingMs / 1000)
	const days = Math.floor(seconds / 86_400)
	const hours = Math.floor((seconds % 86_400) / 3600)
	const minutes = Math.floor((seconds % 3600) / 60)
	const remainingSeconds = seconds % 60
	const duration = days
		? `${days}d ${hours}h`
		: hours
			? `${hours}h ${minutes}m`
			: minutes
				? `${minutes}m ${remainingSeconds}s`
				: `${remainingSeconds}s`
	const localTime = localRetryTime.format(deadline)
	return (
		<div className="text-xs text-description tabular-nums">
			<time dateTime={deadline.toISOString()} title={`Retry after ${localTime}`}>
				{label} · cooldown ends in {duration}
			</time>
			{showRetryTime && <div>Retry after {localTime}</div>}
		</div>
	)
}
