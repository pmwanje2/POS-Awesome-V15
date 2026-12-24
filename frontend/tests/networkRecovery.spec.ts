// @vitest-environment jsdom

import { nextTick, ref, watch } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const manualOffline = vi.hoisted(() => ({ active: false }));

vi.mock("../src/offline/index", () => ({
	isManualOffline: () => manualOffline.active,
}));

import { checkNetworkConnectivity } from "../src/posapp/composables/core/useNetwork";
import { useNetworkLifecycle } from "../src/posapp/composables/runtime/useNetworkLifecycle";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

function createRealtime(connected = true) {
	const handlers = new Map<string, Array<() => void>>();
	return {
		socket: { connected, disconnected: !connected, connect: vi.fn() },
		on: (event: string, handler: () => void) => {
			handlers.set(event, [...(handlers.get(event) || []), handler]);
		},
		off: (event: string, handler?: () => void) => {
			handlers.set(
				event,
				(handlers.get(event) || []).filter(
					(entry) => entry !== handler,
				),
			);
		},
		emit: (event: string) => {
			(handlers.get(event) || []).forEach((handler) => handler());
		},
	};
}

/** What the application answers to a ping. */
const PONG = {
	status: 200,
	ok: true,
	json: async () => ({ message: "pong" }),
};

/** `application` answers for the server, `staticFiles` for the web server in front of it. */
function stubServer(state: { application: boolean; staticFiles?: boolean }) {
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("google.com")) return { status: 204, ok: true };
		const up = url.includes("/assets/")
			? (state.staticFiles ?? state.application)
			: state.application;
		if (!up) throw new TypeError("Failed to fetch");
		return PONG;
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function createTill(overrides: Record<string, any> = {}) {
	const realtime = createRealtime();
	const state = {
		networkOnline: ref(true),
		serverOnline: ref(true),
		serverConnecting: ref(false),
		internetReachable: ref(true),
	};
	const onSyncInvoices = vi.fn();
	const lifecycle = useNetworkLifecycle({
		...state,
		realtime,
		isManualOffline: () => manualOffline.active,
		onSyncInvoices,
		...overrides,
	});
	return { ...state, realtime, onSyncInvoices, lifecycle };
}

function goOfflineByChoice(till: ReturnType<typeof createTill>) {
	manualOffline.active = true;
	till.networkOnline.value = false;
	till.serverOnline.value = false;
	(window as any).serverOnline = false;
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("a till comes back online by itself", () => {
	let till: ReturnType<typeof createTill>;

	beforeEach(() => {
		manualOffline.active = false;
		localStorage.clear();
		delete (window as any).serverOnline;
		vi.useFakeTimers();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		// The longest pause, so that the tests below can count on it.
		vi.spyOn(Math, "random").mockReturnValue(1);
	});

	afterEach(() => {
		till?.lifecycle.stop();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("stays online when only the realtime connection drops", async () => {
		stubServer({ application: true });
		till = createTill();
		till.lifecycle.start();
		await settle();

		till.realtime.emit("disconnect");

		expect(till.serverOnline.value).toBe(true);
		expect((window as any).serverOnline).toBe(true);
		await settle();
		expect(till.serverOnline.value).toBe(true);
		expect((window as any).serverOnline).toBe(true);
	});

	it("goes offline when the realtime connection drops and the server does not answer", async () => {
		const server = { application: true };
		stubServer(server);
		till = createTill();
		till.lifecycle.start();
		await settle();

		server.application = false;
		till.realtime.emit("disconnect");
		await settle();

		expect(till.serverOnline.value).toBe(false);
		expect((window as any).serverOnline).toBe(false);
	});

	it("does not take a static file for an answer from the server", async () => {
		stubServer({ application: false, staticFiles: true });
		const vm: any = {
			networkOnline: true,
			serverOnline: true,
			$forceUpdate: vi.fn(),
		};

		await checkNetworkConnectivity.call(vm, { forceImmediate: true });

		expect(vm.serverOnline).toBe(false);
	});

	it.each([
		["the page of a network sign-in", 200, "<html>Sign in</html>"],
		["another application", 200, '{"message":"hello"}'],
		["a missing page", 404, "<html>Not Found</html>"],
		["a proxy that refuses", 403, '{"message":"pong"}'],
	])("does not take %s for the server", async (_, status, body) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { status })),
		);
		const vm: any = {
			networkOnline: true,
			serverOnline: true,
			$forceUpdate: vi.fn(),
		};

		await checkNetworkConnectivity.call(vm, { forceImmediate: true });

		expect(vm.serverOnline).toBe(false);
	});

	it("returns online without any browser event and sends the waiting sales", async () => {
		const server = { application: false };
		stubServer(server);
		till = createTill();
		till.lifecycle.start();
		await settle();
		expect(till.serverOnline.value).toBe(false);
		till.onSyncInvoices.mockClear();

		server.application = true;
		await vi.advanceTimersByTimeAsync(15 * SECOND);

		expect(till.serverOnline.value).toBe(true);
		expect((window as any).serverOnline).toBe(true);
		expect(till.onSyncInvoices).toHaveBeenCalled();
	});

	it("slows down from 15 seconds to at most 1 minute, and starts fast again after a recovery", async () => {
		const server = { application: false };
		stubServer(server);
		let now = 0;
		const checks: number[] = [];
		const networkOnline = ref(true);
		const serverOnline = ref(true);
		till = createTill({
			networkOnline,
			serverOnline,
			checkNetworkConnectivity: vi.fn(async () => {
				checks.push(now);
				networkOnline.value = server.application;
				serverOnline.value = server.application;
			}),
		});
		const run = async (seconds: number) => {
			for (let passed = 0; passed < seconds; passed += 1) {
				now += 1;
				await vi.advanceTimersByTimeAsync(SECOND);
			}
		};

		till.lifecycle.start();
		await settle();
		await run(470);
		expect(checks).toEqual([0, 15, 45, 105, 165, 225, 285, 345, 405, 465]);

		server.application = true;
		await run(120);
		expect(serverOnline.value).toBe(true);
		server.application = false;
		checks.length = 0;
		now = 0;
		window.dispatchEvent(new Event("offline"));
		await run(50);
		expect(checks[0]).toBeLessThanOrEqual(15);
	});

	it("spreads the checks of many tills that lost the server together", async () => {
		let draws = 0;
		vi.mocked(Math.random).mockImplementation(() => (draws++ * 0.37) % 1);
		const start = Date.now();
		const checks: number[][] = Array.from({ length: 20 }, () => []);
		const tills = checks.map((times) => {
			const serverOnline = ref(true);
			return createTill({
				serverOnline,
				checkNetworkConnectivity: async () => {
					times.push(Date.now() - start);
					serverOnline.value = false;
				},
			});
		});
		tills.forEach(({ lifecycle }) => lifecycle.start());

		await vi.advanceTimersByTimeAsync(10 * MINUTE);
		tills.forEach(({ lifecycle }) => lifecycle.stop());

		const perSecond = new Map<number, number>();
		for (const time of checks.flat().filter((time) => time > MINUTE)) {
			const second = Math.floor(time / SECOND);
			perSecond.set(second, (perSecond.get(second) || 0) + 1);
		}
		expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(5);
		for (const times of checks) {
			const pauses = times.slice(1).map((time, i) => time - times[i]!);
			expect(Math.min(...pauses)).toBeGreaterThanOrEqual(7.5 * SECOND);
			expect(Math.max(...pauses)).toBeLessThanOrEqual(MINUTE);
		}
	});

	it("keeps watching the server while the realtime connection is gone", async () => {
		const server = { application: true };
		stubServer(server);
		till = createTill();
		till.lifecycle.start();
		await settle();
		till.realtime.emit("disconnect");
		await settle();
		const connecting = vi.fn();
		const stopWatch = watch(till.serverConnecting, connecting, {
			flush: "sync",
		});

		await vi.advanceTimersByTimeAsync(10 * MINUTE);
		stopWatch();
		expect(till.serverOnline.value).toBe(true);
		// An online till must not show "Checking..." every few seconds.
		expect(connecting).not.toHaveBeenCalled();

		server.application = false;
		await vi.advanceTimersByTimeAsync(30 * SECOND);
		expect(till.serverOnline.value).toBe(false);
	});

	it("restarts a lost realtime connection until it works again", async () => {
		// Frappe's socket client gives up after three attempts.
		const server = { application: true };
		stubServer(server);
		till = createTill();
		const { connect } = till.realtime.socket;
		till.lifecycle.start();
		await settle();
		server.application = false;
		till.realtime.emit("disconnect");
		await settle();
		expect(till.serverOnline.value).toBe(false);

		await vi.advanceTimersByTimeAsync(15 * SECOND);
		expect(connect).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(30 * SECOND);
		expect(connect).toHaveBeenCalledTimes(2);

		// The server answers again, but the realtime connection does not yet.
		server.application = true;
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(till.serverOnline.value).toBe(true);
		connect.mockClear();
		await vi.advanceTimersByTimeAsync(15 * SECOND);
		expect(connect).toHaveBeenCalledTimes(1);

		till.realtime.emit("connect");
		connect.mockClear();
		await vi.advanceTimersByTimeAsync(10 * MINUTE);
		expect(connect).not.toHaveBeenCalled();
	});

	it("restarts a realtime connection that never came up", async () => {
		stubServer({ application: true });
		const realtime = createRealtime(false);
		till = createTill({ realtime });
		till.lifecycle.start();
		await settle();

		await vi.advanceTimersByTimeAsync(15 * SECOND);

		expect(realtime.socket.connect).toHaveBeenCalledTimes(1);
	});

	it("asks an online server about once a minute, and shows nothing, while the realtime connection works", async () => {
		const fetchMock = stubServer({ application: true });
		till = createTill();
		till.lifecycle.start();
		await settle();
		fetchMock.mockClear();
		const connecting = vi.fn();
		const stopWatch = watch(till.serverConnecting, connecting, {
			flush: "sync",
		});

		await vi.advanceTimersByTimeAsync(10 * MINUTE);
		stopWatch();

		const pings = fetchMock.mock.calls.filter(([url]) =>
			String(url).includes("ping"),
		);
		expect(pings.length).toBeGreaterThanOrEqual(9);
		expect(pings.length).toBeLessThanOrEqual(20);
		expect(connecting).not.toHaveBeenCalled();
	});

	it("notices that the application is gone while the realtime connection still works", async () => {
		const server = { application: true };
		stubServer(server);
		till = createTill();
		till.lifecycle.start();
		await settle();

		server.application = false;
		await vi.advanceTimersByTimeAsync(3 * MINUTE);

		expect(till.serverOnline.value).toBe(false);
		expect((window as any).serverOnline).toBe(false);
	});

	it.each(["connect", "reconnect"])(
		"does not take the realtime connection for an answer of the application (%s)",
		async (event) => {
			const server = { application: true };
			stubServer(server);
			till = createTill();
			till.lifecycle.start();
			await settle();
			server.application = false;
			till.realtime.emit("disconnect");
			await settle();
			expect(till.serverOnline.value).toBe(false);
			till.onSyncInvoices.mockClear();

			till.realtime.emit(event);
			await settle();
			expect(till.serverOnline.value).toBe(false);
			expect(till.onSyncInvoices).not.toHaveBeenCalled();

			server.application = true;
			till.realtime.emit(event);
			await settle();
			expect(till.serverOnline.value).toBe(true);
			expect(till.onSyncInvoices).toHaveBeenCalled();
		},
	);

	it("never returns online on its own after somebody chose Go Offline", async () => {
		const fetchMock = stubServer({ application: true });
		till = createTill();
		till.lifecycle.start();
		await settle();
		goOfflineByChoice(till);
		await nextTick();
		fetchMock.mockClear();
		till.onSyncInvoices.mockClear();

		till.realtime.emit("connect");
		till.realtime.emit("reconnect");
		till.realtime.emit("disconnect");
		await vi.advanceTimersByTimeAsync(10 * MINUTE);

		expect(till.serverOnline.value).toBe(false);
		expect(till.networkOnline.value).toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(till.realtime.socket.connect).not.toHaveBeenCalled();
		expect(till.onSyncInvoices).not.toHaveBeenCalled();
	});

	it("ignores a check that was still running when somebody chose Go Offline", async () => {
		let answer: (value: unknown) => void = () => {};
		vi.stubGlobal(
			"fetch",
			vi.fn(
				() =>
					new Promise((resolve) => {
						const previous = answer;
						answer = (value) => {
							previous(value);
							resolve(value);
						};
					}),
			),
		);
		till = createTill();
		till.lifecycle.start();
		await settle();
		goOfflineByChoice(till);

		answer(PONG);
		await settle();

		expect(till.serverOnline.value).toBe(false);
		expect(till.networkOnline.value).toBe(false);
	});

	it("checks at once when somebody chooses Go Online again", async () => {
		stubServer({ application: true });
		till = createTill();
		till.lifecycle.start();
		await settle();
		goOfflineByChoice(till);
		await nextTick();

		// What the layout does for "Go Online".
		manualOffline.active = false;
		till.networkOnline.value = true;
		await settle();

		expect(till.serverOnline.value).toBe(true);
		expect((window as any).serverOnline).toBe(true);
	});

	it("keeps checking when one check never finishes", async () => {
		const check = vi.fn(() => new Promise<void>(() => {}));
		till = createTill({ checkNetworkConnectivity: check });
		till.lifecycle.start();
		till.realtime.emit("disconnect");

		await vi.advanceTimersByTimeAsync(2 * MINUTE);

		expect(check.mock.calls.length).toBeGreaterThanOrEqual(4);
	});

	it("runs one timer only and stops it", async () => {
		const serverOnline = ref(true);
		const check = vi.fn(async () => {
			serverOnline.value = false;
		});
		till = createTill({ serverOnline, checkNetworkConnectivity: check });
		till.lifecycle.start();
		till.lifecycle.start();
		await settle();
		till.realtime.emit("disconnect");
		await settle();
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(vi.getTimerCount()).toBe(1);

		till.lifecycle.stop();
		expect(vi.getTimerCount()).toBe(0);
		check.mockClear();
		await vi.advanceTimersByTimeAsync(10 * MINUTE);
		expect(check).not.toHaveBeenCalled();
	});

	it("does not start again when stopped during a check", async () => {
		let finish: () => void = () => {};
		const check = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		till = createTill({ checkNetworkConnectivity: check });
		till.lifecycle.start();
		finish();
		await settle();
		till.realtime.emit("disconnect");
		expect(check).toHaveBeenCalledTimes(2);

		till.lifecycle.stop();
		finish();
		await settle();

		expect(vi.getTimerCount()).toBe(0);
	});
});
