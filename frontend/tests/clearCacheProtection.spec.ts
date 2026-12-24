// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	clearAllCache,
	clearCacheKeepingWaitingWork,
	db,
	enqueueInvoiceOutboxEntry,
	forceClearAllCache,
	initPromise,
	memory,
	persistInvoiceIntentJournal,
	pruneOfflineStorage,
} from "../src/offline/index";
import { clearAllCaches } from "../src/utils/clearAllCaches";

const TABLES = ["write_queue", "invoice_outbox", "queue", "keyval"];

function queueRow(
	entityType: string,
	status: string,
	key: string,
	payload: Record<string, any> = {},
) {
	return {
		entity_type: entityType,
		resource: entityType,
		payload,
		created_at: "2026-01-01T00:00:00.000Z",
		last_attempt_at: null,
		next_attempt_at: null,
		retry_count: status === "dead_letter" ? 5 : 0,
		status,
		idempotency_key: key,
		last_error: null,
	};
}

function saleRow(status: string, requestId: string) {
	return queueRow("invoice", status, `invoice:${requestId}`, {
		invoice: { posa_client_request_id: requestId, items: [] },
		data: {},
	});
}

function sale(requestId: string) {
	return {
		invoice: { posa_client_request_id: requestId, items: [] },
		data: {},
	};
}

async function refusal(action: () => Promise<unknown>) {
	try {
		await action();
	} catch (error) {
		return (error as Error).message;
	}
	return "NOT REFUSED";
}

describe("clearing the browser cache keeps work the server does not have", () => {
	beforeEach(async () => {
		vi.restoreAllMocks();
		await initPromise;
		if (!db.isOpen()) await db.open();
		for (const table of TABLES) {
			await db.table(table).clear();
		}
		localStorage.clear();
		memory.offline_invoices = [];
		memory.offline_customers = [];
		memory.offline_payments = [];
		memory.offline_cash_movements = [];
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	it.each(
		["invoice", "payment", "customer", "cash_movement"].flatMap((entity) =>
			["pending", "syncing", "failed", "dead_letter"].map((status) => [
				entity,
				status,
			]),
		),
	)("refuses while a %s is %s", async (entity, status) => {
		await db
			.table("write_queue")
			.put(queueRow(entity!, status!, "keep-me"));

		await expect(forceClearAllCache()).rejects.toThrow(
			/nothing was deleted/i,
		);

		expect(await db.table("write_queue").toArray()).toEqual([
			expect.objectContaining({ idempotency_key: "keep-me", status }),
		]);
	});

	it("refuses in every clear function, not only in the menu action", async () => {
		await db.table("write_queue").put(saleRow("pending", "req-1"));
		localStorage.setItem("posa_marker", "1");
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);

		await expect(clearAllCache()).rejects.toThrow(/nothing was deleted/i);
		await expect(clearAllCaches()).rejects.toThrow(/nothing was deleted/i);

		expect(confirm).not.toHaveBeenCalled();
		expect(await db.table("write_queue").count()).toBe(1);
		expect(localStorage.getItem("posa_marker")).toBe("1");
	});

	it("tells the cashier why the keyboard shortcut did nothing", async () => {
		await db.table("write_queue").put(saleRow("pending", "req-1"));
		vi.spyOn(window, "confirm").mockReturnValue(true);
		const alert = vi.spyOn(window, "alert").mockImplementation(() => {});

		document.dispatchEvent(
			new KeyboardEvent("keydown", {
				ctrlKey: true,
				shiftKey: true,
				code: "KeyR",
			}),
		);

		await vi.waitFor(() =>
			expect(alert).toHaveBeenCalledWith(
				expect.stringMatching(/nothing was deleted/i),
			),
		);
		expect(await db.table("write_queue").count()).toBe(1);
	});

	it("says how many of each are waiting and what to do", async () => {
		await db
			.table("write_queue")
			.bulkPut([
				saleRow("pending", "req-1"),
				saleRow("failed", "req-2"),
				queueRow("payment", "pending", "payment:1"),
				queueRow("customer", "failed", "customer:1"),
				queueRow("cash_movement", "pending", "cash_movement:1"),
				queueRow("cash_movement", "syncing", "cash_movement:2"),
			]);

		const message = await refusal(forceClearAllCache);

		expect(message).toContain(
			"2 sales, 1 payment, 1 customer and 2 cash movements",
		);
		expect(message).toContain("Sync Offline Sales");
		expect(message).not.toContain("support");
	});

	it("names the page that sends waiting payments, and only when there are any", async () => {
		await db
			.table("write_queue")
			.put(queueRow("payment", "pending", "payment:1"));
		const withPayment = await refusal(forceClearAllCache);
		await db.table("write_queue").clear();
		await db.table("write_queue").put(saleRow("pending", "req-1"));
		const withoutPayment = await refusal(forceClearAllCache);

		expect(withPayment).toContain("1 payment ");
		expect(withPayment).toContain("Payments page");
		expect(withoutPayment).toContain("1 sale ");
		expect(withoutPayment).not.toContain("Payments page");
	});

	it("says how to send sales again that are no longer sent automatically", async () => {
		await db
			.table("write_queue")
			.bulkPut([
				saleRow("pending", "req-1"),
				saleRow("dead_letter", "req-2"),
			]);

		const message = await refusal(forceClearAllCache);

		expect(message).toContain("2 sales");
		expect(message).toMatch(/1 of them .*"Offline Invoices".*"Try again"/);
		expect(message).not.toContain("support");
	});

	it("sends the cashier to support for other entries that are no longer sent", async () => {
		await db.table("write_queue").put({
			...saleRow("dead_letter", "req-1"),
			entity_type: "payment",
		});

		const message = await refusal(forceClearAllCache);

		expect(message).toContain("1 payment ");
		expect(message).toContain("support");
		expect(message).not.toContain("Try again");
	});

	it("counts a sale once when it is stored in more than one place", async () => {
		await db.table("write_queue").put(saleRow("pending", "req-1"));
		await enqueueInvoiceOutboxEntry(sale("req-1"));
		persistInvoiceIntentJournal(sale("req-1"));

		const message = await refusal(forceClearAllCache);

		expect(message).toContain("1 sale ");
	});

	it("protects a sale that exists only in the outbox or only in the journal", async () => {
		await enqueueInvoiceOutboxEntry(sale("only-outbox"));
		persistInvoiceIntentJournal(sale("only-journal"));

		const message = await refusal(forceClearAllCache);

		expect(message).toContain("2 sales");
		expect(await db.table("invoice_outbox").count()).toBe(1);
	});

	it("protects sales that an older version left in the unmigrated queue", async () => {
		await db.table("queue").put({
			key: "offline_invoices",
			value: [sale("legacy-1"), sale("legacy-2")],
		});

		expect(await refusal(forceClearAllCache)).toContain("2 sales");
	});

	it("deletes nothing when the waiting work cannot be read", async () => {
		await db.table("write_queue").put(saleRow("pending", "req-1"));
		const read = vi
			.spyOn(db.table("write_queue"), "toArray")
			.mockRejectedValue(new Error("read failed"));

		const message = await refusal(forceClearAllCache);
		read.mockRestore();

		expect(message).toMatch(/nothing was deleted/i);
		expect(await db.table("write_queue").count()).toBe(1);
	});

	it("still clears when everything has reached the server", async () => {
		await db.table("write_queue").put(saleRow("synced", "req-1"));
		await enqueueInvoiceOutboxEntry(sale("req-1"));
		await db
			.table("invoice_outbox")
			.toCollection()
			.modify({ status: "acknowledged" });

		await forceClearAllCache();

		expect(await db.table("write_queue").count()).toBe(0);
		expect(await db.table("invoice_outbox").count()).toBe(0);
	});

	// Adapted from tests/offlineReliability.spec.ts in the upstream project.
	it("never prunes an old exhausted sale as disposable cache", async () => {
		const row = await enqueueInvoiceOutboxEntry(sale("old-dead"));
		await db.table("invoice_outbox").put({
			...row,
			status: "dead_letter",
			created_at: "2020-01-01T00:00:00Z",
			updated_at: "2020-01-01T00:00:00Z",
		});

		await pruneOfflineStorage();

		expect(await db.table("invoice_outbox").count()).toBe(1);
	});

	describe("Clear Cache in the menu", () => {
		const SYNC_STATE = "posa_sync_state::items";

		async function clearFromMenu() {
			const kept = await clearCacheKeepingWaitingWork();
			await clearAllCaches({
				confirmBeforeClear: false,
				skipStorage: kept ? ["indexedDB", "localStorage"] : [],
			});
			if (!db.isOpen()) await db.open();
			return kept;
		}

		beforeEach(async () => {
			await db.table("items").put({ item_code: "ITEM-1" });
			await db.table("sync_state").put({ key: SYNC_STATE });
			localStorage.setItem(SYNC_STATE, "{}");
			localStorage.setItem("posa_marker", "1");
		});

		it.each(["pending", "syncing", "failed", "dead_letter"])(
			"clears the rest and keeps a sale with the status %s",
			async (status) => {
				await db.table("write_queue").put(saleRow(status, "req-1"));
				persistInvoiceIntentJournal(sale("req-2"));
				const queue = await db.table("write_queue").toArray();

				const kept = await clearFromMenu();

				expect(await db.table("write_queue").toArray()).toEqual(queue);
				expect(
					localStorage.getItem("posa_invoice_intent_req-2"),
				).toBeTruthy();
				expect(await db.table("items").count()).toBe(0);
				// Otherwise the till would ask for changes only, not for all items.
				expect(await db.table("sync_state").count()).toBe(0);
				expect(localStorage.getItem(SYNC_STATE)).toBeNull();
				expect(kept).toContain("2 sales");
				expect(kept).toContain("They were kept.");
				expect(kept).toContain("Sync Offline Sales");
				expect(kept).not.toContain("Nothing was deleted");
			},
		);

		it("clears everything when nothing is waiting", async () => {
			await db.table("write_queue").put(saleRow("synced", "req-1"));

			expect(await clearFromMenu()).toBe("");

			expect(await db.table("write_queue").count()).toBe(0);
			expect(await db.table("items").count()).toBe(0);
			expect(localStorage.getItem("posa_marker")).toBeNull();
		});

		it("deletes nothing when the queue cannot be read", async () => {
			vi.spyOn(db, "table").mockImplementationOnce(() => {
				throw new Error("unreadable");
			});

			await expect(clearFromMenu()).rejects.toThrow(
				/nothing was deleted/i,
			);

			expect(await db.table("items").count()).toBe(1);
			expect(localStorage.getItem("posa_marker")).toBe("1");
		});
	});
});
