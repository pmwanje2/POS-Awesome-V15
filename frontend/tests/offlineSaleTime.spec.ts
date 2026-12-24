// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	db,
	enqueueInvoiceOutboxEntry,
	initPromise,
	memory,
	saveOfflineInvoice,
	syncOfflineInvoices,
} from "../src/offline/index";
import { syncInvoiceOutboxResource } from "../src/offline/invoiceOutbox";

const sale = () => ({
	invoice: {
		customer: "CUST-1",
		posa_client_request_id: "sale-1",
		items: [{ item_code: "ITEM-1", item_name: "Item 1", qty: 1 }],
	},
	data: { idempotency_key: "sale-1" },
});

describe("the time of a sale that is sent later", () => {
	const call = vi.fn();

	beforeEach(async () => {
		await initPromise;
		await db.table("write_queue").clear();
		await db.table("invoice_outbox").clear();
		memory.offline_invoices = [];
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubGlobal("frappe", { call });
	});

	afterEach(() => {
		call.mockReset();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("tells the server when the sale was made, also for the draft of a refused sale", async () => {
		await saveOfflineInvoice(sale());
		const [{ created_at: madeAt }] = await db
			.table("write_queue")
			.toArray();
		call.mockRejectedValueOnce({ status: 417, message: "Refused" });
		call.mockResolvedValue({ message: { name: "INV-1", docstatus: 0 } });

		await syncOfflineInvoices();
		await syncOfflineInvoices();

		const [submit, draft, secondSubmit] = call.mock.calls.map(
			([request]) => request.args,
		);
		expect(submit.invoice._posa_offline_created_at).toBe(madeAt);
		expect(draft.data._posa_offline_created_at).toBe(madeAt);
		expect(secondSubmit.invoice._posa_offline_created_at).toBe(madeAt);
	});

	it("tells the server when a sale from the outbox was made", async () => {
		await enqueueInvoiceOutboxEntry(sale());
		const [{ created_at: madeAt }] = await db
			.table("invoice_outbox")
			.toArray();
		const send = vi.fn(async (_method: string, _args?: any) => ({
			acknowledged: true,
		}));

		await syncInvoiceOutboxResource(send);

		expect(send.mock.calls[0]![1].invoice._posa_offline_created_at).toBe(
			madeAt,
		);
	});
});
