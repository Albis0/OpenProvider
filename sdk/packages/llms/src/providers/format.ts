import type { AgentProviderErrorDetails } from "@cline/shared";

export function extractErrorMessage(error: unknown): string {
	// Generic SDK wrappers carry no signal of their own — when present we prefer
	// the underlying cause/detail (e.g. AI SDK's AI_NoOutputGeneratedError).
	const GENERIC_WRAPPER_MESSAGES = new Set([
		"no output generated. check the stream for errors.",
	]);
	const isGenericWrapperMessage = (message: string): boolean =>
		GENERIC_WRAPPER_MESSAGES.has(message.trim().toLowerCase());

	// Pulls a human-readable message out of structured provider fields
	// (error/detail/errors/responseBody) without falling back to a top-level
	// `message`. Shared by the Error and plain-object branches.
	const extractStructuredDetail = (value: object): string | undefined => {
		const payload = value as {
			error?: { message?: string } | string;
			errors?: unknown;
			detail?: string;
			responseBody?: unknown;
		};
		if (typeof payload.error === "string" && payload.error.trim()) {
			return payload.error;
		}
		if (
			payload.error &&
			typeof payload.error === "object" &&
			typeof payload.error.message === "string" &&
			payload.error.message.trim()
		) {
			return payload.error.message;
		}
		if (typeof payload.detail === "string" && payload.detail.trim()) {
			return payload.detail;
		}
		if (Array.isArray(payload.errors)) {
			for (const nestedError of payload.errors) {
				const nested = extractStructuredMessage(nestedError);
				if (nested) {
					return nested;
				}
			}
		}
		if ("responseBody" in payload && payload.responseBody !== value) {
			const nested = extractStructuredMessage(payload.responseBody);
			if (nested) {
				return nested;
			}
		}
		return undefined;
	};

	const extractStructuredMessage = (value: unknown): string | undefined => {
		if (!value) {
			return undefined;
		}
		if (typeof value === "string") {
			try {
				return extractStructuredMessage(JSON.parse(value));
			} catch {
				return value.trim() || undefined;
			}
		}
		if (typeof value !== "object") {
			return undefined;
		}
		if (value instanceof Error) {
			const message = value.message.trim();
			const detailMessage = extractStructuredDetail(value);
			const cause = (value as { cause?: unknown }).cause;
			const causeMessage = extractStructuredMessage(cause);

			// Generic wrappers (e.g. "No output generated...") only matter as a
			// fallback — surface the underlying detail/cause instead.
			if (message && isGenericWrapperMessage(message)) {
				return detailMessage ?? causeMessage ?? undefined;
			}

			// Structured provider detail attached directly to the error
			// (responseBody/detail/error fields) is more useful than the bland
			// top-level Error message.
			if (detailMessage && detailMessage !== message) {
				return detailMessage;
			}

			// Otherwise preserve the wrapper message alongside its cause, e.g.
			// "fetch failed: SocketError: other side closed (UND_ERR_SOCKET)".
			if (causeMessage && message && causeMessage !== message) {
				const causeName =
					cause instanceof Error && cause.name && cause.name !== "Error"
						? `${cause.name}: `
						: "";
				const causeCode =
					cause && typeof cause === "object" && "code" in cause
						? (cause as { code?: unknown }).code
						: undefined;
				const codeSuffix =
					typeof causeCode === "string" && causeCode.trim()
						? ` (${causeCode})`
						: "";
				return `${message}: ${causeName}${causeMessage}${codeSuffix}`;
			}
			return causeMessage ?? (message || undefined);
		}

		const detail = extractStructuredDetail(value);
		if (detail) {
			return detail;
		}
		const payload = value as { cause?: unknown; message?: string };
		if ("cause" in payload && payload.cause !== value) {
			const nested = extractStructuredMessage(payload.cause);
			if (nested) {
				return nested;
			}
		}
		if (typeof payload.message === "string" && payload.message.trim()) {
			return payload.message;
		}
		return undefined;
	};

	const structuredMessage = extractStructuredMessage(error);
	if (structuredMessage) {
		return structuredMessage;
	}

	return String(error);
}

export function formatProviderStreamError(error: unknown): {
	error: string;
	providerError?: AgentProviderErrorDetails;
} {
	const message = extractErrorMessage(error);
	const providerError: AgentProviderErrorDetails = {};
	const visited = new Set<object>();
	let bodyRetryDelay: number | undefined;
	let transportCode: string | undefined;
	error = typeof error === "string" ? parseResponseBody(error) : error;

	// An SDK retry wrapper exposes the final HTTP error as lastError.
	while (typeof error === "object" && error !== null && !visited.has(error)) {
		visited.add(error);
		const record = error as Record<string, unknown>;
		const response = asRecord(record.response);
		providerError.statusCode ??= [
			record.statusCode,
			record.status,
			response?.status,
		].find(
			(value): value is number =>
				typeof value === "number" && Number.isInteger(value),
		);
		providerError.retryAfterMs ??=
			parseRetryAfterHeader(record.responseHeaders) ??
			parseRetryAfterHeader(response?.headers);
		for (const body of [
			parseResponseBody(record.responseBody),
			parseResponseBody(response?.data),
			asRecord(record.error),
			parseResponseBody(record.message),
		]) {
			const payload = asRecord(body?.error) ?? body;
			providerError.code ??= readErrorCode(
				payload?.code,
				payload?.status,
				payload?.type,
			);
			bodyRetryDelay ??= parseGoogleRetryInfo(body);
		}
		transportCode =
			readErrorCode(record.code, record.grpcStatus) ?? transportCode;
		error = record.lastError ?? record.cause;
	}
	providerError.retryAfterMs ??= bodyRetryDelay;
	providerError.code ??= transportCode;

	if (
		providerError.statusCode === undefined &&
		providerError.retryAfterMs === undefined &&
		providerError.code === undefined
	) {
		return { error: message };
	}
	return { error: message, providerError };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function parseResponseBody(body: unknown): Record<string, unknown> | undefined {
	if (typeof body === "string") {
		if (!body.trimStart().startsWith("{")) {
			return undefined;
		}
		try {
			body = JSON.parse(body) as unknown;
		} catch {
			return undefined;
		}
	}
	return asRecord(body);
}

function readErrorCode(...values: unknown[]): string | undefined {
	return values.find(
		(value): value is string =>
			typeof value === "string" &&
			value.toLowerCase() !== "error" &&
			/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value),
	);
}

function parseGoogleRetryInfo(
	payload: Record<string, unknown> | undefined,
): number | undefined {
	const details = asRecord(payload?.error)?.details ?? payload?.details;
	if (!Array.isArray(details)) {
		return undefined;
	}
	for (const detail of details) {
		const record = asRecord(detail);
		const value = record?.retryDelay;
		if (
			record?.["@type"] !== "type.googleapis.com/google.rpc.RetryInfo" ||
			typeof value !== "string" ||
			!/^\d+(?:\.\d{1,9})?s$/.test(value)
		) {
			continue;
		}
		const delay = Math.ceil(Number.parseFloat(value) * 1000);
		if (Number.isSafeInteger(delay)) {
			return delay;
		}
	}
	return undefined;
}

function parseRetryAfterHeader(headers: unknown): number | undefined {
	if (typeof headers !== "object" || headers === null) {
		return undefined;
	}
	const header =
		headers instanceof Headers
			? headers.get("retry-after")
			: Object.entries(headers).find(
					([name]) => name.toLowerCase() === "retry-after",
				)?.[1];
	if (typeof header !== "string") {
		return undefined;
	}
	const value = header.trim();
	const delay = /^\d+(?:\.\d+)?$/.test(value)
		? Number(value) * 1000
		: /^[a-z]{3}/i.test(value)
			? Math.max(0, Date.parse(value) - Date.now())
			: Number.NaN;
	return Number.isSafeInteger(Math.round(delay))
		? Math.round(delay)
		: undefined;
}
