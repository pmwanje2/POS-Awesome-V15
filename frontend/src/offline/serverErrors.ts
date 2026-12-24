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

const SIGNED_OUT_ERRORS = new Set([
	"AuthenticationError",
	"CSRFTokenError",
	"SessionExpired",
]);
/** The server in front of the application answers, but the application does not. */
const NO_APPLICATION = [502, 503, 504];
const SERVER_TROUBLE_PAUSE_MS = 5 * 60 * 1000;

/** Older servers send only the English text. */
export function isTerminalLocked(error: any): boolean {
	return (
		error?.responseJSON?.exc_type === "TerminalLockedError" ||
		/terminal is locked|verify a cashier pin/i.test(getServerReason(error))
	);
}

/** No request gets through until somebody signs in again or reloads the page. */
function isSignedOut(error: any): boolean {
	const answer = error?.responseJSON;
	return (
		[400, 401].includes(error?.status) ||
		Boolean(answer?.session_expired) ||
		SIGNED_OUT_ERRORS.has(answer?.exc_type) ||
		/session expired/i.test(getServerReason(error))
	);
}

/** A failed call with a status below 400 got the page of another server, for example a network sign-in. */
export function hasNoAnswer(error: any): boolean {
	return error?.status < 400 || NO_APPLICATION.includes(error?.status);
}

function hasServerTrouble(error: any): boolean {
	return (
		!NO_APPLICATION.includes(error?.status) &&
		([408, 429].includes(error?.status) || error?.status >= 500)
	);
}

/**
 * True when the server did not judge the entry itself. Such an attempt must not
 * count as a refusal.
 */
export function isDeliveryProblem(error: any): boolean {
	return (
		hasNoAnswer(error) ||
		hasServerTrouble(error) ||
		isTerminalLocked(error) ||
		isSignedOut(error)
	);
}

/** Until when automatic attempts leave an entry alone, so that they do not add to the trouble. */
export function pauseAfter(error: any): string | null {
	return hasServerTrouble(error)
		? new Date(Date.now() + SERVER_TROUBLE_PAUSE_MS).toISOString()
		: null;
}
