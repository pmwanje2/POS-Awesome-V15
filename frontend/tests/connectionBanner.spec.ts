// @vitest-environment jsdom

import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ConnectionBanner from "../src/posapp/components/navbar/ConnectionBanner.vue";

const HEIGHT = "--connection-banner-height";
const ONLINE = { networkOnline: true, serverOnline: true };
const NO_SERVER = { networkOnline: true, serverOnline: false };

let wrapper: ReturnType<typeof mount>;

function mountBanner(props: Record<string, unknown>) {
	wrapper = mount(ConnectionBanner, {
		props: props as any,
		global: { stubs: { VIcon: true } },
	});
	return wrapper;
}

const banner = () => wrapper.find('[data-test="connection-banner"]');

describe("the warning across the sales screen while the till is not online", () => {
	beforeEach(() => {
		vi.stubGlobal("__", (text: string, args: unknown[] = []) =>
			text.replace(/\{(\d+)\}/g, (_match, index) =>
				String(args[Number(index)]),
			),
		);
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(
			52,
		);
	});

	afterEach(() => {
		wrapper.unmount();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it.each([
		["the server does not answer", NO_SERVER],
		["there is no network", { networkOnline: false, serverOnline: false }],
		["offline was chosen", { ...NO_SERVER, manualOffline: true }],
	])("says OFFLINE and what happens to the sales when %s", (_case, state) => {
		mountBanner({ ...state, pendingInvoices: 3 });

		expect(banner().text()).toContain("OFFLINE");
		expect(banner().text()).toContain(
			"Sales are being kept on this device and have not been sent.",
		);
		expect(banner().text()).toContain("3 sales waiting");
	});

	it.each([
		[0, "New sales will be kept on this device and not sent."],
		[1, "1 sale waiting"],
	])("is right with %i waiting sales", (pendingInvoices, text) => {
		mountBanner({ ...NO_SERVER, pendingInvoices });

		expect(banner().text()).toContain(text);
	});

	it("is read out by a screen reader as soon as it appears", async () => {
		mountBanner(ONLINE);
		await wrapper.setProps(NO_SERVER);

		expect(banner().attributes("role")).toBe("alert");
		expect(banner().text()).toContain("OFFLINE");
	});

	it("is not shown while the till is online", async () => {
		mountBanner({ ...ONLINE, pendingInvoices: 3 });
		expect(banner().exists()).toBe(false);
	});

	it("does not flash before the first connection check has finished", async () => {
		mountBanner({ ...NO_SERVER, serverConnecting: true });
		expect(banner().exists()).toBe(false);

		await wrapper.setProps({ serverConnecting: false });
		expect(banner().exists()).toBe(true);
	});

	it("stays while an offline till checks the connection again", async () => {
		mountBanner(NO_SERVER);

		await wrapper.setProps({ serverConnecting: true });

		expect(banner().exists()).toBe(true);
	});

	it("tells the sales screen its height, so that nothing is pushed off the screen", async () => {
		mountBanner(NO_SERVER);
		await wrapper.vm.$nextTick();
		const root = document.documentElement.style;
		expect(root.getPropertyValue(HEIGHT)).toBe("52px");

		await wrapper.setProps(ONLINE);
		expect(root.getPropertyValue(HEIGHT)).toBe("");
	});
});
