// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { shallowMount } from "@vue/test-utils";

vi.mock("../src/posapp/composables/core/useRtl", () => ({
	useRtl: () => ({
		isRtl: false,
		rtlStyles: {},
		rtlClasses: [],
	}),
}));

vi.mock("../src/offline/index", () => ({
	clearCacheKeepingWaitingWork: vi.fn(async () => ""),
	isOffline: vi.fn(() => false),
}));

vi.mock("../src/utils/clearAllCaches", () => ({
	clearAllCaches: vi.fn(async () => undefined),
}));

import Navbar from "../src/posapp/components/Navbar.vue";
import OfflineInvoices from "../src/posapp/components/OfflineInvoices.vue";
import StatusIndicator from "../src/posapp/components/navbar/StatusIndicator.vue";
import { useEmployeeStore } from "../src/posapp/stores/employeeStore";
import { clearCacheKeepingWaitingWork } from "../src/offline/index";
import { clearAllCaches } from "../src/utils/clearAllCaches";

describe("Navbar supervisor access", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	beforeEach(() => {
		setActivePinia(createPinia());
		window.localStorage.clear();
		vi.stubGlobal("__", (value: string) => value);
		vi.stubGlobal("frappe", {
			session: {
				user: "cashier@example.com",
				user_fullname: "Main Cashier",
			},
			boot: {
				sysdefaults: { company: "Test Co" },
				website_settings: {},
			},
			call: vi.fn(async ({ method }: { method: string }) => {
				if (method.endsWith("get_terminal_employees")) {
					return {
						message: [
							{
								user: "cashier@example.com",
								full_name: "Main Cashier",
								is_current: true,
								is_supervisor: false,
							},
						],
					};
				}
				return {
					message: {
						pos_profile: "Main POS",
						active_cashier: "cashier@example.com",
						locked: method.endsWith("lock_terminal"),
					},
				};
			}),
		});
	});

	it("shows the dashboard drawer item only for POS supervisors", async () => {
		const employeeStore = useEmployeeStore();
		employeeStore.setCurrentCashier({
			user: "cashier@example.com",
			full_name: "Main Cashier",
			is_supervisor: false,
		});

		const wrapper = shallowMount(Navbar, {
			props: {
				posProfile: { name: "Main POS" },
			},
			global: {
				mocks: {
					__: (value: string) => value,
				},
				stubs: {
					NavbarAppBar: true,
					NavbarDrawer: true,
					NavbarMenu: true,
					NotificationBell: true,
					StatusIndicator: true,
					CacheUsageMeter: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});

		await Promise.resolve();
		expect(
			(wrapper.vm as any).items.some(
				(item: any) => item.to === "/dashboard",
			),
		).toBe(false);

		employeeStore.setCurrentCashier({
			user: "cashier@example.com",
			full_name: "Main Cashier",
			is_supervisor: true,
		});
		await (wrapper.vm as any).$nextTick();

		expect(
			(wrapper.vm as any).items.some(
				(item: any) => item.to === "/dashboard",
			),
		).toBe(true);
	});

	it("shows the gift cards drawer item when gift cards are enabled on the POS profile", async () => {
		const employeeStore = useEmployeeStore();
		employeeStore.setCurrentCashier({
			user: "cashier@example.com",
			full_name: "Main Cashier",
			is_supervisor: true,
		});

		const wrapper = shallowMount(Navbar, {
			props: {
				posProfile: { name: "Main POS", posa_use_gift_cards: 1 },
			},
			global: {
				mocks: {
					__: (value: string) => value,
				},
				stubs: {
					NavbarAppBar: true,
					NavbarDrawer: true,
					NavbarMenu: true,
					NotificationBell: true,
					StatusIndicator: true,
					CacheUsageMeter: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});

		await Promise.resolve();
		expect(
			(wrapper.vm as any).items.some(
				(item: any) => item.to === "/gift-cards",
			),
		).toBe(true);
	});

	it("passes a footer settings launcher to the drawer and opens the settings panel from it", async () => {
		const employeeStore = useEmployeeStore();
		employeeStore.setCurrentCashier({
			user: "cashier@example.com",
			full_name: "Main Cashier",
			is_supervisor: true,
		});

		const wrapper = shallowMount(Navbar, {
			props: {
				posProfile: {
					name: "Main POS",
					posa_enable_customer_display: 1,
				},
				manualOffline: false,
				networkOnline: true,
				serverOnline: true,
			},
			global: {
				mocks: {
					__: (value: string) => value,
				},
				stubs: {
					NotificationBell: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});

		await Promise.resolve();
		(wrapper.vm as any).drawer = true;
		await nextTick();

		expect(
			wrapper.get('[data-test="drawer-footer-action"]').text(),
		).toContain("Settings");

		await wrapper
			.get('[data-test="drawer-footer-action"]')
			.trigger("click");
		await nextTick();

		expect((wrapper.vm as any).drawer).toBe(false);
		expect((wrapper.vm as any).settingsPanelOpen).toBe(true);
	});

	it("shows an error toast instead of a false success toast when cache clearing fails", async () => {
		const employeeStore = useEmployeeStore();
		employeeStore.setCurrentCashier({
			user: "cashier@example.com",
			full_name: "Main Cashier",
			is_supervisor: true,
		});

		(
			clearAllCaches as unknown as ReturnType<typeof vi.fn>
		).mockRejectedValueOnce(new Error("boom"));

		const wrapper = shallowMount(Navbar, {
			props: {
				posProfile: { name: "Main POS" },
			},
			global: {
				mocks: {
					__: (value: string) => value,
				},
				stubs: {
					NavbarAppBar: true,
					NavbarDrawer: true,
					NavbarMenu: true,
					NotificationBell: true,
					StatusIndicator: true,
					CacheUsageMeter: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});

		await (wrapper.vm as any).clearCache();

		const shownTitles = (wrapper.vm as any).toastStore.history.map(
			(entry: { title: string }) => entry.title,
		);
		expect(shownTitles).toContain("Failed to clear cache");
		expect(shownTitles).not.toContain("Cache cleared successfully");
	});

	it("tells the status indicator that offline was chosen and how many sales wait", () => {
		const wrapper = shallowMount(Navbar, {
			props: {
				posProfile: { name: "Main POS" },
				manualOffline: true,
				pendingInvoices: 4,
			},
			global: {
				mocks: {
					__: (value: string) => value,
					$theme: { isDark: { value: false } },
				},
			},
		});

		const indicator = wrapper.getComponent(StatusIndicator);
		expect(indicator.props()).toMatchObject({
			manualOffline: true,
			pendingInvoices: 4,
		});
	});

	it("hands the result of a sync to the list of waiting sales", () => {
		const syncTotals = { pending: 1, synced: 0, drafted: 1 };
		const wrapper = shallowMount(Navbar, {
			props: { posProfile: { name: "Main POS" }, syncTotals },
			global: {
				mocks: {
					__: (value: string) => value,
					$theme: { isDark: { value: false } },
				},
			},
		});

		expect(wrapper.getComponent(OfflineInvoices).props()).toMatchObject({
			syncTotals,
		});
	});

	it("shows the reason long enough to read when clearing is refused", async () => {
		(
			clearCacheKeepingWaitingWork as unknown as ReturnType<typeof vi.fn>
		).mockRejectedValueOnce(new Error("2 sales are waiting. Nothing was deleted."));
		vi.mocked(clearAllCaches).mockClear();
		vi.spyOn(console, "error").mockImplementation(() => {});

		const wrapper = shallowMount(Navbar, {
			props: { posProfile: { name: "Main POS" } },
			global: {
				mocks: {
					__: (value: string) => value,
					$theme: { isDark: { value: false } },
				},
			},
		});
		const toastStore = (wrapper.vm as any).toastStore;
		const show = vi.spyOn(toastStore, "show");

		await (wrapper.vm as any).clearCache();

		expect(clearAllCaches).not.toHaveBeenCalled();
		expect(show).toHaveBeenLastCalledWith(
			expect.objectContaining({
				detail: "2 sales are waiting. Nothing was deleted.",
			}),
		);
		const shown = show.mock.calls.at(-1)?.[0] as { timeout?: number };
		expect(shown.timeout).toBeGreaterThanOrEqual(10_000);
	});

	it.each([
		["keeps the stored sales and says so", "2 sales were kept.", true],
		["clears everything when nothing is waiting", "", false],
	])("%s", async (_case, kept, keepsStorage) => {
		vi.useFakeTimers();
		vi.mocked(clearCacheKeepingWaitingWork).mockResolvedValueOnce(kept);
		vi.mocked(clearAllCaches).mockClear();
		const wrapper = shallowMount(Navbar, {
			props: { posProfile: { name: "Main POS" } },
			global: {
				mocks: {
					__: (value: string) => value,
					$theme: { isDark: { value: false } },
				},
			},
		});
		const show = vi.spyOn((wrapper.vm as any).toastStore, "show");

		await (wrapper.vm as any).clearCache();
		vi.clearAllTimers();
		vi.useRealTimers();

		const [options] = vi.mocked(clearAllCaches).mock.lastCall!;
		expect(options?.skipStorage ?? []).toEqual(
			keepsStorage ? ["indexedDB", "localStorage"] : [],
		);
		const [message] = show.mock.lastCall as any[];
		expect(message.detail ?? "").toBe(kept);
		expect(message.color).toBe(keepsStorage ? "warning" : "success");
	});

	it("fails closed and marks the server lock pending when lock persistence fails", async () => {
		const employeeStore = useEmployeeStore();
		employeeStore.setTerminalEmployees([
			{
				user: "cashier@example.com",
				full_name: "Main Cashier",
			},
		]);
		employeeStore.applyTerminalState({
			active_cashier: "cashier@example.com",
			locked: false,
		});

		const wrapper = shallowMount(Navbar, {
			props: { posProfile: { name: "Main POS" } },
			global: {
				mocks: { __: (value: string) => value },
				stubs: {
					NavbarAppBar: true,
					NavbarDrawer: true,
					NavbarMenu: true,
					NotificationBell: true,
					StatusIndicator: true,
					CacheUsageMeter: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});
		await (wrapper.vm as any).fetchTerminalEmployees();
		(frappe.call as ReturnType<typeof vi.fn>).mockClear();
		(frappe.call as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			new Error("server unavailable"),
		);

		const result = await (wrapper.vm as any).lockPosScreen();

		expect(result).toBeUndefined();
		expect(employeeStore.isLocked).toBe(true);
		expect(employeeStore.terminalLockPending).toBe(true);
		expect(frappe.call).toHaveBeenLastCalledWith({
			method: "posawesome.posawesome.api.employees.lock_terminal",
			args: { pos_profile: "Main POS" },
		});
		expect((wrapper.vm as any).toastStore.history.at(-1)?.title).toContain(
			"Server lock pending",
		);
		wrapper.unmount();
	});

	it("surfaces cashier loading failures and recovers without retaining stale users", async () => {
		const employeeStore = useEmployeeStore();
		(frappe.call as ReturnType<typeof vi.fn>).mockImplementation(
			async ({ method }: { method: string }) => {
				if (method.endsWith("get_terminal_employees")) {
					throw new Error("temporary network failure");
				}
				return {
					message: {
						pos_profile: "Main POS",
						active_cashier: null,
						locked: true,
					},
				};
			},
		);

		const wrapper = shallowMount(Navbar, {
			props: { posProfile: { name: "Main POS" } },
			global: {
				mocks: { __: (value: string) => value },
				stubs: {
					NavbarAppBar: true,
					NavbarDrawer: true,
					NavbarMenu: true,
					NotificationBell: true,
					StatusIndicator: true,
					CacheUsageMeter: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});

		await vi.waitFor(() => {
			expect(employeeStore.terminalEmployeesLoadStatus).toBe("error");
		});
		expect(employeeStore.terminalEmployees).toEqual([]);
		expect(employeeStore.terminalEmployeesLoadError).toContain(
			"Unable to load cashiers",
		);
		expect(employeeStore.isLocked).toBe(true);

		(frappe.call as ReturnType<typeof vi.fn>).mockImplementation(
			async ({ method }: { method: string }) => {
				if (method.endsWith("get_terminal_employees")) {
					return {
						message: [
							{
								user: "cashier@example.com",
								full_name: "Main Cashier",
							},
						],
					};
				}
				return {
					message: {
						pos_profile: "Main POS",
						active_cashier: null,
						locked: true,
					},
				};
			},
		);

		await (wrapper.vm as any).fetchTerminalEmployees();

		expect(employeeStore.terminalEmployeesLoadStatus).toBe("ready");
		expect(
			employeeStore.terminalEmployees.map((cashier) => cashier.user),
		).toEqual(["cashier@example.com"]);
		expect(employeeStore.terminalEmployeesLoadError).toBe("");
		wrapper.unmount();
	});

	it("makes cashiers available before the terminal state request finishes", async () => {
		const employeeStore = useEmployeeStore();
		let resolveTerminalState: (value: any) => void = () => undefined;
		const terminalStateResponse = new Promise((resolve) => {
			resolveTerminalState = resolve;
		});
		(frappe.call as ReturnType<typeof vi.fn>).mockImplementation(
			async ({ method }: { method: string }) => {
				if (method.endsWith("get_terminal_employees")) {
					return {
						message: [
							{ user: "cashier@example.com", full_name: "Main Cashier" },
						],
					};
				}
				return terminalStateResponse;
			},
		);

		const wrapper = shallowMount(Navbar, {
			props: { posProfile: { name: "Main POS" } },
			global: {
				mocks: { __: (value: string) => value },
				stubs: {
					NavbarAppBar: true,
					NavbarDrawer: true,
					NavbarMenu: true,
					NotificationBell: true,
					StatusIndicator: true,
					CacheUsageMeter: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});

		await vi.waitFor(() => {
			expect(employeeStore.terminalEmployeesLoadStatus).toBe("ready");
		});
		expect(employeeStore.terminalStateLoaded).toBe(false);
		expect(employeeStore.terminalEmployees[0]?.user).toBe("cashier@example.com");

		resolveTerminalState({
			message: {
				pos_profile: "Main POS",
				active_cashier: null,
				locked: true,
			},
		});
		await vi.waitFor(() => expect(employeeStore.terminalStateLoaded).toBe(true));
		wrapper.unmount();
	});

	it("turns never-settling cashier requests into a recoverable load error", async () => {
		vi.useFakeTimers();
		const employeeStore = useEmployeeStore();
		(frappe.call as ReturnType<typeof vi.fn>).mockImplementation(
			() => new Promise(() => undefined),
		);

		const wrapper = shallowMount(Navbar, {
			props: { posProfile: { name: "Main POS" } },
			global: {
				mocks: { __: (value: string) => value },
				stubs: {
					NavbarAppBar: true,
					NavbarDrawer: true,
					NavbarMenu: true,
					NotificationBell: true,
					StatusIndicator: true,
					CacheUsageMeter: true,
					AboutDialog: true,
					EmployeeSwitchDialog: true,
					OfflineInvoicesDialog: true,
					ServerUsageGadget: true,
					DatabaseUsageGadget: true,
					VDialog: true,
					VCard: true,
					VCardTitle: true,
					VCardText: true,
					VSnackbar: true,
					VBtn: true,
					VProgressCircular: true,
				},
			},
		});

		expect(employeeStore.terminalEmployeesLoadStatus).toBe("loading");
		await vi.advanceTimersByTimeAsync(20_000);
		await nextTick();

		expect(employeeStore.terminalEmployeesLoadStatus).toBe("error");
		expect(employeeStore.terminalEmployeesLoadError).toContain(
			"server took too long",
		);
		expect(employeeStore.isLocked).toBe(true);
		wrapper.unmount();
		vi.useRealTimers();
	});
});
