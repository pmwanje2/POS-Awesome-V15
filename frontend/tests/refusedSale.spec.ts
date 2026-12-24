// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	db,
	enqueueInvoiceOutboxEntry,
	getOfflineInvoices,
	getPendingOfflineInvoiceCount,
	getStuckOfflineInvoiceCount,
	initPromise,
	memory,
	retryOfflineInvoice,
	saveOfflineCashMovement,
	saveOfflineCustomer,
	saveOfflineInvoice,
	syncOfflineCashMovements,
	syncOfflineInvoices,
} from "../src/offline/index";
import { syncInvoiceOutboxResource } from "../src/offline/invoiceOutbox";
import OfflineInvoicesDialog from "../src/posapp/components/OfflineInvoices.vue";
import { useQueueMetrics } from "../src/posapp/composables/runtime/useQueueMetrics";
import { useEmployeeStore } from "../src/posapp/stores/employeeStore";
import { useSyncStore } from "../src/posapp/stores/syncStore";

const SUBMIT = "posawesome.posawesome.api.invoices.submit_invoice";
const SAVE_DRAFT = "posawesome.posawesome.api.invoices.update_invoice";
const LOCKED = "This POS terminal is locked. Verify a cashier PIN to continue.";
/** The server says it in its own language. Only the type is always the same. */
const LOCKED_ANSWER = failedCall(403, "Diese Kasse ist gesperrt.", {
	exc_type: "TerminalLockedError",
});
const REASON = "Batch B-1 of Item 1 has expired.";

/** What a failed frappe.call rejects with. */
function failedCall(
	status: number,
	message?: string,
	body: Record<string, unknown> = {},
) {
	return {
		status,
		responseJSON: message
			? {
					_server_messages: JSON.stringify([
						JSON.stringify({ message: `<b>${message}</b>` }),
					]),
					...body,
				}
			: undefined,
	};
}

/** Answers that say nothing about the sale itself. */
const SERVER_TROUBLE: Array<[string, ReturnType<typeof failedCall>]> = [
	["the application fails", failedCall(500)],
	["the database is blocked", failedCall(508)],
	["the server takes too long", failedCall(408)],
	["the server gets too many requests", failedCall(429, "Too many requests")],
];
const SIGNED_OUT: Array<[string, ReturnType<typeof failedCall>]> = [
	["nobody is signed in", failedCall(401)],
	[
		"the session has ended",
		failedCall(403, "Sitzung abgelaufen", { session_expired: 1 }),
	],
	["the session has ended (text only)", failedCall(403, "Session Expired")],
	[
		"the page has an old security token",
		failedCall(400, "Ungültige Anfrage", { exc_type: "CSRFTokenError" }),
	],
];

type Document = { name: string; docstatus: number };

/** Keeps one document per request ID, like the real server. */
function createServer() {
	const documents = new Map<string, Document>();
	const server = {
		documents,
		failure: null as ReturnType<typeof failedCall> | null,
		draftFailure: null as ReturnType<typeof failedCall> | null,
		losesDraftAnswer: false,
		call: vi.fn(async ({ method, args }: any) => {
			if (method === SUBMIT) {
				if (server.failure) throw server.failure;
				const id = args.invoice.posa_client_request_id;
				const document = documents.get(id) || {
					name: `INV-${documents.size + 1}`,
					docstatus: 0,
				};
				// A cancelled sale stays cancelled.
				if (document.docstatus !== 2) document.docstatus = 1;
				documents.set(id, document);
				return { message: document };
			}
			if (method === SAVE_DRAFT) {
				if (server.draftFailure) throw server.draftFailure;
				const id = args.data.posa_client_request_id;
				const document = documents.get(id) || {
					name: `INV-${documents.size + 1}`,
					docstatus: 0,
				};
				documents.set(id, document);
				if (server.losesDraftAnswer) throw failedCall(0);
				return { message: document };
			}
			if (server.failure) throw server.failure;
			return { message: {} };
		}),
		calls: (method: string) =>
			server.call.mock.calls.filter(
				([request]) => request.method === method,
			).length,
	};
	return server;
}

function makeSale(id = "sale-1", item: Record<string, unknown> = {}) {
	return saveOfflineInvoice({
		invoice: {
			customer: "CUST-1",
			customer_name: "Walk-In",
			currency: "USD",
			grand_total: 25,
			posa_client_request_id: id,
			items: [
				{ item_code: "ITEM-1", item_name: "Item 1", qty: 1, ...item },
			],
		},
		data: { idempotency_key: id },
	});
}

async function syncTimes(times: number, sync = syncOfflineInvoices) {
	for (let count = 0; count < times; count += 1) await sync();
}

let server: ReturnType<typeof createServer>;

describe("a waiting sale the server does not accept", () => {
	beforeEach(async () => {
		await initPromise;
		await db.table("write_queue").clear();
		await db.table("invoice_outbox").clear();
		localStorage.clear();
		memory.offline_invoices = [];
		memory.offline_cash_movements = [];
		vi.spyOn(console, "error").mockImplementation(() => {});
		setActivePinia(createPinia());
		server = createServer();
		vi.stubGlobal("frappe", { call: server.call });
		vi.stubGlobal("__", (text: string) => text);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("stays in the waiting list with the reason and the saved draft", async () => {
		await makeSale();
		server.failure = failedCall(417, REASON);

		await syncOfflineInvoices();

		expect(getPendingOfflineInvoiceCount()).toBe(1);
		expect(getOfflineInvoices()[0]).toMatchObject({
			server_draft: "INV-1",
			last_error: REASON,
		});
	});

	it("is named in a message that stays until the cashier closes it", async () => {
		await makeSale();
		server.failure = failedCall(417, REASON);
		const toastStore = { show: vi.fn() };
		const metrics = useQueueMetrics({
			getCacheUsageEstimate: async () => ({}),
			getPendingOfflineInvoiceCount,
			syncOfflineInvoices,
			toastStore,
		});

		await metrics.syncQueues();

		const [message] = toastStore.show.mock.lastCall!;
		expect(message.title).toBe(
			"Sale to Walk-In (USD 25) was not completed",
		);
		expect(message.detail).toContain(REASON);
		expect(message.detail).toContain("INV-1");
		expect(message.detail).toContain("Sync Offline Sales");
		expect(message.timeout).toBe(-1);
	});

	it("leaves the list when it was cancelled on the server, and the cashier is told", async () => {
		await makeSale();
		server.documents.set("sale-1", { name: "INV-1", docstatus: 2 });
		const toastStore = { show: vi.fn() };
		const metrics = useQueueMetrics({
			getCacheUsageEstimate: async () => ({}),
			syncOfflineInvoices,
			toastStore,
		});

		await metrics.syncQueues();

		expect(getPendingOfflineInvoiceCount()).toBe(0);
		expect(toastStore.show).toHaveBeenCalledTimes(1);
		const [message] = toastStore.show.mock.lastCall!;
		expect(message.title).toBe(
			"Sale to Walk-In (USD 25) was cancelled on the server",
		);
		expect(message.detail).toContain("INV-1");
		expect(message.detail).toContain("not entered again");
		expect(message.timeout).toBe(-1);
	});

	it("is not said to be sent again when all attempts are used up", async () => {
		await makeSale();
		server.failure = failedCall(417, REASON);
		server.draftFailure = failedCall(417, "No draft");
		const toastStore = { show: vi.fn() };
		const metrics = useQueueMetrics({
			getCacheUsageEstimate: async () => ({}),
			syncOfflineInvoices,
			toastStore,
		});

		for (let count = 0; count < 5; count += 1) {
			await metrics.syncQueues({ requested: true });
		}

		const [message] = toastStore.show.mock.lastCall!;
		expect(message.detail).toContain("no longer sent");
		expect(message.detail).toContain('"Offline Invoices"');
		expect(message.detail).toContain('"Try again"');
		expect(message.detail).not.toContain("Sync Offline Sales");
	});

	describe("after five refusals without a draft", () => {
		beforeEach(async () => {
			await makeSale();
			server.failure = failedCall(417, REASON);
			server.draftFailure = failedCall(417, "No draft");
			await syncTimes(5);
			expect(getOfflineInvoices()[0].status).toBe("dead_letter");
		});

		it("is sent once when the cashier tries again", async () => {
			const [{ queue_id }] = getOfflineInvoices();
			server.failure = null;
			await syncOfflineInvoices();
			expect(server.documents.size).toBe(0);

			await retryOfflineInvoice(queue_id);
			await syncTimes(2);

			expect([...server.documents.values()]).toEqual([
				{ name: "INV-1", docstatus: 1 },
			]);
			expect(server.calls(SUBMIT)).toBe(6);
			expect(getPendingOfflineInvoiceCount()).toBe(0);
		});

		it("keeps the reason and gets five new attempts", async () => {
			const [{ queue_id }] = getOfflineInvoices();

			await retryOfflineInvoice(queue_id);

			expect(getOfflineInvoices()[0]).toMatchObject({
				status: "pending",
				retry_count: 0,
				last_error: REASON,
			});
			await syncTimes(4);
			expect(getOfflineInvoices()[0].status).toBe("failed");
			await syncOfflineInvoices();
			expect(getOfflineInvoices()[0].status).toBe("dead_letter");
		});

		it("is not skipped silently when the cashier asks for a sync", async () => {
			const toastStore = { show: vi.fn() };
			const metrics = useQueueMetrics({
				getCacheUsageEstimate: async () => ({}),
				getPendingOfflineInvoiceCount,
				getStuckOfflineInvoiceCount,
				syncOfflineInvoices,
				toastStore,
			});

			await metrics.syncQueues({ requested: true });

			const [message] = toastStore.show.mock.lastCall!;
			expect(message.title).toBe(
				"1 sale is no longer sent automatically",
			);
			expect(message.detail).toContain('"Offline Invoices"');
			expect(message.detail).toContain('"Try again"');
			toastStore.show.mockClear();
			await metrics.syncQueues();
			expect(JSON.stringify(toastStore.show.mock.calls)).not.toContain(
				"no longer sent",
			);
		});
	});

	it("is shown and stops after five times when the server calls the request itself bad", async () => {
		await makeSale();
		server.failure = failedCall(400, REASON);
		server.draftFailure = failedCall(400, REASON);

		const result = await syncOfflineInvoices();
		expect(result.refused).toEqual([
			expect.objectContaining({ requestId: "sale-1", reason: REASON }),
		]);

		await syncTimes(6);
		expect(server.calls(SUBMIT)).toBe(5);
		expect(getStuckOfflineInvoiceCount()).toBe(1);
	});

	it.each(["syncing", "synced"])(
		"is not sent again while its status is %s",
		async (status) => {
			await makeSale();
			const [row] = await db.table("write_queue").toArray();
			await db.table("write_queue").put({ ...row, status });

			await retryOfflineInvoice(row.queue_id);

			const [after] = await db.table("write_queue").toArray();
			expect(after.status).toBe(status);
		},
	);

	it("is announced once when the cashier has to decide", async () => {
		const toastStore = { show: vi.fn() };
		let undecided = 2;
		const metrics = useQueueMetrics({
			getCacheUsageEstimate: async () => ({}),
			getUndecidedOfflineInvoiceCount: () => undecided,
			syncOfflineInvoices: async () => ({}),
			toastStore,
		});

		await metrics.syncQueues();
		const [message] = toastStore.show.mock.lastCall!;
		expect(message.title).toBe("2 sales need your decision");
		expect(message.detail).toContain('"Offline Invoices"');
		expect(message.detail).toContain('"Send"');
		expect(message.detail).toContain('"Already entered"');
		expect(message.timeout).toBe(-1);

		await metrics.syncQueues();
		expect(toastStore.show).toHaveBeenCalledTimes(1);
		await metrics.syncQueues({ requested: true });
		expect(toastStore.show).toHaveBeenCalledTimes(2);
		undecided = 3;
		await metrics.syncQueues();
		expect(toastStore.show).toHaveBeenCalledTimes(3);
	});

	it("becomes one submitted sale when it is sent again", async () => {
		await makeSale();
		server.failure = failedCall(417, REASON);
		await syncTimes(3);

		server.failure = null;
		await syncOfflineInvoices();

		expect([...server.documents.values()]).toEqual([
			{ name: "INV-1", docstatus: 1 },
		]);
		expect(server.calls(SAVE_DRAFT)).toBe(1);
		expect(getPendingOfflineInvoiceCount()).toBe(0);
	});

	it("is one sale when the answer to its draft was lost", async () => {
		await makeSale();
		server.failure = failedCall(417, REASON);
		server.losesDraftAnswer = true;
		await syncOfflineInvoices();
		server.losesDraftAnswer = false;

		await syncOfflineInvoices();
		expect(getOfflineInvoices()[0]).toMatchObject({
			server_draft: "INV-1",
			last_error: REASON,
		});

		server.failure = null;
		await syncOfflineInvoices();
		expect([...server.documents.values()]).toEqual([
			{ name: "INV-1", docstatus: 1 },
		]);
	});

	it("loses an attempt only when the cashier asks or some time has passed", async () => {
		useEmployeeStore().applyTerminalState({
			locked: false,
			active_cashier: "cashier@example.com",
		});
		await makeSale();
		server.failure = failedCall(417, REASON);
		server.draftFailure = failedCall(417, "No draft");
		const metrics = useQueueMetrics({
			getCacheUsageEstimate: async () => ({}),
			syncOfflineInvoices,
		});
		await metrics.syncQueues();
		expect(server.calls(SUBMIT)).toBe(1);

		// Opening a draft starts the sync of the store, a reconnect the other.
		await useSyncStore().syncPendingInvoices();
		await metrics.syncQueues();
		expect(server.calls(SUBMIT)).toBe(1);

		await metrics.syncQueues({ requested: true });
		expect(server.calls(SUBMIT)).toBe(2);

		await db
			.table("write_queue")
			.toCollection()
			.modify({
				last_attempt_at: new Date(
					Date.now() - 16 * 60_000,
				).toISOString(),
			});
		await useSyncStore().syncPendingInvoices();
		expect(server.calls(SUBMIT)).toBe(3);
		expect(getOfflineInvoices()[0].retry_count).toBe(3);
	});

	it("leaves the stock list ready for the next offline sale after a sync", async () => {
		memory.local_stock_cache = { "ITEM-1": { actual_qty: 5 } };
		memory.stock_cache_ready = true;
		await makeSale("sale-1", { is_stock_item: 1 });
		await syncOfflineInvoices();
		expect(getPendingOfflineInvoiceCount()).toBe(0);

		await makeSale("sale-2", { is_stock_item: 1 });

		expect(getPendingOfflineInvoiceCount()).toBe(1);
		expect(memory.stock_cache_ready).toBe(true);
	});

	describe("after five refusals with a draft on the server", () => {
		beforeEach(async () => {
			await makeSale();
			server.failure = failedCall(417, REASON);
			await syncTimes(5);
			server.failure = null;
		});

		it("is not sent by itself, also not days later", async () => {
			await db
				.table("write_queue")
				.toCollection()
				.modify({ last_attempt_at: "2026-01-01T00:00:00.000Z" });

			await syncOfflineInvoices({ automatic: true });
			await syncOfflineInvoices();

			expect(server.calls(SUBMIT)).toBe(5);
			expect(server.documents.get("sale-1")?.docstatus).toBe(0);
			expect(getStuckOfflineInvoiceCount()).toBe(1);
		});

		it("becomes one submitted sale when the cashier tries again", async () => {
			await retryOfflineInvoice(getOfflineInvoices()[0].queue_id);
			await syncTimes(2);

			expect([...server.documents.values()]).toEqual([
				{ name: "INV-1", docstatus: 1 },
			]);
			expect(server.calls(SUBMIT)).toBe(6);
			expect(getPendingOfflineInvoiceCount()).toBe(0);
		});
	});

	it.each([
		["a draft", null],
		["no draft", failedCall(417, "No draft")],
	])("must not be rung up again with %s", async (_, draftFailure) => {
		await makeSale();
		server.failure = failedCall(417, REASON);
		server.draftFailure = draftFailure;
		const toastStore = { show: vi.fn() };
		const metrics = useQueueMetrics({
			getCacheUsageEstimate: async () => ({}),
			syncOfflineInvoices,
			toastStore,
		});

		for (let count = 0; count < 5; count += 1) {
			await metrics.syncQueues({ requested: true });
			const [message] = toastStore.show.mock.lastCall!;
			expect(message.detail).toContain("Do not ring it up again");
		}
		const [message] = toastStore.show.mock.lastCall!;
		expect(message.detail).toContain("no longer sent");
	});

	it("is reported as well when the server does not take a draft either", async () => {
		await makeSale();
		server.failure = failedCall(417, REASON);
		server.draftFailure = failedCall(417, "No draft");

		const result = await syncOfflineInvoices();

		expect(result).toMatchObject({
			pending: 1,
			synced: 0,
			drafted: 0,
			refused: [{ requestId: "sale-1", draft: "", reason: REASON }],
		});
	});

	it.each([
		["the till is locked", LOCKED_ANSWER],
		["the till is locked (text only)", failedCall(403, LOCKED)],
		["the connection is lost", failedCall(0)],
		["the web server cannot reach the application", failedCall(502)],
		["a network sign-in page answers", { status: 200 } as any],
		...SERVER_TROUBLE,
		...SIGNED_OUT,
	])("uses no attempt and saves no draft while %s", async (_, failure) => {
		await makeSale();
		server.failure = failure;

		await syncTimes(6);

		const [row] = await db.table("write_queue").toArray();
		expect(row).toMatchObject({ status: "pending", retry_count: 0 });
		expect(server.calls(SAVE_DRAFT)).toBe(0);

		server.failure = null;
		await syncOfflineInvoices();
		expect(server.documents.get("sale-1")?.docstatus).toBe(1);
	});

	it("stops at the first sale when the server says that the till is locked", async () => {
		await makeSale("sale-1");
		await makeSale("sale-2");
		await makeSale("sale-3");
		server.failure = LOCKED_ANSWER;

		const result = await syncOfflineInvoices();

		expect(server.calls(SUBMIT)).toBe(1);
		expect(result).toMatchObject({ locked: true, pending: 3, synced: 0 });
		const rows = await db.table("write_queue").toArray();
		expect(rows.map((row) => [row.status, row.retry_count])).toEqual([
			["pending", 0],
			["pending", 0],
			["pending", 0],
		]);

		server.failure = null;
		await syncOfflineInvoices({ automatic: true });
		expect(server.calls(SUBMIT)).toBe(4);
		expect(getOfflineInvoices()).toHaveLength(0);
	});

	it.each(SERVER_TROUBLE)(
		"is not sent every time while %s",
		async (_, failure) => {
			await makeSale();
			server.failure = failure;
			await syncOfflineInvoices({ automatic: true });

			await syncOfflineInvoices({ automatic: true });
			expect(server.calls(SUBMIT)).toBe(1);
			await syncOfflineInvoices();
			expect(server.calls(SUBMIT)).toBe(2);

			vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
			await syncOfflineInvoices({ automatic: true });
			expect(server.calls(SUBMIT)).toBe(3);
		},
	);

	it("does not use up the attempts of a refused customer with every automatic sync", async () => {
		await saveOfflineCustomer({ args: { customer_name: "New" } });
		server.failure = failedCall(417, "The tax number is not valid");

		await syncTimes(6, () => syncOfflineInvoices({ automatic: true }));

		const [row] = await db.table("write_queue").toArray();
		expect(row).toMatchObject({ status: "failed", retry_count: 1 });
	});

	it("uses no attempt for a cash movement while the till is locked", async () => {
		await saveOfflineCashMovement({
			args: { payload: { amount: 5, client_request_id: "cash-1" } },
		});
		server.failure = failedCall(403, LOCKED);

		await syncTimes(6, syncOfflineCashMovements as any);

		const [row] = await db.table("write_queue").toArray();
		expect(row).toMatchObject({ status: "pending", retry_count: 0 });
	});

	it("uses no outbox attempt while the till is locked", async () => {
		await enqueueInvoiceOutboxEntry({
			invoice: { posa_client_request_id: "sale-1", items: [] },
		});

		await syncInvoiceOutboxResource(async () => {
			throw failedCall(403, LOCKED);
		});

		const [row] = await db.table("invoice_outbox").toArray();
		expect(row).toMatchObject({ status: "pending", retry_count: 0 });
	});

	it("is shown as saved but not completed in the open list", async () => {
		await makeSale();
		const DataTable = defineComponent({
			props: { items: { type: Array, default: () => [] } },
			setup:
				(props, { slots }) =>
				() =>
					props.items.map((item, index) =>
						h(
							"div",
							{ class: "row" },
							slots["item.status"]?.({ item, index }),
						),
					),
		});

		const wrapper = shallowMount(OfflineInvoicesDialog, {
			props: { modelValue: false, pendingCount: 1 },
			global: {
				components: { VDataTable: DataTable },
				stubs: { VDataTable: DataTable },
			},
		});
		const rows = () => wrapper.findAll(".row").map((row) => row.text());
		await wrapper.setProps({ modelValue: true });
		await nextTick();
		expect(rows()).toEqual(["Waiting"]);

		server.failure = failedCall(417, REASON);
		// The number of waiting sales stays the same after a refusal.
		await wrapper.setProps({ syncTotals: await syncOfflineInvoices() });
		await nextTick();

		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toContain("Saved, not completed");
		expect(rows()[0]).toContain(REASON);
	});
});
