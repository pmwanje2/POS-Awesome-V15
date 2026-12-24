// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { defineComponent, h } from "vue";

const offlineMocks = vi.hoisted(() => ({
	getOfflineInvoices: vi.fn(),
	getPendingOfflineInvoiceCount: vi.fn(() => 0),
	markOfflineInvoiceEntered: vi.fn(async () => undefined),
	retryOfflineInvoice: vi.fn(async () => true),
}));

vi.mock("../src/offline/index", () => offlineMocks);

import OfflineInvoicesDialog from "../src/posapp/components/OfflineInvoices.vue";

describe("OfflineInvoicesDialog queue refresh", () => {
	beforeEach(() => {
		offlineMocks.getOfflineInvoices.mockReset();
		vi.stubGlobal("__", (value: string) => value);
		(window as any).get_currency_symbol = () => "Rs";
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		delete (window as any).get_currency_symbol;
	});

	it("reloads the visible list when the shared pending count changes after sync", async () => {
		offlineMocks.getOfflineInvoices
			.mockReturnValueOnce([
				{
					invoice: {
						customer: "Walk-In",
						posting_date: "2026-09-04",
						grand_total: 270,
					},
				},
			])
			.mockReturnValueOnce([]);

		const wrapper = shallowMount(OfflineInvoicesDialog, {
			props: {
				modelValue: false,
				pendingCount: 1,
			},
		});

		await wrapper.setProps({ modelValue: true });
		expect(offlineMocks.getOfflineInvoices).toHaveBeenCalledTimes(1);

		await wrapper.setProps({ pendingCount: 0 });
		expect(offlineMocks.getOfflineInvoices).toHaveBeenCalledTimes(2);
	});

	describe("a sale that is no longer sent automatically", () => {
		const sale = (queue_id: number, status: string, last_error = "") => ({
			queue_id,
			status,
			last_error,
			invoice: {
				customer: `Customer ${queue_id}`,
				posting_date: "2026-09-04",
				grand_total: 270,
			},
		});

		const DataTable = defineComponent({
			props: { items: { type: Array, default: () => [] } },
			setup:
				(props, { slots }) =>
				() =>
					// Vuetify passes the place in the sorted table as the index.
					[...props.items]
						.reverse()
						.map((item, index) =>
							h("div", { class: "row" }, [
								slots["item.customer"]?.({ item, index }),
								slots["item.actions"]?.({ item, index }),
							]),
						),
		});

		async function openList(posProfile = {}, listeners = {}) {
			const wrapper = shallowMount(OfflineInvoicesDialog, {
				props: { modelValue: false, posProfile, ...listeners },
				global: {
					components: { VDataTable: DataTable },
					stubs: { VDataTable: DataTable },
				},
			});
			await wrapper.setProps({ modelValue: true });
			return wrapper;
		}

		beforeEach(() => {
			offlineMocks.markOfflineInvoiceEntered.mockClear();
			offlineMocks.retryOfflineInvoice.mockClear();
			offlineMocks.getOfflineInvoices.mockReturnValue([
				sale(11, "pending"),
				sale(12, "dead_letter", "The batch has expired."),
				sale(13, "pending"),
			]);
		});

		it("is shown separately with the reason", async () => {
			const wrapper = await openList();

			const stuck = wrapper.findAll('[data-test="stuck-sale"]');
			expect(stuck).toHaveLength(1);
			expect(stuck[0]!.text()).toContain("Customer 12");
			expect(stuck[0]!.text()).toContain("The batch has expired.");
			const rows = wrapper.findAll(".row").map((row) => row.text());
			expect(rows).toHaveLength(2);
			expect(rows.join()).not.toContain("Customer 12");
		});

		it("is sent again with one click", async () => {
			const onSyncAll = vi.fn();
			const wrapper = await openList({}, { onSyncAll });

			await wrapper.get('[data-test="try-again"]').trigger("click");
			await flushPromises();

			expect(offlineMocks.retryOfflineInvoice).toHaveBeenCalledWith(12);
			expect(onSyncAll).toHaveBeenCalledTimes(1);
		});

		it("shows no such list when every sale is still sent", async () => {
			offlineMocks.getOfflineInvoices.mockReturnValue([
				sale(11, "pending"),
			]);

			const wrapper = await openList();

			expect(wrapper.find('[data-test="stuck-sale"]').exists()).toBe(
				false,
			);
			expect(wrapper.find('[data-test="try-again"]').exists()).toBe(
				false,
			);
		});

		it("cannot be deleted, and neither can a waiting sale", async () => {
			const wrapper = await openList({
				posa_allow_delete_offline_invoice: 1,
			});

			expect(wrapper.findAll(".row")).toHaveLength(2);
			expect(wrapper.findAll('[data-test="stuck-sale"]')).toHaveLength(1);
			expect(wrapper.findAll(".delete-btn")).toHaveLength(0);
		});

		it.each([
			[1, true],
			[0, false],
		])(
			"can be closed as entered by hand only with the right to delete (%i)",
			async (right, shown) => {
				const wrapper = await openList({
					posa_allow_delete_offline_invoice: right,
				});

				expect(
					wrapper.find('[data-test="already-entered"]').exists(),
				).toBe(shown);
			},
		);

		describe("because the cashier has to decide", () => {
			const CREATED_AT = "2026-09-04T09:15:00.000Z";
			const undecided = (invoice = {}) => ({
				...sale(14, "dead_letter"),
				needs_decision: true,
				created_at: CREATED_AT,
				invoice: {
					...sale(14, "dead_letter").invoice,
					items: [
						{ item_code: "ITEM-1", item_name: "Item 1", qty: 2 },
						{ item_code: "ITEM-2", item_name: "", qty: 1 },
					],
					...invoice,
				},
			});

			beforeEach(() => {
				offlineMocks.getOfflineInvoices.mockReturnValue([undecided()]);
			});

			it("is shown with time, amount and items", async () => {
				const wrapper = await openList();

				const text = wrapper.get('[data-test="undecided-sale"]').text();
				expect(text).toContain("Customer 14");
				expect(text).toContain(new Date(CREATED_AT).toLocaleString());
				expect(text).toContain("270");
				expect(text).toContain("2 x Item 1, 1 x ITEM-2");
				expect(wrapper.find('[data-test="stuck-sale"]').exists()).toBe(
					false,
				);
				expect(wrapper.findAll(".row")).toHaveLength(0);
			});

			it('is sent after "Send"', async () => {
				const onSyncAll = vi.fn();
				const wrapper = await openList({}, { onSyncAll });

				await wrapper.get('[data-test="send"]').trigger("click");
				await flushPromises();

				expect(offlineMocks.retryOfflineInvoice).toHaveBeenCalledWith(
					14,
				);
				expect(onSyncAll).toHaveBeenCalledTimes(1);
			});

			it('is taken off the list after "Already entered" and a second question', async () => {
				const onDeleted = vi.fn();
				const wrapper = await openList({}, { onDeleted });

				await wrapper
					.get('[data-test="already-entered"]')
					.trigger("click");
				await flushPromises();
				expect(
					offlineMocks.markOfflineInvoiceEntered,
				).not.toHaveBeenCalled();

				await wrapper.get('[data-test="back"]').trigger("click");
				expect(
					wrapper.find('[data-test="confirm-entered"]').exists(),
				).toBe(false);

				await wrapper
					.get('[data-test="already-entered"]')
					.trigger("click");
				await wrapper
					.get('[data-test="confirm-entered"]')
					.trigger("click");
				await flushPromises();
				expect(
					offlineMocks.markOfflineInvoiceEntered,
				).toHaveBeenCalledWith(14);
				expect(offlineMocks.retryOfflineInvoice).not.toHaveBeenCalled();
				expect(onDeleted).toHaveBeenCalledTimes(1);
			});

			it("cannot be sent when it is an order", async () => {
				offlineMocks.getOfflineInvoices.mockReturnValue([
					undecided({ doctype: "Sales Order" }),
				]);

				const wrapper = await openList();

				expect(
					wrapper.get('[data-test="undecided-sale"]').text(),
				).toContain("Sales Order");
				expect(wrapper.find('[data-test="send"]').exists()).toBe(false);
				expect(
					wrapper.find('[data-test="already-entered"]').exists(),
				).toBe(true);
			});
		});
	});
});
