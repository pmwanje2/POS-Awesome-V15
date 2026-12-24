// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	db,
	enqueueInvoiceOutboxEntry,
	getOfflineInvoices,
	getUndecidedOfflineInvoiceCount,
	initPromise,
	memory,
	persistInvoiceIntentJournal,
	retryOfflineInvoice,
	saveOfflineInvoice,
	setInvoiceOutboxMode,
	syncOfflineInvoices,
} from "../src/offline/index";
import * as database from "../src/offline/db";

const SUBMIT = "posawesome.posawesome.api.invoices.submit_invoice";
const FIND =
	"posawesome.posawesome.api.offline_sync.invoices.find_invoice_outbox_entry";
const MADE_AT = "2026-09-04T09:15:00.000Z";

const sale = (changes: Record<string, unknown> = {}) => ({
	invoice: {
		doctype: "Sales Invoice",
		customer: "CUST-1",
		pos_profile: "Main POS",
		grand_total: 25,
		posa_client_request_id: "sale-1",
		items: [{ item_code: "ITEM-1", item_name: "Item 1", qty: 1 }],
		...changes,
	},
	data: { idempotency_key: "sale-1" },
});

describe("a copy of an online sale that an earlier start left behind", () => {
	let onServer: Record<string, unknown> | null;
	let failure: Record<string, unknown> | null;
	let call: ReturnType<typeof vi.fn>;
	const calls = (method: string) =>
		call.mock.calls
			.map(([request]) => request)
			.filter((request) => request.method === method);

	async function leaveCopy(entry = sale(), changes = {}) {
		const row = await enqueueInvoiceOutboxEntry(entry);
		await db.table("invoice_outbox").put({
			...row,
			created_at: MADE_AT,
			updated_at: MADE_AT,
			...changes,
		});
	}

	beforeEach(async () => {
		await initPromise;
		await db.table("write_queue").clear();
		await db.table("invoice_outbox").clear();
		localStorage.clear();
		memory.offline_invoices = [];
		setInvoiceOutboxMode("off");
		(window as any).serverOnline = true;
		onServer = null;
		failure = null;
		call = vi.fn(async ({ method }: any) => {
			if (failure) throw failure;
			return {
				message:
					method === FIND ? { invoice: onServer } : { docstatus: 1 },
			};
		});
		vi.stubGlobal("frappe", { call });
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		setInvoiceOutboxMode("off");
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("is removed when the server has submitted the sale", async () => {
		await leaveCopy();
		onServer = { name: "INV-1", docstatus: 1 };

		await syncOfflineInvoices({ automatic: true });

		expect(calls(FIND)[0].args).toEqual({
			client_request_id: "sale-1",
			pos_profile: "Main POS",
		});
		expect(await db.table("invoice_outbox").count()).toBe(0);
		expect(getOfflineInvoices()).toEqual([]);
	});

	it("is named when somebody cancelled the sale on the server", async () => {
		await leaveCopy();
		onServer = { name: "INV-1", docstatus: 2 };

		const result = await syncOfflineInvoices({ automatic: true });

		expect(result.refused).toEqual([
			expect.objectContaining({
				requestId: "sale-1",
				cancelledInvoice: "INV-1",
			}),
		]);
		expect(await db.table("invoice_outbox").count()).toBe(0);
		expect(getOfflineInvoices()).toEqual([]);
	});

	it.each(["pending", "retrying", "syncing", "dead_letter"])(
		"is shown to the cashier and not sent when the server does not have the sale (%s)",
		async (status) => {
			await leaveCopy(sale(), { status });

			await syncOfflineInvoices({ automatic: true });
			await syncOfflineInvoices();

			expect(calls(SUBMIT)).toEqual([]);
			expect(getUndecidedOfflineInvoiceCount()).toBe(1);
			expect(getOfflineInvoices()[0]).toMatchObject({
				needs_decision: true,
				created_at: MADE_AT,
				invoice: { grand_total: 25 },
			});
			expect(await db.table("invoice_outbox").count()).toBe(0);
		},
	);

	it('is sent with its own time after "Send"', async () => {
		await leaveCopy();
		await syncOfflineInvoices();

		await retryOfflineInvoice(getOfflineInvoices()[0].queue_id);
		await syncOfflineInvoices();

		expect(calls(SUBMIT).map(({ args }) => args.invoice)).toEqual([
			expect.objectContaining({
				posa_client_request_id: "sale-1",
				_posa_offline_created_at: MADE_AT,
			}),
		]);
		expect(getOfflineInvoices()).toEqual([]);
	});

	it("names the draft that the server has", async () => {
		await leaveCopy();
		onServer = { name: "INV-1", docstatus: 0 };

		await syncOfflineInvoices();

		expect(getOfflineInvoices()[0]).toMatchObject({
			needs_decision: true,
			server_draft: "INV-1",
		});
	});

	it("is looked up again later when the server does not answer", async () => {
		await leaveCopy();
		failure = { status: 502 };
		await syncOfflineInvoices();
		expect(await db.table("invoice_outbox").count()).toBe(1);
		expect(getOfflineInvoices()).toEqual([]);

		failure = null;
		onServer = { name: "INV-1", docstatus: 1 };
		await syncOfflineInvoices();
		expect(await db.table("invoice_outbox").count()).toBe(0);
	});

	it("asks for the PIN and sends nothing when the till is locked", async () => {
		await leaveCopy();
		await saveOfflineInvoice(sale({ posa_client_request_id: "sale-2" }));
		failure = {
			status: 403,
			responseJSON: { exc_type: "TerminalLockedError" },
		};

		const result = await syncOfflineInvoices();

		expect(result).toMatchObject({ locked: true, pending: 1, synced: 0 });
		expect(calls(FIND)).toHaveLength(1);
		expect(calls(SUBMIT)).toEqual([]);
		expect(await db.table("invoice_outbox").count()).toBe(1);
	});

	it("is shown when the server refuses the question", async () => {
		await leaveCopy();
		failure = { status: 403, statusText: "Forbidden" };

		await syncOfflineInvoices();

		expect(getUndecidedOfflineInvoiceCount()).toBe(1);
	});

	it("is left alone while this or another tab may still be sending the sale", async () => {
		await leaveCopy(sale(), { updated_at: new Date().toISOString() });

		await syncOfflineInvoices();
		expect(call).not.toHaveBeenCalled();
		expect(await db.table("invoice_outbox").count()).toBe(1);

		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
		await syncOfflineInvoices();
		expect(calls(FIND)).toHaveLength(1);
	});

	it("keeps its own time when the page is loaded again", async () => {
		persistInvoiceIntentJournal(sale());
		await leaveCopy();
		// The page was closed before this one was in the database.
		persistInvoiceIntentJournal(sale({ posa_client_request_id: "sale-2" }));

		// The page registers this for its start.
		let recoverCopies = async () => {};
		vi.resetModules();
		vi.doMock("../src/offline/db", () => ({
			...database,
			registerPostHydrationTask: (task: typeof recoverCopies) => {
				recoverCopies = task;
			},
		}));
		await import("../src/offline/invoiceOutbox");
		vi.doUnmock("../src/offline/db");
		await recoverCopies();

		expect(
			await db.table("invoice_outbox").orderBy("outbox_id").toArray(),
		).toEqual([
			expect.objectContaining({
				client_request_id: "sale-1",
				updated_at: MADE_AT,
			}),
			expect.objectContaining({ client_request_id: "sale-2" }),
		]);
	});

	it("does not touch entries of the outbox modes", async () => {
		setInvoiceOutboxMode("dual_write");
		await leaveCopy();

		await syncOfflineInvoices();

		expect(calls(FIND)).toEqual([]);
		expect(await db.table("invoice_outbox").count()).toBe(1);
	});
});
