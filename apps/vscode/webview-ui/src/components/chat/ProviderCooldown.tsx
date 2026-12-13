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

export function ProviderCooldown({ remainingMs, label = "Rate limited" }: { remainingMs: number; label?: string }) {
	if (remainingMs <= 0) {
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
	return (
		<div className="text-xs text-description tabular-nums">
			{label} · cooldown ends in {duration}
		</div>
	)
}
