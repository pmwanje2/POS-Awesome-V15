// @vitest-environment jsdom

import "fake-indexeddb/auto";

import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Some modules translate their texts while they are loading.
vi.hoisted(() => {
	(globalThis as any).__ = (text: string) => text;
});
// The layout direction needs Vuetify and has nothing to do with payments.
vi.mock("../src/posapp/composables/core/useRtl", () => ({
	useRtl: () => ({ rtlStyles: {}, rtlClasses: {} }),
}));

import { db, initPromise, saveOfflinePayment } from "../src/offline/index";
import PayView from "../src/posapp/components/pos/shell/PayView.vue";
import { useEmployeeStore } from "../src/posapp/stores/employeeStore";

const PAY = "posawesome.posawesome.api.payment_entry.process_pos_payment";

describe("waiting payments on the payments page", () => {
	let call: ReturnType<typeof vi.fn>;
	let wrapper: ReturnType<typeof mount>;
	const handlers = new Map<string, () => void>();
	const sent = () =>
		call.mock.calls.filter(([request]) => request?.method === PAY).length;
	const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
	const waitSomeTime = () =>
		new Promise((resolve) => setTimeout(resolve, 200));

	beforeEach(async () => {
		await initPromise;
		await db.table("write_queue").clear();
		setActivePinia(createPinia());
		call = vi.fn(async () => ({ message: null }));
		vi.stubGlobal("frappe", {
			call,
			session: { user: "cashier" },
			defaults: { get_default: () => undefined },
			datetime: { nowdate: () => "2026-01-01" },
		});
		for (const level of ["log", "warn", "error"] as const) {
			vi.spyOn(console, level).mockImplementation(() => {});
		}
		await saveOfflinePayment({
			args: { payload: { client_request_id: "payment-1" } },
		});
		// Only its behaviour matters here, not what it shows.
		const page: any = { ...(PayView as any), render: () => null };
		wrapper = mount(page, {
			global: {
				mocks: {
					__: (text: string) => text,
					eventBus: {
						on: (event: string, handler: () => void) =>
							handlers.set(event, handler),
						off: vi.fn(),
						emit: vi.fn(),
					},
				},
			},
		});
		await nextTick();
	});

	afterEach(() => {
		wrapper.unmount();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("are sent after the PIN, not while the till is locked", async () => {
		expect(useEmployeeStore().isLocked).toBe(true);
		handlers.get("server-online")?.();
		await waitSomeTime();
		expect(sent()).toBe(0);

		useEmployeeStore().applyTerminalState({
			locked: false,
			active_cashier: "cashier",
		});

		await until(() => expect(sent()).toBe(1));
		await waitSomeTime();
		expect(sent()).toBe(1);
	});

	it("ask for the PIN when only the server knows that the till is locked", async () => {
		const store = useEmployeeStore();
		store.applyTerminalState({ locked: false, active_cashier: "cashier" });
		await until(() => expect(sent()).toBe(1));
		call.mockImplementation(async (request: any) => {
			if (request?.method !== PAY) return { message: null };
			throw {
				status: 403,
				responseJSON: { exc_type: "TerminalLockedError" },
			};
		});
		await saveOfflinePayment({
			args: { payload: { client_request_id: "payment-2" } },
		});

		handlers.get("server-online")?.();

		await until(() => expect(store.isLocked).toBe(true));
	}, 30_000);

	it("are sent at once when the server answers again and the till is unlocked", async () => {
		useEmployeeStore().applyTerminalState({
			locked: false,
			active_cashier: "cashier",
		});
		handlers.get("server-online")?.();
		await until(() => expect(sent()).toBe(1));
	});
});
