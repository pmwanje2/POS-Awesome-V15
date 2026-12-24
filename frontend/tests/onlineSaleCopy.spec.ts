// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	assertOfflineDataCanBeCleared,
	db,
	getOfflineInvoices,
	getUndecidedOfflineInvoiceCount,
	initPromise,
	memory,
	syncOfflineInvoices,
} from "../src/offline/index";
import { getSyncResourceDefinitions } from "../src/offline/sync/resourceRegistry";
import { runSupportedOfflineSyncResource } from "../src/offline/sync/resourceRunner";
import { usePaymentSubmission } from "../src/posapp/composables/pos/payments/usePaymentSubmission";

vi.mock("../src/posapp/utils/stockCoordinator", () => ({
	default: { applyInvoiceConsumption: vi.fn() },
}));

const SUBMIT = "posawesome.posawesome.api.invoices.submit_invoice";
const VALIDATE = "posawesome.posawesome.api.invoices.validate_cart_items";

type Answer = { message?: unknown; status?: number; reason?: string };

/** Answers like the real frappe.call: the details of a failure are in the promise only. */
function frappeCall(answers: Record<string, Answer>) {
	return vi.fn(({ method, callback, error }: any) => {
		const answer = answers[method] || { message: {} };
		if (answer.status === undefined) {
			callback?.({ message: answer.message });
			return Promise.resolve({ message: answer.message });
		}
		error?.();
		return Promise.reject({
			status: answer.status,
			responseJSON: answer.reason
				? {
						_server_messages: JSON.stringify([
							JSON.stringify({ message: answer.reason }),
						]),
					}
				: undefined,
		});
	});
}

vi.setConfig({ testTimeout: 30_000 });

describe("the copy of a sale that is submitted online", () => {
	let show: ReturnType<typeof vi.fn>;
	let callbacks: Record<string, ReturnType<typeof vi.fn>>;

	function sell(
		answers: Record<string, Answer>,
		{
			background = 0,
			type = "Invoice",
			invoice = {},
			print = false,
			stores = {},
		} = {},
	) {
		const call = frappeCall(answers);
		vi.stubGlobal("frappe", { call, utils: { play_sound: vi.fn() } });
		const invoiceDoc = ref<any>({
			name: "DRAFT-1",
			doctype: "Sales Invoice",
			customer: "CUST-1",
			items: [{ item_code: "ITEM-1", item_name: "Item 1", qty: 1 }],
			payments: [{ mode_of_payment: "Cash", amount: 50, type: "Cash" }],
			rounded_total: 50,
			grand_total: 50,
			...invoice,
		});
		const { submitInvoice } = usePaymentSubmission({
			invoiceDoc,
			posProfile: ref({
				posa_allow_submissions_in_background_job: background,
				posa_allow_sales_order: 1,
			}),
			stockSettings: ref({}),
			invoiceType: ref(type),
			formatFloat: (value) => Number(value || 0),
			stores: { toastStore: { show }, ...stores },
			isCashback: ref(false),
			paidChange: ref(0),
			creditChange: ref(0),
			redeemedCustomerCredit: ref(0),
			customerCreditDict: ref([]),
			diff_payment: ref(0),
		} as any);
		return submitInvoice(print, callbacks);
	}

	/** What the sync of the page does every minute. */
	async function runTimer() {
		const send = vi.fn(async () => ({ acknowledged: true }));
		await runSupportedOfflineSyncResource({
			resource: getSyncResourceDefinitions().find(
				(entry) => entry.id === "invoice_outbox",
			) as any,
			posProfile: { name: "Main POS", company: "Test Company" },
			schemaVersion: "1",
			getPersistedState: async () => null,
			callOfflineSyncMethod: send,
		});
		return send;
	}

	const copies = async () => ({
		outbox: await db.table("invoice_outbox").count(),
		journal: Object.keys(localStorage).filter((key) =>
			key.startsWith("posa_invoice_intent_"),
		).length,
	});
	const NO_COPIES = { outbox: 0, journal: 0 };
	/** The till removes the copy in the background, which takes longer on a busy machine. */
	const untilNoCopies = () =>
		vi.waitFor(async () => expect(await copies()).toEqual(NO_COPIES), {
			timeout: 10_000,
		});

	beforeEach(async () => {
		await initPromise;
		if (!db.isOpen()) await db.open();
		await db.table("write_queue").clear();
		await db.table("invoice_outbox").clear();
		localStorage.clear();
		memory.offline_invoices = [];
		(window as any).serverOnline = true;
		show = vi.fn();
		callbacks = {
			onFinishNavigation: vi.fn(),
			onScheduleBackgroundCheck: vi.fn(),
			onPrint: vi.fn(),
		};
		setActivePinia(createPinia());
		vi.stubGlobal("__", (text: string) => text);
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("is removed when the server submitted the sale", async () => {
		await sell({ [SUBMIT]: { message: { name: "INV-1", docstatus: 1 } } });

		await untilNoCopies();
	});

	it("is removed when the server works on the sale in the background", async () => {
		await sell(
			{
				[SUBMIT]: {
					message: { name: "INV-1", docstatus: 0, queued: 1 },
				},
			},
			{ background: 1 },
		);

		await untilNoCopies();
		await expect(assertOfflineDataCanBeCleared()).resolves.toBeUndefined();
	});

	it.each([0, 1])(
		"is removed and never sent by itself when the server refused the sale (background job: %i)",
		async (background) => {
			await expect(
				sell(
					{
						[SUBMIT]: {
							status: 417,
							reason: "The batch has expired.",
						},
					},
					{ background },
				),
			).rejects.toThrow("The batch has expired.");

			expect(await copies()).toEqual(NO_COPIES);
			expect(getOfflineInvoices()).toEqual([]);
			expect(await runTimer()).not.toHaveBeenCalled();
			// The sale stays on the screen, so that the cashier can correct it.
			expect(callbacks.onFinishNavigation).not.toHaveBeenCalled();
		},
	);

	it.each([
		["the connection was lost", 0],
		["the application was not there", 502],
	])("becomes a waiting sale when %s", async (_, status) => {
		const result = await sell({ [SUBMIT]: { status } }, { print: true });

		expect(result).toMatchObject({ offline: true });
		expect(getOfflineInvoices()).toHaveLength(1);
		expect(await copies()).toEqual(NO_COPIES);
		expect(callbacks.onFinishNavigation).toHaveBeenCalledWith(true);
		expect(callbacks.onPrint).toHaveBeenCalledWith(
			expect.objectContaining({ customer: "CUST-1" }),
			{ offline: true },
		);
		const [message] = show.mock.lastCall!;
		expect(message.title).toContain("saved on this till");
		expect(message.detail).toContain("Do not ring it up again");
	});

	it.each([
		["the application failed", 500],
		["the server took too long", 408],
		["the server got too many requests", 429],
	])(
		"stays when %s, because the sale may be on the server",
		async (_, status) => {
			await expect(sell({ [SUBMIT]: { status } })).rejects.toBeTruthy();

			expect(await copies()).toEqual({ outbox: 1, journal: 1 });
			// The cashier can send the same sale again.
			expect(callbacks.onFinishNavigation).not.toHaveBeenCalled();
			expect(getOfflineInvoices()).toEqual([]);
		},
	);

	it("asks nothing any more when the same sale was sent again from the screen", async () => {
		const invoice = { posa_client_request_id: "sale-1" };
		await expect(
			sell({ [SUBMIT]: { status: 500 } }, { invoice }),
		).rejects.toBeTruthy();
		// The cashier waits, and the server does not know the sale.
		await db
			.table("invoice_outbox")
			.toCollection()
			.modify({ updated_at: "2026-09-04T09:15:00.000Z" });
		await syncOfflineInvoices({ automatic: true });
		expect(getUndecidedOfflineInvoiceCount()).toBe(1);

		await sell(
			{ [SUBMIT]: { message: { name: "INV-1", docstatus: 1 } } },
			{ invoice },
		);

		await untilNoCopies();
		await vi.waitFor(() => expect(getOfflineInvoices()).toEqual([]), {
			timeout: 10_000,
		});
	});

	it("takes the goods of a waiting sale off the stock of this till", async () => {
		memory.local_stock_cache = { "ITEM-1": { actual_qty: 5 } };

		await sell(
			{ [SUBMIT]: { status: 0 } },
			{ invoice: { update_stock: 1 } },
		);

		expect(memory.local_stock_cache["ITEM-1"].actual_qty).toBe(4);
	});

	it.each([
		["a return whose amounts are negative already", 1, -50],
		["a sale", 0, 50],
	])(
		"is not sent in a loop when the server wants negative amounts for %s",
		async (_, is_return, amount) => {
			vi.useFakeTimers({ toFake: ["setTimeout"] });
			try {
				const sale = sell(
					{
						[SUBMIT]: {
							status: 417,
							reason: "Row #1: Amount must be negative",
						},
					},
					{
						invoice: {
							is_return,
							payments: [{ mode_of_payment: "Cash", amount }],
						},
					},
				).catch((error) => error);
				await vi.advanceTimersByTimeAsync(3_000);

				const calls = (frappe.call as any).mock.calls;
				expect(
					calls.filter(([{ method }]: any) => method === SUBMIT),
				).toHaveLength(1);
				expect((await sale).message).toContain("must be negative");
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("is sent as the same sale later", async () => {
		await sell({ [SUBMIT]: { status: 0 } });
		const [waiting] = getOfflineInvoices();
		const call = frappeCall({ [SUBMIT]: { message: { docstatus: 1 } } });
		vi.stubGlobal("frappe", { call });

		await syncOfflineInvoices({ automatic: true });

		const sent = call.mock.calls
			.map(([request]) => request)
			.filter(({ method }) => method === SUBMIT);
		expect(sent).toHaveLength(1);
		expect(sent[0].args.invoice.posa_client_request_id).toBe(
			waiting.invoice.posa_client_request_id,
		);
		expect(getOfflineInvoices()).toEqual([]);
	});

	it("becomes a waiting sale when the connection is lost before the stock check", async () => {
		await sell(
			{ [VALIDATE]: { status: 0 } },
			{ invoice: { update_stock: 1 } },
		);

		expect(getOfflineInvoices()).toHaveLength(1);
		expect(await copies()).toEqual(NO_COPIES);
	});

	it("looks new to the other tabs when the sale is sent again after the PIN", async () => {
		const answers: Record<string, Answer> = {
			[SUBMIT]: { status: 403, reason: "This POS terminal is locked." },
		};
		const outbox = db.table("invoice_outbox");
		let sentAgainAt = "";
		const requestTerminalUnlock = vi.fn(async () => {
			await outbox.toCollection().modify({ updated_at: "2026-09-04" });
			answers[SUBMIT] = { message: { name: "INV-1", docstatus: 1 } };
			return true;
		});
		const wasSent = sell(answers, {
			stores: { employeeStore: { requestTerminalUnlock } },
		});
		const frappeCallOfTheSale = (frappe as any).call;
		(frappe as any).call = async (request: any) => {
			if (answers[SUBMIT].message) {
				const [copy] = await outbox.toArray();
				sentAgainAt = copy?.updated_at;
			}
			return frappeCallOfTheSale(request);
		};
		await wasSent;

		expect(requestTerminalUnlock).toHaveBeenCalledTimes(1);
		expect(sentAgainAt > "2026-09-05").toBe(true);
		await untilNoCopies();
	});

	it("is not made for an order, which must never become a sale", async () => {
		await expect(
			sell(
				{
					"posawesome.posawesome.api.sales_orders.submit_sales_order":
						{
							status: 0,
						},
				},
				{ type: "Order", invoice: { doctype: "Sales Order" } },
			),
		).rejects.toThrow();

		expect(await copies()).toEqual(NO_COPIES);
		expect(getOfflineInvoices()).toEqual([]);
	});

	it("of an earlier start is never sent by the timer", async () => {
		await db.table("invoice_outbox").add({
			client_request_id: "left-1",
			status: "pending",
			invoice: { posa_client_request_id: "left-1", items: [] },
			data: {},
			created_at: "2026-09-04T09:15:00.000Z",
			updated_at: "2026-09-04T09:15:00.000Z",
			next_retry_at: null,
			retry_count: 0,
		});

		expect(await runTimer()).not.toHaveBeenCalled();
	});
});
