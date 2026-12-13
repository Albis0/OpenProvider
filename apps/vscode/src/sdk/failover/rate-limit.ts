const RETRY_PREFIX = /\bretry[- ]?after[ \t]*:[ \t]*|\b(?:retry|try again)\s+(?:in|after)\s+/i
const DURATION_PART = /[ \t]*(\d+(?:\.\d+)?)[ \t]*(milliseconds?|minutes?|seconds?|hours?|days?|ms|[dhms])(?![a-z])/iy
const HEADER_SECONDS = /^\d+(?:\.\d+)?[ \t]*(?:$|[\r\n,;]|\.(?!\d))/

function unitToMilliseconds(unit: string): number {
	if (unit === "ms" || unit.startsWith("milli")) {
		return 1
	}
	switch (unit[0]) {
		case "d":
			return 86_400_000
		case "h":
			return 3_600_000
		case "m":
			return 60_000
		default:
			return 1000
	}
}

/** Reads an explicit delay from provider text when a structured retry header was unavailable. */
export function parseRetryDelay(message: string): number | undefined {
	const prefix = RETRY_PREFIX.exec(message)
	if (!prefix) {
		return undefined
	}
	const value = message.slice(prefix.index + prefix[0].length)

	// The sticky matcher consumes the adjacent units in strings such as "1h20m" and "4s 500ms".
	const parts = new RegExp(DURATION_PART)
	let milliseconds = 0
	let previousScale = Number.POSITIVE_INFINITY
	let part = parts.exec(value)
	while (part) {
		const scale = unitToMilliseconds(part[2].toLowerCase())
		if (scale >= previousScale) {
			return undefined
		}
		previousScale = scale
		milliseconds += Number(part[1]) * scale
		part = parts.exec(value)
	}

	if (!Number.isFinite(previousScale)) {
		const seconds = /^retry[- ]?after\b/i.test(prefix[0]) ? HEADER_SECONDS.exec(value) : null
		if (!seconds) {
			return undefined
		}
		milliseconds = Number.parseFloat(seconds[0]) * 1000
	}

	const rounded = Math.round(milliseconds)
	return Number.isSafeInteger(rounded) ? rounded : undefined
}
