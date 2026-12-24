// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import api from "../src/posapp/services/api";

describe("api envelope handling", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("frappe", {
			call: vi.fn(),
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("returns a timeout envelope and passes a request_id", async () => {
		(frappe.call as any).mockImplementation(() => undefined);

		const pending = api.callEnvelope(
			"pos.test.timeout",
			{},
			{ timeoutMs: 10 },
		);
		await vi.advanceTimersByTimeAsync(10);
		const result = await pending;

		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "TIMEOUT",
				retryable: true,
			},
		});
		expect(result.requestId).toEqual(expect.stringMatching(/^posa-/));
		expect(frappe.call).toHaveBeenCalledWith(
			expect.objectContaining({
				args: expect.objectContaining({ request_id: result.requestId }),
			}),
		);
	});

	it("normalizes transport errors into retryable envelopes", async () => {
		(frappe.call as any).mockImplementation(({ error }: any) => {
			error({ status: 503, statusText: "Service Unavailable" });
		});

		const result = await api.callEnvelope("pos.test.http_error");

		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "HTTP_ERROR",
				message: "Service Unavailable",
				retryable: true,
			},
		});
	});

	it("preserves a terminal lock server error as an actionable business code", async () => {
		(frappe.call as any).mockImplementation(({ error }: any) => {
			error({
				status: 403,
				statusText: "Forbidden",
				responseJSON: {
					_server_messages: JSON.stringify([
						JSON.stringify({
							message:
								"This POS terminal is locked. Verify a cashier PIN to continue.",
						}),
					]),
				},
			});
		});

		const result = await api.callEnvelope("pos.test.terminal_locked");

		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "TERMINAL_LOCKED",
				retryable: false,
			},
		});
	});

	it("normalizes business-rule responses into non-retryable envelopes", async () => {
		(frappe.call as any).mockImplementation(({ callback }: any) => {
			callback({
				message: {
					error: {
						code: "VALIDATION_ERROR",
						message: "Customer is required",
					},
				},
			});
		});

		const result = await api.callEnvelope("pos.test.business_error");

		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "VALIDATION_ERROR",
				message: "Customer is required",
				retryable: false,
			},
		});
	});

	describe("with the callbacks of the real frappe.call", () => {
		/** Frappe tells the error callback nothing about a 403, 500, 502 or 504. */
		const failWith = (request: Record<string, unknown>, detail?: unknown) =>
			(frappe.call as any).mockImplementation(({ error }: any) => {
				error(detail);
				return Promise.reject(request);
			});
		const messages = (message: string) =>
			JSON.stringify([JSON.stringify({ message })]);

		it("recognises a locked till", async () => {
			failWith({
				status: 403,
				statusText: "Forbidden",
				responseJSON: {
					_server_messages: messages(
						"This POS terminal is locked. Verify a cashier PIN to continue.",
					),
				},
			});

			await expect(api.callEnvelope("pos.test")).resolves.toMatchObject({
				error: { code: "TERMINAL_LOCKED", status: 403 },
			});
		});

		it("recognises a locked till in every language", async () => {
			failWith({
				status: 403,
				statusText: "Forbidden",
				responseJSON: {
					exc_type: "TerminalLockedError",
					_server_messages: messages("Diese Kasse ist gesperrt."),
				},
			});

			await expect(api.callEnvelope("pos.test")).resolves.toMatchObject({
				error: {
					code: "TERMINAL_LOCKED",
					message: "Diese Kasse ist gesperrt.",
				},
			});
		});

		it("gives the reason of a refusal", async () => {
			const answer = {
				exc_type: "ValidationError",
				_server_messages: messages("The batch has expired."),
			};
			failWith(
				{
					status: 417,
					statusText: "EXPECTATION FAILED",
					responseJSON: answer,
				},
				answer,
			);

			await expect(api.callEnvelope("pos.test")).resolves.toMatchObject({
				error: {
					code: "BUSINESS_RULE",
					message: "The batch has expired.",
					status: 417,
					retryable: false,
				},
			});
		});

		it.each([500, 502, 504])("keeps the status %i", async (status) => {
			failWith({ status, statusText: "error" });

			await expect(api.callEnvelope("pos.test")).resolves.toMatchObject({
				error: { code: "HTTP_ERROR", status, retryable: true },
			});
		});

		it("does not wait for the time limit when no callback comes", async () => {
			(frappe.call as any).mockImplementation(() =>
				Promise.reject({ status: 403, statusText: "Forbidden" }),
			);

			await expect(api.callEnvelope("pos.test")).resolves.toMatchObject({
				error: { code: "HTTP_ERROR", status: 403 },
			});
		});
	});
});
