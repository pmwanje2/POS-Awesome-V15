import type { RefusedSale } from "../../offline/invoices";

type ToastStoreLike = {
	show?: (options: Record<string, any>) => void;
};

export const TRY_AGAIN_HINT =
	'When the cause is solved, open "Offline Invoices" and choose "Try again".';

/** Names every refused sale in a message that stays until the cashier closes it. */
export function showRefusedSales(
	toastStore: ToastStoreLike | undefined,
	refused: RefusedSale[] = [],
) {
	for (const sale of refused) {
		toastStore?.show?.({
			key: `refused-sale::${sale.requestId}`,
			title: `Sale to ${sale.customer} (${sale.amount}) was not completed`,
			detail: [
				sale.reason && `The server said: "${sale.reason}"`,
				sale.draft
					? `The sale is saved as ${sale.draft}, but it is not submitted. It stays in the list of waiting sales.`
					: "The sale stays in the list of waiting sales.",
				"Do not ring it up again, or it is posted twice.",
				sale.exhausted
					? `It is no longer sent automatically. ${TRY_AGAIN_HINT}`
					: 'When the cause is solved, choose "Sync Offline Sales" to send it again.',
			]
				.filter(Boolean)
				.join(" "),
			color: "error",
			timeout: -1,
		});
	}
}
