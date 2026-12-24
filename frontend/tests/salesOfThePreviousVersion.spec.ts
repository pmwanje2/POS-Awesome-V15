// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SUBMIT = "posawesome.posawesome.api.invoices.submit_invoice";
const MADE_AT = "2026-09-04T09:15:00.000Z";

/** What the previous version kept after a sync at a locked till. */
const LOCKED_ERROR = JSON.stringify({
	readyState: 4,
	status: 417,
	responseJSON: {
		exc_type: "ValidationError",
		_server_messages: JSON.stringify([
			JSON.stringify({
				message:
					"This POS terminal is locked. Verify a cashier PIN to continue.",
			}),
		]),
	},
});

/** The same after a refusal of the server. */
const REFUSED_ERROR = JSON.stringify({
	readyState: 4,
	status: 417,
	responseJSON: {
		exc_type: "ValidationError",
		_server_messages: JSON.stringify([
			JSON.stringify({ message: "The batch has expired." }),
		]),
	},
});

const minutesAgo = (minutes: number) =>
	new Date(Date.now() - minutes * 60_000).toISOString();

/** The fields were recorded from an entry that the previous version saved. */
const entryOfPreviousVersion = (changes: Record<string, unknown> = {}) => ({
	entity_type: "invoice",
	resource: "invoice",
	payload: {
		invoice: {
			customer: "CUST-1",
			posting_date: "2026-09-04",
			currency: "USD",
			grand_total: 25,
			posa_client_request_id: "sale-1",
			items: [{ item_code: "ITEM-1", item_name: "Item 1", qty: 1 }],
		},
		data: { idempotency_key: "sale-1", client_request_id: "sale-1" },
	},
	created_at: MADE_AT,
	last_attempt_at: null as string | null,
	next_attempt_at: null,
	retry_count: 0,
	status: "pending",
	idempotency_key: "invoice:sale-1",
	last_error: null as string | null,
	...changes,
});

const failedTries = (count: number, last_error = LOCKED_ERROR) => ({
	status: count < 5 ? "failed" : "dead_letter",
	retry_count: count,
	last_attempt_at: minutesAgo(1),
	last_error,
});

type Till = typeof import("../src/offline/index");

// Every test loads the page again, which takes long on a busy machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

describe("a sale that the previous version left waiting", () => {
	let till: Till;
	let call: ReturnType<typeof vi.fn>;
	const submissions = () =>
		call.mock.calls
			.filter(([request]) => request.method === SUBMIT)
			.map(([request]) => request.args.invoice);
	const row = async () =>
		(await till.db.table("write_queue").toArray())[0] as any;

	/** Loads the application again, like the reload after an update. */
	async function reload() {
		till?.db.close();
		vi.resetModules();
		till = await import("../src/offline/index");
		await till.initPromise;
		await till.db.open();
	}

	async function updateTillWith(entry: Record<string, unknown>) {
		await till.db.table("write_queue").put(entry);
		await reload();
		await till.ensureOfflineQueueReady();
	}

	beforeEach(async () => {
		await reload();
		await till.db.table("write_queue").clear();
		vi.spyOn(console, "error").mockImplementation(() => {});
		call = vi.fn(async () => ({
			message: { name: "INV-1", docstatus: 1 },
		}));
		vi.stubGlobal("frappe", { call });
	});

	afterEach(() => {
		till.db.close();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([
		["without a try", {}],
		["after one failed try", failedTries(1)],
		["after four failed tries", failedTries(4)],
		[
			"after a try at a locked till that left only a text",
			failedTries(
				1,
				"This POS terminal is locked. Verify a cashier PIN to continue.",
			),
		],
		[
			"when the update interrupted its sync",
			{ status: "syncing", last_attempt_at: minutesAgo(10) },
		],
	])("is sent once and with its own time %s", async (_name, changes) => {
		await updateTillWith(entryOfPreviousVersion(changes));

		await till.syncOfflineInvoices({ automatic: true });
		await till.syncOfflineInvoices();
		await reload();
		await till.syncOfflineInvoices();

		expect(submissions()).toEqual([
			expect.objectContaining({
				posa_client_request_id: "sale-1",
				_posa_offline_created_at: MADE_AT,
			}),
		]);
		expect((await row()).status).toBe("synced");
		expect(till.getPendingOfflineInvoiceCount()).toBe(0);
	});

	it.each([1, 4])("is not shown as refused after %i tries", async (count) => {
		await updateTillWith(entryOfPreviousVersion(failedTries(count)));

		expect(till.getPendingOfflineInvoiceCount()).toBe(1);
		expect(till.getStuckOfflineInvoiceCount()).toBe(0);
		expect(till.getUndecidedOfflineInvoiceCount()).toBe(0);
		expect(till.getOfflineInvoices()[0]).toMatchObject({
			status: "pending",
			retry_count: 0,
			last_error: null,
		});
	});

	describe.each([
		["five failed tries", failedTries(5), null],
		[
			"one refusal",
			failedTries(1, REFUSED_ERROR),
			"The batch has expired.",
		],
		[
			"one refusal that left only a text",
			failedTries(1, "The batch has expired."),
			"The batch has expired.",
		],
		[
			"five refusals",
			failedTries(5, REFUSED_ERROR),
			"The batch has expired.",
		],
	])("after %s", (_name, changes, reason) => {
		beforeEach(async () => {
			await updateTillWith(entryOfPreviousVersion(changes));
		});

		it("waits for the decision of the cashier and is never sent by itself", async () => {
			await till.syncOfflineInvoices({ automatic: true });
			await till.syncOfflineInvoices();
			await reload();
			await till.ensureOfflineQueueReady();
			await till.syncOfflineInvoices();

			expect(submissions()).toEqual([]);
			expect(till.getUndecidedOfflineInvoiceCount()).toBe(1);
			expect(till.getStuckOfflineInvoiceCount()).toBe(0);
			expect(till.getOfflineInvoices()).toEqual([
				expect.objectContaining({
					needs_decision: true,
					created_at: MADE_AT,
					last_error: reason,
				}),
			]);
		});

		it('is sent once and with its own time after "Send"', async () => {
			await till.retryOfflineInvoice(
				till.getOfflineInvoices()[0].queue_id,
			);
			await reload();
			await till.ensureOfflineQueueReady();
			await till.syncOfflineInvoices({ automatic: true });
			await till.syncOfflineInvoices();

			expect(submissions()).toEqual([
				expect.objectContaining({
					posa_client_request_id: "sale-1",
					_posa_offline_created_at: MADE_AT,
				}),
			]);
			expect((await row()).status).toBe("synced");
		});

		it('is never sent after "Already entered", but a record stays', async () => {
			await till.markOfflineInvoiceEntered(
				till.getOfflineInvoices()[0].queue_id,
			);
			await reload();
			await till.ensureOfflineQueueReady();
			await till.syncOfflineInvoices();

			expect(submissions()).toEqual([]);
			expect(till.getPendingOfflineInvoiceCount()).toBe(0);
			await expect(
				till.assertOfflineDataCanBeCleared(),
			).resolves.toBeUndefined();
			expect(
				Date.parse((await row()).entered_by_hand_at),
			).toBeGreaterThan(Date.now() - 60_000);
		});
	});

	it("gets five tries once, and not again after every reload", async () => {
		await updateTillWith(entryOfPreviousVersion(failedTries(4)));
		call.mockRejectedValue({
			status: 417,
			_server_messages: JSON.stringify(["The batch has expired."]),
		});

		await till.syncOfflineInvoices();
		await reload();
		await till.ensureOfflineQueueReady();
		expect(await row()).toMatchObject({ status: "failed", retry_count: 1 });

		for (let count = 0; count < 4; count += 1) {
			await till.syncOfflineInvoices();
		}
		await reload();
		await till.ensureOfflineQueueReady();
		expect(await row()).toMatchObject({
			status: "dead_letter",
			retry_count: 5,
			last_error: "The batch has expired.",
		});
	});

	it("is left alone while another tab is sending it", async () => {
		const sending = { status: "syncing", last_attempt_at: minutesAgo(1) };
		await updateTillWith(entryOfPreviousVersion(sending));

		await till.syncOfflineInvoices();

		expect(submissions()).toEqual([]);
		expect(await row()).toMatchObject(sending);
	});

	it("is not sent after a refusal, also not when the other tab never finishes", async () => {
		const sending = { status: "syncing", last_attempt_at: minutesAgo(1) };
		await updateTillWith(
			entryOfPreviousVersion({
				...failedTries(1, REFUSED_ERROR),
				...sending,
			}),
		);
		await till.syncOfflineInvoices();
		expect(await row()).toMatchObject(sending);
		// The cashier can decide only when no tab sends the sale any more.
		expect(till.getUndecidedOfflineInvoiceCount()).toBe(0);

		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
		await till.syncOfflineInvoices({ automatic: true });
		await till.syncOfflineInvoices();

		expect(submissions()).toEqual([]);
		expect(await row()).toMatchObject({ status: "dead_letter" });
		expect(till.getUndecidedOfflineInvoiceCount()).toBe(1);
	});

	it("is not sent again if the previous version had sent it", async () => {
		await updateTillWith(entryOfPreviousVersion({ status: "synced" }));

		await till.syncOfflineInvoices();

		expect(submissions()).toEqual([]);
		expect(till.getPendingOfflineInvoiceCount()).toBe(0);
	});
});
