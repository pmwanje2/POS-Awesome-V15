import { ref, getCurrentInstance, inject } from "vue";
import { useToastStore } from "../../../stores/toastStore.js";
import { useUIStore } from "../../../stores/uiStore.js";
import { useInvoiceStore } from "../../../stores/invoiceStore";
import {
	startupInitPromise,
	checkDbHealth,
	getOpeningStorage,
	setOpeningStorage,
	clearOpeningStorage,
	setTaxTemplate,
	isOffline,
	getBootstrapSnapshot,
	setBootstrapSnapshot,
} from "../../../../offline/index";
import { getValidCachedOpeningForCurrentUser } from "../../../utils/openingCache";
import { createBootstrapSnapshotFromRegisterData } from "../../../../offline/bootstrapSnapshot";
import {
	finishStartupPhase,
	startStartupPhase,
} from "../../../../utils/startupTrace";

declare const __BUILD_VERSION__: string;
declare const frappe: any;

type SkippedPrintedInvoice = {
	invoice?: string;
	doctype?: string;
	return_against?: string;
};

type ClosingShiftPreparationResponse = {
	closing_shift?: any;
	skipped_printed_invoices?: SkippedPrintedInvoice[];
};

const translateMessage = (value: string, args?: unknown[]) => {
	if (typeof window !== "undefined" && typeof (window as any).__ === "function") {
		return args ? (window as any).__(value, args) : (window as any).__(value);
	}
	if (!args) {
		return value;
	}
	return value.replace(/\{(\d+)\}/g, (_match, index) =>
		String(args[Number(index)] ?? ""),
	);
};

export function buildSkippedClosingInvoicesPrompt(
	skippedInvoices: SkippedPrintedInvoice[],
) {
	const count = skippedInvoices.length;
	const baseMessage =
		count === 1
			? "1 printed return invoice references a cancelled invoice and will be excluded from closing."
			: `${count} printed return invoices reference cancelled invoices and will be excluded from closing.`;
	const details = skippedInvoices
		.slice(0, 5)
		.map((invoice) => {
			const invoiceName =
				invoice?.invoice || translateMessage("Unknown invoice");
			const returnAgainst = invoice?.return_against;
			return returnAgainst
				? `${invoiceName} (${translateMessage("Return Against")}: ${returnAgainst})`
				: invoiceName;
		})
		.join(", ");
	const detailMessage = details
		? `${translateMessage("Invoices")}: ${details}.`
		: "";
	return [
		translateMessage(baseMessage),
		detailMessage,
		translateMessage("The skipped invoice will remain a draft."),
		translateMessage("Do you want to proceed?"),
	]
		.filter(Boolean)
		.join(" ");
}

function normalizeClosingShiftPreparationResponse(
	payload: any,
): ClosingShiftPreparationResponse {
	if (payload?.closing_shift || payload?.skipped_printed_invoices) {
		return payload;
	}

	return {
		closing_shift: payload,
		skipped_printed_invoices: [],
	};
}

const stripHtmlTags = (value: string): string => {
	if (typeof frappe !== "undefined" && typeof frappe?.utils?.strip_html === "function") {
		return String(frappe.utils.strip_html(value) || "").trim();
	}
	return value.replace(/<[^>]*>/g, "").trim();
};

const parseServerMessages = (raw: unknown): string | null => {
	if (!raw) {
		return null;
	}
	try {
		const entries = typeof raw === "string" ? JSON.parse(raw) : raw;
		if (!Array.isArray(entries)) {
			return null;
		}
		const messages: string[] = [];
		for (const entry of entries) {
			let text = "";
			if (typeof entry === "string") {
				try {
					const parsed = JSON.parse(entry);
					text =
						typeof parsed === "string"
							? parsed
							: typeof parsed?.message === "string"
								? parsed.message
								: entry;
				} catch {
					text = entry;
				}
			} else if (entry && typeof (entry as any).message === "string") {
				text = (entry as any).message;
			}
			const clean = stripHtmlTags(text);
			if (clean && !messages.includes(clean)) {
				messages.push(clean);
			}
		}
		return messages.length ? messages.join(" ") : null;
	} catch {
		return null;
	}
};

export function extractClosingShiftErrorMessage(error: unknown): string {
	const err: any = error;
	const serverMessage =
		parseServerMessages(err?._server_messages) ||
		parseServerMessages(err?.responseJSON?._server_messages) ||
		parseServerMessages(err?.xhr?.responseJSON?._server_messages);
	if (serverMessage) {
		return serverMessage;
	}

	const directCandidates = [
		err?.responseJSON?.message,
		err?.xhr?.responseJSON?.message,
		err?.message,
	];
	for (const candidate of directCandidates) {
		if (typeof candidate === "string" && candidate.trim()) {
			const clean = stripHtmlTags(candidate);
			if (clean) {
				return clean;
			}
		}
	}

	const excType =
		err?.responseJSON?.exc_type ||
		err?.xhr?.responseJSON?.exc_type ||
		err?.exc_type;
	if (typeof excType === "string" && excType.trim()) {
		return translateMessage(
			"Unable to close POS shift ({0}). Please check the shift items and counts or ask a supervisor.",
			[excType.trim()],
		);
	}

	return translateMessage(
		"Unable to close POS shift. Please check the shift details and try again.",
	);
}

export function usePosShift(
	openDialogOrBus?: (() => void) | { emit?: (...args: any[]) => void },
	providedEventBus?: any,
) {
	const openDialog =
		typeof openDialogOrBus === "function" ? openDialogOrBus : undefined;
	const explicitBus =
		providedEventBus ??
		(openDialogOrBus && typeof openDialogOrBus === "object"
			? openDialogOrBus
			: undefined);
	const instance = getCurrentInstance();
	const proxy: any = instance?.proxy;
	const eventBus: any = explicitBus || proxy?.eventBus || inject("eventBus", null);
	const buildVersion =
		typeof __BUILD_VERSION__ !== "undefined" ? __BUILD_VERSION__ : null;
	const toastStore = useToastStore();
	const uiStore = useUIStore();

	const pos_profile = ref<any>(null);
	const pos_opening_shift = ref<any>(null);

	function applyRegisterData(data: any) {
		if (!data) {
			return;
		}
		pos_profile.value = data.pos_profile;
		pos_opening_shift.value = data.pos_opening_shift;
		uiStore.setRegisterData(data);
		setBootstrapSnapshot(
			createBootstrapSnapshotFromRegisterData(
				data,
				getBootstrapSnapshot(),
				{ buildVersion },
			),
		);

		try {
			frappe.realtime.emit("pos_profile_registered");
		} catch (e) {
			console.warn("Realtime emit failed", e);
		}
	}

	async function check_opening_entry() {
		const phase = startStartupPhase("pos_profile_and_settings_loading");
		await startupInitPromise;
		await checkDbHealth();
		const cachedOpening = getValidCachedOpeningForCurrentUser(
			getOpeningStorage(),
			frappe?.session?.user,
		);
		if (cachedOpening) {
			applyRegisterData(cachedOpening);
			console.info("LoadPosProfile (bootstrapped from cache)");
		}
		return frappe
			.call("posawesome.posawesome.api.shifts.check_opening_shift", {
				user: frappe.session.user,
			})
			.then((r: any) => {
				if (r.message) {
					applyRegisterData(r.message);
					if (pos_profile.value.taxes_and_charges) {
						frappe.call({
							method: "frappe.client.get",
							args: {
								doctype: "Sales Taxes and Charges Template",
								name: pos_profile.value.taxes_and_charges,
							},
							callback: (res: any) => {
								if (res.message) {
									setTaxTemplate(
										pos_profile.value.taxes_and_charges,
										res.message,
									);
								}
							},
						});
					}
					console.info("LoadPosProfile");
					finishStartupPhase(phase, "ok", {
						profile: pos_profile.value?.name || null,
						source: "server",
					});
					try {
						setOpeningStorage(r.message);
					} catch (e) {
						console.error("Failed to cache opening data", e);
					}
				} else {
					console.info("No opening shift found, opening dialog");
					clearOpeningStorage();
					openDialog && openDialog();
					finishStartupPhase(phase, "ok", {
						profile: null,
						source: "server_no_opening",
					});
				}
			})
			.catch((err: unknown) => {
				console.error("Error checking opening entry", err);
				const data =
					cachedOpening ||
					getValidCachedOpeningForCurrentUser(
						getOpeningStorage(),
						frappe?.session?.user,
					);
				if (data) {
					applyRegisterData(data);
					console.info("LoadPosProfile (cached)");
					finishStartupPhase(phase, "ok", {
						profile: pos_profile.value?.name || null,
						source: "cache_fallback",
					});
					return;
				}
				if (!isOffline()) {
					clearOpeningStorage();
				}
				openDialog && openDialog();
				finishStartupPhase(phase, "error", { error: err });
			});
	}

	function get_closing_data() {
		const cachedOpeningShift = (getOpeningStorage() as any)
			?.pos_opening_shift;
		const resolvedShift =
			uiStore.posOpeningShift ||
			pos_opening_shift.value ||
			cachedOpeningShift ||
			null;
		if (!resolvedShift) {
			return Promise.resolve();
		}
		return frappe
			.call(
				"posawesome.posawesome.doctype.pos_closing_shift.pos_closing_shift.make_closing_shift_from_opening",
				{ opening_shift: resolvedShift },
			)
			.then((r: any) => {
				if (r.message) {
					const response = normalizeClosingShiftPreparationResponse(
						r.message,
					);
					const closingShift = response.closing_shift;
					const skippedPrintedInvoices = Array.isArray(
						response.skipped_printed_invoices,
					)
						? response.skipped_printed_invoices
						: [];
					if (!closingShift) {
						return;
					}

					if (skippedPrintedInvoices.length) {
						const confirmed = window.confirm(
							buildSkippedClosingInvoicesPrompt(
								skippedPrintedInvoices,
							),
						);
						if (!confirmed) {
							return;
						}
					}

					eventBus?.emit("open_ClosingDialog", closingShift);
				}
			});
	}

	function submit_closing_pos(data: any) {
		console.log("Submitting closing shift", data);
		return frappe
			.call(
				"posawesome.posawesome.doctype.pos_closing_shift.pos_closing_shift.submit_closing_shift",
				{
					closing_shift: JSON.stringify(data),
				},
			)
			.then(
				(r: any) => {
					console.log("Submit result", r);
					if (r && r.message) {
						pos_profile.value = null;
						pos_opening_shift.value = null;
						uiStore.posOpeningShift = null;
						toastStore.show({
							title: translateMessage("POS Shift Closed"),
							color: "success",
						});
						eventBus?.emit?.("closing_shift_submit_success", r.message);
						try {
							clearOpeningStorage();
						} catch (cleanupErr) {
							console.warn("Failed to clear opening storage after shift close", cleanupErr);
						}
						try {
							useInvoiceStore().clear();
						} catch (cleanupErr) {
							console.warn("Failed to clear invoice store after shift close", cleanupErr);
						}
						Promise.resolve(check_opening_entry()).catch((refreshErr) => {
							console.warn("Failed to refresh opening shift after close", refreshErr);
						});
						return r.message;
					}
					const fallback = translateMessage(
						"Unable to close POS shift. The server returned an empty response.",
					);
					toastStore.show({
						title: translateMessage("Failed to close POS Shift"),
						detail: fallback,
						color: "error",
						timeout: 8000,
					});
					eventBus?.emit?.("closing_shift_submit_error", fallback);
					return null;
				},
				(err: unknown) => {
					console.error("Failed to submit closing shift", err);
					const detail = extractClosingShiftErrorMessage(err);
					toastStore.show({
						title: translateMessage("Failed to close POS Shift"),
						detail,
						color: "error",
						timeout: 8000,
					});
					eventBus?.emit?.("closing_shift_submit_error", detail);
					return null;
				},
			);
	}

	return {
		pos_profile,
		pos_opening_shift,
		check_opening_entry,
		get_closing_data,
		submit_closing_pos,
	};
}
