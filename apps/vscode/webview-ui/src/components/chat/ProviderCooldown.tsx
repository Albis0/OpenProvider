import { formatCooldownDuration } from "@shared/provider-failover"
import { useEffect, useState } from "react"

export function useCooldownClock(deadlines: number | readonly number[] | undefined): number {
	const [now, setNow] = useState(Date.now)
	// Wake at each individual deadline, even if it falls between countdown ticks.
	// Depend on the timestamp so fresh state arrays don't restart the timer.
	const retryAt =
		typeof deadlines === "number"
			? deadlines
			: deadlines?.reduce<number | undefined>(
					(next, deadline) => (deadline > now && (next === undefined || deadline < next) ? deadline : next),
					undefined,
				)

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
	const duration = formatCooldownDuration(remainingMs)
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
