// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { defineComponent, h } from "vue";

const offlineMocks = vi.hoisted(() => ({
	getOfflineInvoices: vi.fn(),
	deleteOfflineInvoice: vi.fn(async () => undefined),
	getPendingOfflineInvoiceCount: vi.fn(() => 0),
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
			offlineMocks.retryOfflineInvoice.mockClear();
			offlineMocks.deleteOfflineInvoice.mockClear();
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

		it("deletes the sale of the chosen row in a sorted list", async () => {
			const wrapper = await openList({
				posa_allow_delete_offline_invoice: 1,
			});
			const row = wrapper
				.findAll(".row")
				.find((entry) => entry.text().includes("Customer 13"))!;

			await row.get(".delete-btn").trigger("click");
			await flushPromises();

			expect(offlineMocks.deleteOfflineInvoice).toHaveBeenCalledWith(13);
		});
	});
});
