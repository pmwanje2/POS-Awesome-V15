import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useClosingShift } from "../src/posapp/composables/pos/closing/useClosingShift";

function createEventBus() {
	const handlers = new Map<string, Set<(...args: any[]) => void>>();
	return {
		on(event: string, fn: (...args: any[]) => void) {
			if (!handlers.has(event)) {
				handlers.set(event, new Set());
			}
			handlers.get(event)!.add(fn);
		},
		off(event: string, fn?: (...args: any[]) => void) {
			if (!fn) {
				handlers.delete(event);
				return;
			}
			handlers.get(event)?.delete(fn);
		},
		emit(event: string, ...args: any[]) {
			for (const fn of handlers.get(event) || []) {
				fn(...args);
			}
		},
	};
}

describe("useClosingShift submission lifecycle", () => {
	it("keeps the closing dialog open while submitting and displays server errors instead of closing silently", () => {
		const eventBus = createEventBus();
		const emitSpy = vi.spyOn(eventBus, "emit");
		const shift = useClosingShift(eventBus);

		shift.closingDialog.value = true;
		shift.dialog_data.value = {
			pos_opening_shift: "POSA-OS-26-0000060",
			payment_reconciliation: [
				{
					mode_of_payment: "Till 1 Cash",
					expected_amount: 340200,
					closing_amount: 340200,
					closing_amount_in_currency: 340200,
				},
			],
		};

		const started = shift.submitDialog();
		expect(started).toBe(true);
		expect(emitSpy).toHaveBeenCalledWith("submit_closing_pos", shift.dialog_data.value);
		// Must NOT close optimistically before backend succeeds
		expect(shift.closingDialog.value).toBe(true);
		expect((shift as any).submitting?.value).toBe(true);

		// Duplicate submit while request is in flight must be ignored
		expect(shift.submitDialog()).toBe(false);
		// Closing while submitting must be ignored so reopening cannot trigger a concurrent submit
		shift.closeDialog();
		expect(shift.closingDialog.value).toBe(true);
		expect((shift as any).submitting?.value).toBe(true);

		// Backend failure keeps dialog open and surfaces exact reason
		eventBus.emit("closing_shift_submit_error", "Item JB-000268 is disabled");
		expect(shift.closingDialog.value).toBe(true);
		expect((shift as any).submitting?.value).toBe(false);
		expect((shift as any).submitError?.value).toBe("Item JB-000268 is disabled");

		// Retrying and succeeding closes the dialog and clears error state
		expect(shift.submitDialog()).toBe(true);
		expect((shift as any).submitError?.value).toBe("");
		eventBus.emit("closing_shift_submit_success", "POSA-CS-26-0000086");
		expect(shift.closingDialog.value).toBe(false);
		expect((shift as any).submitting?.value).toBe(false);
	});

	it("registers submit_closing_pos globally in DefaultLayout so closing works from any route", () => {
		const layoutSrc = readFileSync(
			resolve(__dirname, "../src/posapp/layouts/DefaultLayout.vue"),
			"utf8",
		);
		const posSrc = readFileSync(
			resolve(__dirname, "../src/posapp/components/pos/shell/Pos.vue"),
			"utf8",
		);
		expect(layoutSrc).toContain('eventBus.on("submit_closing_pos"');
		expect(layoutSrc).toContain("submit_closing_pos");
		expect(posSrc).not.toContain('eventBus.on("submit_closing_pos"');
	});
});
