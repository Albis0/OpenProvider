import { describe, expect, it } from "vitest";
import {
	ClineNotSubscribedError,
	ClineOrgIndividualInferenceSubscriptionError,
	ClinePassLimitError,
	getClineNotSubscribedMessage,
	getClineOrgIndividualInferenceSubscriptionMessage,
	isClineNotSubscribedMessage,
	isClineOrgIndividualInferenceSubscriptionMessage,
	isClinePassLimitMessage,
} from "./errors";
import { extractErrorMessage, formatProviderStreamError } from "./format";

describe("extractErrorMessage", () => {
	it("extracts structured provider errors without fallback branches", () => {
		expect(
			extractErrorMessage({
				statusCode: 400,
				responseBody: {
					error: {
						message: "Bad request detail",
					},
				},
				message: "Bad Request",
			}),
		).toBe("Bad request detail");

		expect(
			extractErrorMessage({
				cause: new Error("Nested failure"),
			}),
		).toBe("Nested failure");

		expect(extractErrorMessage(new Error("Plain failure"))).toBe(
			"Plain failure",
		);
	});

	it("preserves native transport error wrappers and cause metadata", () => {
		const socketError = Object.assign(new Error("other side closed"), {
			name: "SocketError",
			code: "UND_ERR_SOCKET",
		});

		expect(
			extractErrorMessage(
				new TypeError("fetch failed", { cause: socketError }),
			),
		).toBe("fetch failed: SocketError: other side closed (UND_ERR_SOCKET)");
	});

	it("prefers nested stream error details over generic wrapper messages", () => {
		expect(
			extractErrorMessage({
				message: "Stream error occurred",
				errors: [
					{
						responseBody: JSON.stringify({
							error: { message: "Missing upstream API key" },
						}),
					},
				],
			}),
		).toBe("Missing upstream API key");
	});
});

describe("formatProviderStreamError", () => {
	const retryBody = (retryDelay: string) => ({
		error: {
			message: "Quota exhausted",
			details: [
				{
					"@type": "type.googleapis.com/google.rpc.RetryInfo",
					retryDelay,
				},
			],
		},
	});

	it("retains the status and Retry-After from a wrapped HTTP response", () => {
		const error = new Error("Request failed", {
			cause: {
				status: "failed",
				response: {
					status: 429,
					headers: new Headers({
						"Retry-After": "15",
						"Set-Cookie": "ignored",
					}),
				},
			},
		});

		expect(formatProviderStreamError(error)).toEqual({
			error: "Request failed",
			providerError: { statusCode: 429, retryAfterMs: 15_000 },
		});
	});

	it.each([
		["12.250000001s", 12_251],
		["0s", 0],
		["-1s", undefined],
		["25ms", undefined],
	])("reads a Google RetryInfo duration of %s", (value, retryAfterMs) => {
		const error = {
			statusCode: 429,
			responseBody: JSON.stringify(retryBody(value)),
		};

		expect(formatProviderStreamError(error)).toEqual({
			error: "Quota exhausted",
			providerError: { statusCode: 429, retryAfterMs },
		});
	});

	it("uses the HTTP retry header before the body delay across error wrappers", () => {
		const error = {
			responseBody: retryBody("8s"),
			cause: {
				response: { status: 429, headers: { "RETRY-AFTER": "20" } },
			},
		};

		expect(formatProviderStreamError(error).providerError).toEqual({
			statusCode: 429,
			retryAfterMs: 20_000,
		});
	});

	it("prefers a provider's error code over the transport wrapper's code", () => {
		const error = {
			code: "ERR_BAD_REQUEST",
			cause: {
				responseBody: JSON.stringify({
					error: { message: "Request rejected", code: "rate_limit_exceeded" },
				}),
			},
		};
		expect(formatProviderStreamError(error)).toEqual({
			error: "Request rejected",
			providerError: { code: "rate_limit_exceeded" },
		});
	});

	it("reads the error type from a structured stream failure without an HTTP status", () => {
		const body = JSON.stringify({
			error: { message: "Service busy", type: "overloaded_error" },
		});
		expect(formatProviderStreamError(body)).toEqual({
			error: "Service busy",
			providerError: { code: "overloaded_error" },
		});
		expect(formatProviderStreamError(new Error(body)).providerError).toEqual({
			code: "overloaded_error",
		});
	});
});

describe("ClineNotSubscribedError", () => {
	it("uses the user-facing subscription message", () => {
		expect(new ClineNotSubscribedError("cline-pass").message).toBe(
			getClineNotSubscribedMessage(),
		);
	});

	it("detects the ClinePass required-plan message", () => {
		expect(
			isClineNotSubscribedMessage(
				JSON.stringify({
					error: {
						message: "the user is not subscribed to required model plan",
					},
				}),
			),
		).toBe(true);
		expect(isClineNotSubscribedMessage("different forbidden error")).toBe(
			false,
		);
	});

	it("detects the formatted ClinePass subscription message regardless of URL", () => {
		expect(
			isClineNotSubscribedMessage(
				"No access to ClinePass subscription models yet. Subscribe to ClinePass, the low cost open weights model coding plan: https://staging-app.cline.bot/promo?code=CLI-8OFF&personal=true",
			),
		).toBe(true);
	});
});

describe("ClineOrgIndividualInferenceSubscriptionError", () => {
	it("uses the user-facing organization account message", () => {
		expect(
			new ClineOrgIndividualInferenceSubscriptionError("cline").message,
		).toBe(getClineOrgIndividualInferenceSubscriptionMessage());
	});

	it("detects the organization individual-subscription entitlement message", () => {
		expect(
			isClineOrgIndividualInferenceSubscriptionMessage(
				JSON.stringify({
					error: {
						code: "ENTITLEMENT_ERROR",
						message:
							"organization accounts cannot use individual model inference subscriptions",
					},
				}),
			),
		).toBe(true);
		expect(
			isClineOrgIndividualInferenceSubscriptionMessage(
				"the user is not subscribed to required model plan",
			),
		).toBe(false);
	});
});

describe("ClinePassLimitError", () => {
	it("preserves the dynamic backend limit message", () => {
		const message =
			"You have reached your weekly Clinepass limit. The limit resets in 7d, please try again later.";
		expect(new ClinePassLimitError(message, "cline-pass").message).toBe(
			message,
		);
	});

	it("detects ClinePass period limit messages with variable period and reset", () => {
		expect(
			isClinePassLimitMessage(
				"You have reached your weekly Clinepass limit. The limit resets in 7d, please try again later.",
			),
		).toBe(true);
		expect(
			isClinePassLimitMessage(
				"You have reached your monthly Clinepass limit. The limit resets in 12h, please try again later.",
			),
		).toBe(true);
		expect(
			isClinePassLimitMessage(
				`You have reached your\t-\tClinepass limit.The limit resets in\t${"\t".repeat(10_000)}`,
			),
		).toBe(false);
		expect(
			isClinePassLimitMessage(
				"the user is not subscribed to required model plan",
			),
		).toBe(false);
	});
});
