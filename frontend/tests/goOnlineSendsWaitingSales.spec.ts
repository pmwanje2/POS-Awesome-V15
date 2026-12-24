// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Some modules translate their texts while they are loading.
vi.hoisted(() => {
	(globalThis as any).__ = (text: string) => text;
});

// The layout is real. Its large children are not part of these tests.
vi.mock("../src/posapp/components/Navbar.vue", () => ({
	default: {
		name: "Navbar",
		props: [
			"networkOnline",
			"serverOnline",
			"serverConnecting",
			"manualOffline",
			"pendingInvoices",
		],
		emits: ["toggle-offline", "sync-invoices"],
		render: () => null,
	},
}));
vi.mock("../src/posapp/components/pos/shell/ClosingDialog.vue", () => ({
	default: { name: "ClosingDialog", render: () => null },
}));
// The layout direction needs Vuetify and has nothing to do with the connection.
vi.mock("../src/posapp/composables/core/useRtl", () => ({
	useRtl: () => ({ rtlClasses: {} }),
}));

import {
	db,
	enqueueInvoiceOutboxEntry,
	initPromise,
	memory,
	saveOfflineInvoice,
	setManualOffline,
} from "../src/offline/index";
import Navbar from "../src/posapp/components/Navbar.vue";
import DefaultLayout from "../src/posapp/layouts/DefaultLayout.vue";
import { useEmployeeStore } from "../src/posapp/stores/employeeStore";
import { useSyncStore } from "../src/posapp/stores/syncStore";
import { useToastStore } from "../src/posapp/stores/toastStore";

const SUBMIT = "posawesome.posawesome.api.invoices.submit_invoice";

const server = { answers: true, locked: false, submitFails: false };
let call: ReturnType<typeof vi.fn>;
let wrapper: ReturnType<typeof shallowMount>;

const navbar = () => wrapper.getComponent(Navbar);
const submittedSales = () =>
	call.mock.calls.filter(([request]) => request?.method === SUBMIT);
const messages = () =>
	useToastStore().history.map((entry) => `${entry.title} ${entry.detail}`);

const enterPin = () =>
	useEmployeeStore().applyTerminalState({
		locked: false,
		active_cashier: "cashier",
	});

async function openTill({ locked = false } = {}) {
	wrapper = shallowMount(DefaultLayout, {
		global: {
			mocks: { __: (text: string) => text },
			stubs: { ConnectionBanner: false },
		},
	});
	if (!locked) enterPin();
	await until(() => expect(navbar().props("serverConnecting")).toBe(false));
}

async function toggleOffline() {
	navbar().vm.$emit("toggle-offline");
	await wrapper.vm.$nextTick();
}

function makeSale() {
	return saveOfflineInvoice({
		invoice: {
			customer: "CUST-1",
			posa_client_request_id: "sale-1",
			items: [{ item_code: "ITEM-1", item_name: "Item 1", qty: 1 }],
		},
		data: { idempotency_key: "sale-1" },
	});
}

/** The default of one second is too short for the first load on a busy machine. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const waitSomeTime = () => new Promise((resolve) => setTimeout(resolve, 200));

describe(
	"going online again after choosing Go Offline",
	{ timeout: 30_000 },
	() => {
		beforeEach(async () => {
			await initPromise;
			await db.table("write_queue").clear();
			await db.table("invoice_outbox").clear();
			localStorage.clear();
			memory.offline_invoices = [];
			setManualOffline(false);
			delete (window as any).serverOnline;
			server.answers = true;
			server.locked = false;
			server.submitFails = false;
			call = vi.fn(async (request) => {
				if (request?.method === SUBMIT && server.submitFails) {
					throw { status: 502 };
				}
				if (request?.method === SUBMIT && server.locked) {
					throw {
						status: 403,
						responseJSON: { exc_type: "TerminalLockedError" },
					};
				}
				return { message: {} };
			});
			vi.stubGlobal("frappe", {
				call,
				session: { user: "cashier" },
				boot: {},
				datetime: { nowdate: () => "2026-01-01" },
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					if (!server.answers) throw new TypeError("Failed to fetch");
					return {
						status: 200,
						ok: true,
						json: async () => ({ message: "pong" }),
					};
				}),
			);
			for (const level of ["log", "warn", "error"] as const) {
				vi.spyOn(console, level).mockImplementation(() => {});
			}
			setActivePinia(createPinia());
		});

		afterEach(() => {
			wrapper?.unmount();
			vi.useRealTimers();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		it("sends the waiting sale once, without a reload", async () => {
			await openTill();
			await toggleOffline();
			await makeSale();
			await waitSomeTime();
			expect(submittedSales()).toHaveLength(0);

			await toggleOffline();

			await until(() => expect(submittedSales()).toHaveLength(1));
			await waitSomeTime();
			expect(submittedSales()).toHaveLength(1);
			expect(submittedSales()[0][0].args.invoice).toMatchObject({
				posa_client_request_id: "sale-1",
			});
			expect(navbar().props()).toMatchObject({
				networkOnline: true,
				serverOnline: true,
				manualOffline: false,
			});
			const [row] = await db.table("write_queue").toArray();
			expect(row?.status ?? "synced").toBe("synced");
		});

		it("says what to do when sync is chosen while the till is offline by choice", async () => {
			await openTill();
			await toggleOffline();
			await makeSale();

			navbar().vm.$emit("sync-invoices");
			await waitSomeTime();

			expect(submittedSales()).toHaveLength(0);
			expect(messages().join("\n")).toContain(
				"you chose to work offline",
			);
			expect(messages().join("\n")).toContain('Choose "Go Online"');
		});

		it("says what to do when sync is chosen while the server does not answer", async () => {
			server.answers = false;
			await openTill();
			await makeSale();

			navbar().vm.$emit("sync-invoices");
			await waitSomeTime();

			expect(submittedSales()).toHaveLength(0);
			expect(messages().join("\n")).toContain("the till is offline");
			expect(messages().join("\n")).toContain(
				"Check the internet connection",
			);
		});

		it("sends the waiting sale once when the server answers again, without any click", async () => {
			// IndexedDB does not use these timers, so it keeps working.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const realtime = new Map<string, () => void>();
			(globalThis as any).frappe.realtime = {
				socket: { connected: true, connect: vi.fn() },
				on: (event: string, handler: () => void) =>
					realtime.set(event, handler),
				off: (event: string) => realtime.delete(event),
			};
			await openTill();
			server.answers = false;
			realtime.get("disconnect")?.();
			await until(() =>
				expect(navbar().props("serverOnline")).toBe(false),
			);
			await makeSale();
			await vi.advanceTimersByTimeAsync(20_000);
			expect(submittedSales()).toHaveLength(0);

			server.answers = true;
			await vi.advanceTimersByTimeAsync(60_000);

			await until(() => expect(submittedSales()).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(120_000);
			expect(submittedSales()).toHaveLength(1);
			expect(navbar().props("serverOnline")).toBe(true);
		});

		it("does not show that message when the till tries by itself", async () => {
			await openTill();
			await toggleOffline();
			await makeSale();

			await toggleOffline();
			// Otherwise a slow sync goes on during the next test.
			await until(() => expect(submittedSales()).toHaveLength(1));
			await waitSomeTime();

			expect(messages().join("\n")).not.toContain("not sent");
			expect(messages().join("\n")).not.toContain("No sales were sent");
		});

		it("sends nothing while the PIN is locked, and the waiting sale once it is entered", async () => {
			server.locked = true;
			await openTill({ locked: true });
			await makeSale();
			await toggleOffline();
			await toggleOffline();
			await until(() =>
				expect(navbar().props("serverOnline")).toBe(true),
			);
			navbar().vm.$emit("sync-invoices");
			await useSyncStore().syncPendingInvoices();
			await waitSomeTime();
			expect(submittedSales()).toHaveLength(0);
			expect(messages().join("\n")).toContain("the till is locked");
			expect(messages().join("\n")).toContain("Enter the cashier PIN");

			server.locked = false;
			enterPin();

			await until(() => expect(submittedSales()).toHaveLength(1));
			await waitSomeTime();
			expect(submittedSales()).toHaveLength(1);
			expect(navbar().props("pendingInvoices")).toBe(0);
		});

		describe("while the till stays online", () => {
			// IndexedDB does not use these timers, so it keeps working.
			const passMinutes = (minutes: number) =>
				vi.advanceTimersByTimeAsync(minutes * 60_000);

			beforeEach(async () => {
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				vi.spyOn(Math, "random").mockReturnValue(0.5);
				(globalThis as any).frappe.realtime = {
					socket: { connected: true, connect: vi.fn() },
					on: vi.fn(),
					off: vi.fn(),
				};
				await openTill();
			});

			it("sends a sale again about every minute until the application takes it", async () => {
				server.submitFails = true;
				await makeSale();

				await passMinutes(1.1);
				await until(() => expect(submittedSales()).toHaveLength(1));
				server.submitFails = false;
				await passMinutes(1);

				await until(() => expect(submittedSales()).toHaveLength(2));
				await until(() =>
					expect(navbar().props("pendingInvoices")).toBe(0),
				);
				await passMinutes(5);
				expect(submittedSales()).toHaveLength(2);
				expect(messages().join("\n")).not.toContain("pending for sync");
			});

			it("sends a sale that a reload interrupted", async () => {
				await makeSale();
				const interrupt = (minutesAgo: number) =>
					db
						.table("write_queue")
						.toCollection()
						.modify({
							status: "syncing",
							last_attempt_at: new Date(
								Date.now() - minutesAgo * 60_000,
							).toISOString(),
						});
				await interrupt(1);
				await passMinutes(2);
				// Another tab may still be sending it.
				expect(submittedSales()).toHaveLength(0);

				await interrupt(6);
				await passMinutes(1.1);

				await until(() => expect(submittedSales()).toHaveLength(1));
			});

			it("asks the server nothing while no sale is waiting", async () => {
				call.mockClear();
				await passMinutes(10);
				expect(call).not.toHaveBeenCalled();
			});

			it("asks about the copy of an online sale also while no sale is waiting", async () => {
				const lookups = () =>
					call.mock.calls.filter(([request]) =>
						request?.method?.endsWith("find_invoice_outbox_entry"),
					);
				await enqueueInvoiceOutboxEntry({
					invoice: {
						customer: "CUST-1",
						items: [],
						posa_client_request_id: "copy-1",
					},
				});
				await passMinutes(1.5);
				// This or another tab may still be sending it.
				expect(lookups()).toHaveLength(0);

				await db.table("invoice_outbox").toCollection().modify({
					updated_at: "2026-09-04T09:15:00.000Z",
				});
				await passMinutes(1.1);

				await until(() =>
					expect(messages().join("\n")).toContain(
						"1 sale needs your decision",
					),
				);
				expect(lookups()).toHaveLength(1);
				await passMinutes(5);
				expect(lookups()).toHaveLength(1);
			});

			it("sends and says nothing while the till is locked", async () => {
				useEmployeeStore().lockTerminal();
				await makeSale();
				await passMinutes(5);
				expect(submittedSales()).toHaveLength(0);
				expect(messages().join("\n")).not.toMatch(/sale|invoice/i);
			});

			it("sends and says nothing after somebody chose Go Offline", async () => {
				await toggleOffline();
				await makeSale();
				await passMinutes(5);
				expect(submittedSales()).toHaveLength(0);
				expect(messages().join("\n")).not.toMatch(/sale|invoice/i);
			});

			it("stops when the till is closed", async () => {
				await makeSale();
				wrapper.unmount();
				await passMinutes(5);
				expect(submittedSales()).toHaveLength(0);
			});

			it("says why a sync the cashier asked for sent nothing", async () => {
				server.submitFails = true;
				await makeSale();

				navbar().vm.$emit("sync-invoices");

				await until(() =>
					expect(messages().join("\n")).toContain(
						"1 sale is still waiting",
					),
				);
				expect(messages().join("\n")).toContain(
					"tries again by itself",
				);
			});
		});

		it("asks for the PIN when only the server knows that the till is locked", async () => {
			await openTill();
			await toggleOffline();
			await makeSale();
			server.locked = true;

			await toggleOffline();

			await until(() => expect(useEmployeeStore().isLocked).toBe(true));
			await waitSomeTime();
			expect(submittedSales()).toHaveLength(1);
			expect(messages().join("\n")).toContain("the till is locked");
			// This dialog is about waiting sales, not about the sale on the screen.
			expect(useEmployeeStore().invoiceUnlockPending).toBe(false);

			server.locked = false;
			enterPin();

			await until(() => expect(submittedSales()).toHaveLength(2));
			await until(() =>
				expect(navbar().props("pendingInvoices")).toBe(0),
			);
			await waitSomeTime();
			expect(submittedSales()).toHaveLength(2);
		});

		it("asks for the PIN as well when a screen started the sync", async () => {
			await openTill();
			await toggleOffline();
			await makeSale();
			server.locked = true;
			setManualOffline(false);
			(window as any).serverOnline = true;

			await useSyncStore().syncPendingInvoices();

			expect(useEmployeeStore().isLocked).toBe(true);
			expect(messages().join("\n")).toContain("the till is locked");
		});

		it("shows the warning across the screen until the sales can be sent again", async () => {
			await openTill();
			const banner = () =>
				wrapper.find('[data-test="connection-banner"]');
			expect(banner().exists()).toBe(false);

			await toggleOffline();
			await makeSale();
			await useSyncStore().updatePendingCount();
			await wrapper.vm.$nextTick();
			expect(banner().text()).toContain("OFFLINE");
			expect(banner().text()).toContain("1 sale waiting");

			await toggleOffline();
			await until(() => expect(banner().exists()).toBe(false));
			await until(() => expect(submittedSales()).toHaveLength(1));
			await waitSomeTime();
		});
	},
);
