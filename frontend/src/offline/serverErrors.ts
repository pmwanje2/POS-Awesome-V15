/** The server's own words in a failed `frappe.call`, as plain text. */
export function getServerReason(error: any): string {
	const raw =
		error?.responseJSON?._server_messages ?? error?._server_messages;
	let reason = "";
	try {
		reason = JSON.parse(raw)
			.map((entry: string) => {
				try {
					return JSON.parse(entry).message;
				} catch {
					return entry;
				}
			})
			.join(" ");
	} catch {
		// Not every failure carries server messages.
	}
	return String(reason || error?.message || "")
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * True when nothing is wrong with the entry itself: the till is locked, or no
 * answer came from the application. Such an attempt must not count as a failed try.
 */
export function isDeliveryProblem(error: any): boolean {
	return (
		[0, 502, 503, 504].includes(error?.status) ||
		/terminal is locked|verify a cashier pin/i.test(getServerReason(error))
	);
}
