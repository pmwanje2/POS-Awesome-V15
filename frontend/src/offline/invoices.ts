import { isOffline, memory, persist } from "./db";
import { syncOfflineCustomers } from "./customers";
import { ensureOfflineInvoiceRequest } from "./idempotency";
import {
	enqueueInvoiceOutboxEntry,
	getInvoiceOutboxMode,
	getLeftoverInvoiceCopies,
	removeInvoiceOutboxEntry,
	syncInvoiceOutboxResource,
	shouldWriteInvoiceOutbox,
} from "./invoiceOutbox";
import {
	getServerReason,
	isDeliveryProblem,
	isTerminalLocked,
} from "./serverErrors";
import { updateLocalStock } from "./stock";
import {
	claimRetryableQueueEntries,
	clearWriteQueueEntries,
	enqueueUndecidedEntry,
	enqueueWriteQueueEntry,
	getQueuedPayloadCount,
	getQueuedPayloadSnapshots,
	markWriteQueueEntryEntered,
	markWriteQueueEntryFailed,
	markWriteQueueEntrySynced,
	markWriteQueueEntrySyncedByIdempotencyKey,
	retryWriteQueueEntry,
	stopsTheSync,
	type OfflineEntityType,
} from "./writeQueue";

type AnyRecord = Record<string, any>;

const INVOICE_ENTITY: OfflineEntityType = "invoice";

export type RefusedSale = {
	requestId: string;
	customer: string;
	amount: string;
	reason: string;
	/** Name of the unsubmitted document on the server, if it took one. */
	draft: string;
	/** All automatic attempts are used up. */
	exhausted: boolean;
	/** Name of the cancelled invoice, if somebody cancelled the sale on the server. */
	cancelledInvoice?: string;
};

const asBoolean = (value: any): boolean => {
	return (
		value === true ||
		value === 1 ||
		value === "1" ||
		value === "true" ||
		value === "Yes" ||
		value === "yes"
	);
};

let invoiceSyncInProgress = false;

function shouldValidateOfflineInvoiceStock(invoice: AnyRecord) {
	if (!invoice || invoice.is_return) {
		return false;
	}

	const doctype = String(invoice.doctype || "").trim();
	if (["Sales Order", "Quotation", "Purchase Order"].includes(doctype)) {
		return false;
	}

	if (doctype === "Sales Invoice") {
		return asBoolean(invoice.update_stock);
	}

	if (doctype === "POS Invoice") {
		return true;
	}

	return true;
}

export function validateStockForOfflineInvoice(
	items: AnyRecord[],
	invoice: AnyRecord = {},
) {
	const openingStorage = memory.pos_opening_storage || {};
	const stockSettings = openingStorage?.stock_settings || {};
	const posProfile = openingStorage?.pos_profile || {};

	if (!shouldValidateOfflineInvoiceStock(invoice)) {
		return { isValid: true, invalidItems: [], errorMessage: "" };
	}

	const allowOfflineWithoutStockVerification = asBoolean(
		posProfile?.posa_allow_offline_sale_without_stock_verification,
	);
	if (allowOfflineWithoutStockVerification) {
		return { isValid: true, invalidItems: [], errorMessage: "" };
	}

	const blockSaleBeyondAvailableQty = asBoolean(
		posProfile?.posa_block_sale_beyond_available_qty,
	);
	const allowGlobalNegativeStock = asBoolean(
		stockSettings?.allow_negative_stock,
	);

	const stockCache = memory.local_stock_cache || {};
	const invalidItems: AnyRecord[] = [];
	const requestedByItem = new Map<string, AnyRecord>();

	items.forEach((item) => {
		if (!asBoolean(item?.is_stock_item)) {
			return;
		}

		const itemCode = item.item_code;
		if (!itemCode || Number(item.qty || 0) < 0) {
			return;
		}

		const itemAllowsNegativeStock = asBoolean(item?.allow_negative_stock);
		if (
			!blockSaleBeyondAvailableQty &&
			(allowGlobalNegativeStock || itemAllowsNegativeStock)
		) {
			return;
		}

		const requestedQty = Math.abs(
			Number(item.stock_qty ?? item.qty ?? 0) || 0,
		);
		const existing = requestedByItem.get(itemCode);
		if (existing) {
			existing.requested_qty += requestedQty;
			return;
		}

		requestedByItem.set(itemCode, {
			item_code: itemCode,
			item_name: item.item_name || itemCode,
			requested_qty: requestedQty,
		});
	});

	requestedByItem.forEach((item) => {
		const currentStock = Number(
			stockCache[item.item_code]?.actual_qty || 0,
		);

		if (currentStock - item.requested_qty < 0) {
			invalidItems.push({
				item_code: item.item_code,
				item_name: item.item_name,
				requested_qty: item.requested_qty,
				available_qty: currentStock,
			});
		}
	});

	let errorMessage = "";
	if (invalidItems.length === 1) {
		const item = invalidItems[0];
		if (item) {
			errorMessage = `Not enough stock for ${item.item_name}. You need ${item.requested_qty} but only ${item.available_qty} available.`;
		}
	} else if (invalidItems.length > 1) {
		errorMessage =
			"Insufficient stock for multiple items:\n" +
			invalidItems
				.map(
					(item) =>
						`â€¢ ${item.item_name}: Need ${item.requested_qty}, Have ${item.available_qty}`,
				)
				.join("\n");
	}

	return {
		isValid: invalidItems.length === 0,
		invalidItems,
		errorMessage,
	};
}

function prepareOfflineInvoiceEntry(entry: AnyRecord) {
	ensureOfflineInvoiceRequest(entry);

	if (
		!entry.invoice ||
		!Array.isArray(entry.invoice.items) ||
		!entry.invoice.items.length
	) {
		throw new Error("Cart is empty. Add items before saving.");
	}

	const validation = validateStockForOfflineInvoice(
		entry.invoice.items,
		entry.invoice,
	);
	if (!validation.isValid) {
		throw new Error(validation.errorMessage);
	}

	let cleanEntry;
	try {
		cleanEntry = JSON.parse(JSON.stringify(entry));
	} catch (error) {
		console.error("Failed to serialize offline invoice", error);
		throw error;
	}

	const replaySources = Array.isArray(cleanEntry?.data?.customer_credit_dict)
		? cleanEntry.data.customer_credit_dict.filter(
				(row: AnyRecord) => Number(row?.credit_to_redeem || 0) > 0,
			)
		: [];

	if (
		Number(cleanEntry?.data?.redeemed_customer_credit || 0) > 0 &&
		cleanEntry?.invoice?.customer &&
		replaySources.length
	) {
		cleanEntry.data.customer_balance_replay = {
			customer: cleanEntry.invoice.customer,
			redeemed_customer_credit: cleanEntry.data.redeemed_customer_credit,
			sources: replaySources,
			timestamp: Date.now(),
		};
	}

	return cleanEntry;
}

function takeOffLocalStock(invoice: AnyRecord) {
	if (invoice?.items && shouldValidateOfflineInvoiceStock(invoice)) {
		updateLocalStock(invoice.items);
	}
}

export async function saveOfflineInvoice(entry: AnyRecord) {
	const cleanEntry = prepareOfflineInvoiceEntry(entry);
	if (shouldWriteInvoiceOutbox()) {
		await enqueueInvoiceOutboxEntry(cleanEntry);
	}
	const createdEntry = await enqueueWriteQueueEntry(
		INVOICE_ENTITY,
		cleanEntry,
	);

	takeOffLocalStock(entry.invoice);

	return createdEntry;
}

/**
 * Puts a sale the server did not answer in the list of waiting sales. The server
 * recognises its request ID, so a sale that did arrive is not posted twice.
 */
export async function keepUnansweredInvoice(entry: AnyRecord) {
	const waiting = await enqueueWriteQueueEntry(INVOICE_ENTITY, entry);
	if (!shouldWriteInvoiceOutbox()) {
		await removeInvoiceOutboxEntry(entry.invoice.posa_client_request_id);
	}
	takeOffLocalStock(entry.invoice);
	return waiting;
}

export function getOfflineInvoices() {
	return getQueuedPayloadSnapshots(INVOICE_ENTITY);
}

export async function clearOfflineInvoices() {
	await clearWriteQueueEntries(INVOICE_ENTITY);
}

export async function retryOfflineInvoice(queueId: number) {
	await retryWriteQueueEntry(INVOICE_ENTITY, queueId);
}

export async function markOfflineInvoiceEntered(queueId: number) {
	await markWriteQueueEntryEntered(INVOICE_ENTITY, queueId);
}

/** Sales that used up their attempts and wait for somebody to try again. */
export function getStuckOfflineInvoiceCount() {
	return getOfflineInvoices().filter(
		(entry: AnyRecord) =>
			entry.status === "dead_letter" && !entry.needs_decision,
	).length;
}

/** Sales that may have been entered by hand. Only the cashier can decide. */
export function getUndecidedOfflineInvoiceCount() {
	return getOfflineInvoices().filter(
		(entry: AnyRecord) =>
			entry.status === "dead_letter" && entry.needs_decision,
	).length;
}

export function getPendingOfflineInvoiceCount() {
	return getQueuedPayloadCount(INVOICE_ENTITY);
}

export function resetOfflineState() {
	memory.offline_invoices = [];
	memory.offline_customers = [];
	memory.offline_payments = [];
	memory.pos_last_sync_totals = { pending: 0, synced: 0, drafted: 0 };
	persist("pos_last_sync_totals");
}

export function setLastSyncTotals(totals: {
	pending: number;
	synced: number;
	drafted: number;
}) {
	memory.pos_last_sync_totals = totals;
	persist("pos_last_sync_totals");
}

export function getLastSyncTotals() {
	return memory.pos_last_sync_totals || { pending: 0, synced: 0, drafted: 0 };
}

/** The server took a sale from the screen. Nobody has to decide about its copy any more. */
export async function markOfflineInvoiceSubmitted(clientRequestId: string) {
	await markWriteQueueEntrySyncedByIdempotencyKey(
		INVOICE_ENTITY,
		`invoice:${clientRequestId}`,
	);
}

async function saveSaleAsDraft(invoice: AnyRecord): Promise<string> {
	try {
		const response = await frappe.call({
			method: "posawesome.posawesome.api.invoices.update_invoice",
			args: { data: invoice },
		});
		return response?.message?.name || "";
	} catch (error) {
		console.error("Failed to save invoice as draft", error);
		return "";
	}
}

function describeSale(invoice: AnyRecord) {
	return {
		requestId: invoice.posa_client_request_id,
		customer: invoice.customer_name || invoice.customer,
		amount: `${invoice.currency || ""} ${Number(invoice.grand_total || 0).toLocaleString()}`.trim(),
		reason: "",
		draft: "",
		exhausted: false,
	};
}

function describeRefusedSale(
	{ queue_id, payload: { invoice } }: AnyRecord,
	error: unknown,
	draft: string,
): RefusedSale {
	return {
		...describeSale(invoice),
		reason: getServerReason(error),
		draft,
		exhausted: getOfflineInvoices().some(
			(entry: AnyRecord) =>
				entry.queue_id === queue_id && entry.status === "dead_letter",
		),
	};
}

/** Somebody cancelled the sale on purpose, so the till only tells the cashier. */
function describeCancelledSale(
	invoice: AnyRecord,
	answer: AnyRecord | null | undefined,
): RefusedSale | null {
	return Number(answer?.docstatus) === 2
		? { ...describeSale(invoice), cancelledInvoice: answer?.name }
		: null;
}

/** Whether a sync has copies of online sales to look up. */
export async function hasLeftoverSales() {
	return (
		!shouldWriteInvoiceOutbox() &&
		(await getLeftoverInvoiceCopies()).length > 0
	);
}

/**
 * Nobody knows what became of a sale whose copy an earlier start left behind. The
 * server is asked first. What it did not submit is shown to the cashier.
 */
async function reviewLeftoverSales() {
	const cancelled: RefusedSale[] = [];
	let locked = false;
	for (const copy of await getLeftoverInvoiceCopies()) {
		let onServer: AnyRecord | null = null;
		try {
			const response = await frappe.call({
				method: "posawesome.posawesome.api.offline_sync.invoices.find_invoice_outbox_entry",
				args: {
					client_request_id: copy.client_request_id,
					pos_profile: copy.invoice?.pos_profile,
				},
			});
			onServer = response?.message?.invoice || null;
		} catch (error) {
			// The next sync asks again.
			if (isDeliveryProblem(error)) {
				locked = isTerminalLocked(error);
				break;
			}
			console.error("Failed to look up a sale on the server", error);
		}
		const cancelledSale = describeCancelledSale(copy.invoice, onServer);
		if (cancelledSale) cancelled.push(cancelledSale);
		if (!Number(onServer?.docstatus)) {
			await enqueueUndecidedEntry(
				INVOICE_ENTITY,
				{ invoice: copy.invoice, data: copy.data },
				{
					created_at: copy.created_at,
					server_draft: onServer?.name,
				},
			);
		}
		await removeInvoiceOutboxEntry(copy.client_request_id);
	}
	return { cancelled, locked };
}

export type InvoiceSyncResult = {
	pending: number;
	synced: number;
	drafted: number;
	/** Sales that are not entered: refused, or cancelled on the server. */
	refused?: RefusedSale[];
	/** The server wants a cashier PIN before it takes any sale. */
	locked?: boolean;
};

export async function syncOfflineInvoices({
	automatic = false,
} = {}): Promise<InvoiceSyncResult> {
	if (getInvoiceOutboxMode() === "coordinator") {
		const result = await syncInvoiceOutboxResource(
			async (method, args = {}) => {
				const response = await frappe.call({ method, args });
				return typeof response?.message === "undefined"
					? response || {}
					: response.message;
			},
		);
		const totals = {
			pending: Number((result as AnyRecord).pendingCount || 0),
			synced: Number((result as AnyRecord).acknowledged || 0),
			drafted: 0,
		};
		setLastSyncTotals(totals);
		return totals;
	}

	if (invoiceSyncInProgress) {
		return {
			pending: getPendingOfflineInvoiceCount(),
			synced: 0,
			drafted: 0,
		};
	}

	invoiceSyncInProgress = true;
	try {
		const customers = await syncOfflineCustomers({ automatic });
		const refused: RefusedSale[] = [];
		let locked = Boolean(customers.locked);
		if (!locked && !shouldWriteInvoiceOutbox() && !isOffline()) {
			const review = await reviewLeftoverSales();
			refused.push(...review.cancelled);
			locked = review.locked;
		}
		if (locked) {
			return {
				pending: getPendingOfflineInvoiceCount(),
				synced: 0,
				drafted: 0,
				refused,
				locked,
			};
		}

		const invoices = getOfflineInvoices();
		if (!invoices.length) {
			const totals = { pending: 0, synced: 0, drafted: 0 };
			setLastSyncTotals(totals);
			return { ...totals, refused };
		}

		if (isOffline()) {
			return { pending: invoices.length, synced: 0, drafted: 0, refused };
		}

		const claimedEntries = await claimRetryableQueueEntries(
			INVOICE_ENTITY,
			{
				automatic,
			},
		);
		if (!claimedEntries.length) {
			return {
				pending: getPendingOfflineInvoiceCount(),
				synced: 0,
				drafted: 0,
				refused,
			};
		}

		let synced = 0;
		let drafted = 0;

		for (const [index, entry] of claimedEntries.entries()) {
			const queuedInvoice: AnyRecord = {
				...entry.payload,
				invoice: {
					...entry.payload.invoice,
					// The server posts the sale at this time, not at the time it arrives.
					_posa_offline_created_at: entry.created_at,
				},
			};
			try {
				const response = await frappe.call({
					method: "posawesome.posawesome.api.invoices.submit_invoice",
					args: {
						invoice: queuedInvoice.invoice,
						data: queuedInvoice.data,
					},
				});
				const cancelledSale = describeCancelledSale(
					queuedInvoice.invoice,
					response?.message,
				);
				if (cancelledSale) refused.push(cancelledSale);
				else synced += 1;
				await markWriteQueueEntrySynced(
					INVOICE_ENTITY,
					Number(entry.queue_id),
					entry.last_attempt_at,
				);
			} catch (error) {
				console.error("Failed to submit invoice", error);
				const isRefused = !isDeliveryProblem(error);
				// Only a submitted sale is done. The draft is a safe copy on the
				// server, and the next attempt submits that same document.
				const draft =
					entry.server_draft ||
					(isRefused
						? await saveSaleAsDraft(queuedInvoice.invoice)
						: "");
				await markWriteQueueEntryFailed(
					INVOICE_ENTITY,
					Number(entry.queue_id),
					error,
					entry.last_attempt_at,
					draft,
				);
				if (isRefused) {
					if (draft) drafted += 1;
					refused.push(describeRefusedSale(entry, error, draft));
				}
				const unsent = claimedEntries.slice(index + 1);
				if (await stopsTheSync(INVOICE_ENTITY, error, unsent)) {
					locked = isTerminalLocked(error);
					break;
				}
			}
		}

		const totals = {
			pending: getPendingOfflineInvoiceCount(),
			synced,
			drafted,
		};

		if (totals.pending || drafted) {
			setLastSyncTotals(totals);
		} else {
			setLastSyncTotals({ pending: 0, synced: 0, drafted: 0 });
		}

		return { ...totals, refused, locked };
	} finally {
		invoiceSyncInProgress = false;
	}
}
