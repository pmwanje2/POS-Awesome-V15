// @vitest-environment jsdom

import { defineComponent, h, ref } from "vue";
import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import StatusIndicator from "../src/posapp/components/navbar/StatusIndicator.vue";

const VBtnStub = defineComponent({
	setup(_, { attrs, slots }) {
		return () =>
			h(
				"button",
				{
					...attrs,
					onClick: attrs.onClick as (() => void) | undefined,
				},
				slots.default?.(),
			);
	},
});

const VIconStub = defineComponent({
	setup(_, { slots }) {
		return () => h("i", {}, slots.default?.());
	},
});

const VTooltipStub = defineComponent({
	setup(_, { slots }) {
		return () =>
			h("div", {}, [
				slots.activator?.({
					props: {},
				}),
				h("div", { class: "tooltip-content" }, slots.default?.()),
			]);
	},
});

describe("StatusIndicator", () => {
	it("opens the offline status panel when clicked", async () => {
		const Parent = defineComponent({
			components: { StatusIndicator },
			setup() {
				const panels = ref(0);
				return { panels };
			},
			template: `
				<StatusIndicator
					:network-online="false"
					:server-online="false"
					:server-connecting="false"
					:is-ip-host="false"
					@toggle-panel="panels += 1"
				/>
			`,
		});

		const wrapper = mount(Parent, {
			global: {
				components: {
					VBtn: VBtnStub,
					VIcon: VIconStub,
					VTooltip: VTooltipStub,
				},
			},
		});

		const button = wrapper.getComponent(VBtnStub);
		const onClick = button.vm.$attrs.onClick as (() => void) | undefined;
		expect(typeof onClick).toBe("function");
		onClick?.();
		await wrapper.vm.$nextTick();

		expect((wrapper.vm as any).panels).toBe(1);
	});

	it("shows a visible checking state while connectivity is being revalidated", () => {
		const wrapper = mount(StatusIndicator, {
			props: {
				networkOnline: true,
				serverOnline: false,
				serverConnecting: true,
				isIpHost: false,
			},
			global: {
				components: {
					VBtn: VBtnStub,
					VIcon: VIconStub,
					VTooltip: VTooltipStub,
				},
			},
		});

		expect(wrapper.text()).toContain("Checking");
		expect(wrapper.find('[data-test="status-checking-indicator"]').exists()).toBe(true);
	});

	it("shows a separate bootstrap warning marker and hover warning details", () => {
		const warningMessage =
			"Cached offline data belongs to a different app build.";
		const wrapper = mount(StatusIndicator, {
			props: {
				networkOnline: true,
				serverOnline: true,
				serverConnecting: false,
				isIpHost: false,
				bootstrapWarningActive: true,
				bootstrapWarningTooltip: warningMessage,
			},
			global: {
				components: {
					VBtn: VBtnStub,
					VIcon: VIconStub,
					VTooltip: VTooltipStub,
				},
			},
		});

		expect(
			wrapper.find('[data-test="status-bootstrap-warning-indicator"]').exists(),
		).toBe(true);
		expect(wrapper.text()).toContain("Online");
		expect(wrapper.text()).toContain(warningMessage);
		expect(wrapper.get("button").attributes("aria-label")).toContain(
			warningMessage,
		);
	});

	it.each([
		[true, false, "orange", "Server not reachable"],
		[true, true, "green", "Online"],
		[false, false, "red", "Offline"],
	])(
		"has a color that fits its text, also on an IP address (network %s, server %s)",
		(networkOnline, serverOnline, color, text) => {
			const wrapper = mount(StatusIndicator, {
				props: { networkOnline, serverOnline, isIpHost: true },
				global: {
					components: {
						VBtn: VBtnStub,
						VIcon: VIconStub,
						VTooltip: VTooltipStub,
					},
				},
			});

			const button = wrapper.get("button");
			expect(button.attributes("color")).toBe(color);
			expect(wrapper.get(".status-title-inline").text()).toBe(text);
			expect(button.attributes("aria-label")?.startsWith("Connected")).toBe(
				serverOnline,
			);
		},
	);

	describe("waiting sales", () => {
		function mountIndicator(props: Record<string, unknown>) {
			return mount(StatusIndicator, {
				props,
				global: {
					components: {
						VBtn: VBtnStub,
						VIcon: VIconStub,
						VTooltip: VTooltipStub,
					},
				},
			});
		}

		beforeEach(() => {
			vi.stubGlobal("__", (text: string, args: unknown[] = []) =>
				text.replace(/\{(\d+)\}/g, (_match, index) =>
					String(args[Number(index)]),
				),
			);
		});

		afterEach(() => {
			vi.unstubAllGlobals();
		});

		it.each([
			[0, "No sales waiting"],
			[1, "1 sale waiting"],
			[3, "3 sales waiting"],
		])(
			"shows that offline was chosen and that %i sales wait",
			(pendingInvoices, waitingText) => {
				const wrapper = mountIndicator({
					networkOnline: false,
					serverOnline: false,
					manualOffline: true,
					pendingInvoices,
				});

				const visible = wrapper.get(".status-info-always-visible").text();
				expect(visible).toContain("Offline by choice");
				expect(visible).toContain(waitingText);
				const label = wrapper.get("button").attributes("aria-label");
				expect(label).toContain(waitingText);
				expect(label).toContain("Go Online");
				expect(label).not.toContain("No Internet Connection");
			},
		);

		it.each([
			["the server does not answer", true, false, false],
			["there is no network", false, false, false],
			["the connection is being checked", true, false, true],
			["the till is online but has not sent them yet", true, true, false],
		])(
			"warns that sales are stored only on this till while %s",
			(_case, networkOnline, serverOnline, serverConnecting) => {
				const wrapper = mountIndicator({
					networkOnline,
					serverOnline,
					serverConnecting,
					pendingInvoices: 3,
				});

				const warning = wrapper.get('[data-test="status-waiting-sales"]');
				expect(warning.text()).toBe(
					"3 sales waiting, stored only on this till",
				);
				expect(wrapper.get("button").attributes("aria-label")).toContain(
					"3 sales waiting, stored only on this till",
				);
			},
		);

		it("says what is wrong instead of only Limited", () => {
			const wrapper = mountIndicator({
				networkOnline: true,
				serverOnline: false,
				pendingInvoices: 1,
			});

			const visible = wrapper.get(".status-info-always-visible").text();
			expect(visible).toContain("Server not reachable");
			expect(visible).not.toContain("Limited");
			expect(visible).toContain("1 sale waiting, stored only on this till");
		});

		it("shows no warning when no sale waits", () => {
			const wrapper = mountIndicator({
				networkOnline: true,
				serverOnline: true,
				pendingInvoices: 0,
			});

			expect(wrapper.find('[data-test="status-waiting-sales"]').exists()).toBe(
				false,
			);
		});
	});
});
