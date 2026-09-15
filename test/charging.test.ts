import { describe, expect, test } from "bun:test";
import {
	type ChargingPaymentExecutor,
	type ChargingSession,
	type ChargingStation,
	createRobotChargingClient,
	RobotChargingError,
} from "../src/index.js";

const gateway = "https://gateway.example";
const now = "2026-09-16T08:00:00.000Z";

function discovery() {
	return {
		schemaVersion: "1.1",
		provider: "Arcon Test",
		stationsUrl: `${gateway}/v1/stations`,
		openapi: `${gateway}/openapi.json`,
		capabilities: {
			discovery: true,
			reservations: true,
			contactProof: true,
			x402: { version: 2, schemes: ["exact"], networks: [] },
			hardwareAdapters: ["simulator"],
		},
	};
}

function station(overrides: Record<string, unknown> = {}) {
	return {
		id: "dock-alpha",
		name: "Dock Alpha",
		provider: "Arcon Test",
		adapter: "simulator",
		robotModels: ["robot-model-a"],
		dockType: "contact-v1",
		powerWatts: 120,
		energyPackageWh: 50,
		availability: "available",
		hardware: { phase: "available", observedAt: now },
		reservationUrl: `${gateway}/v1/stations/dock-alpha/reservations`,
		createSessionUrl: `${gateway}/v1/stations/dock-alpha/sessions`,
		payments: [],
		...overrides,
	};
}

function reservation(status = "reserved") {
	return {
		id: "res_alpha",
		idempotencyKey: "reservation-key-001",
		stationId: "dock-alpha",
		robotId: "robot-01",
		missionId: "mission-01",
		requestedWh: 50,
		status,
		contactTelemetry:
			status === "contact_verified"
				? { phase: "contact_verified", contactDetected: true, observedAt: now }
				: undefined,
		expiresAt: "2026-09-16T08:10:00.000Z",
		createdAt: now,
		updatedAt: now,
	};
}

function session(status: ChargingSession["status"]): ChargingSession {
	return {
		id: "chg_alpha",
		idempotencyKey: "session-key-001",
		reservationId: "res_alpha",
		stationId: "dock-alpha",
		robotId: "robot-01",
		missionId: "mission-01",
		requestedWh: 50,
		status,
		paymentStatus: status === "settlement_pending" ? "pending" : "settled",
		compensationRequired: false,
		createdAt: now,
		updatedAt: now,
	};
}

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("RobotChargingClient", () => {
	test("selects an available compatible station and uses position only locally", async () => {
		const client = createRobotChargingClient({
			paymentClient: {
				robotId: "robot-01",
				fetch: async () => {
					throw new Error("payment should not run");
				},
			},
		});
		const stations = [
			{
				...station({ id: "far", location: { latitude: 20, longitude: 20 } }),
				gatewayOrigin: gateway,
			},
			{
				...station({
					id: "near",
					location: { latitude: 10.1, longitude: 10.1 },
				}),
				gatewayOrigin: gateway,
			},
		] as ChargingStation[];

		const selected = client.selectStation(stations, {
			robotModel: "robot-model-a",
			robotPosition: { latitude: 10, longitude: 10 },
		});

		expect(selected.id).toBe("near");
	});

	test("runs discovery, reservation, docking, payment, and monitoring in order", async () => {
		const requests: Request[] = [];
		const paymentRequests: Parameters<ChargingPaymentExecutor["fetch"]>[0][] =
			[];
		const runtimeCalls: string[] = [];
		const stages: string[] = [];
		let statusReads = 0;
		const paymentClient: ChargingPaymentExecutor = {
			robotId: "robot-01",
			fetch: async (request) => {
				paymentRequests.push(request);
				return {
					paid: true,
					traceId: "arp_charge",
					response: json(
						{
							session: session("settlement_pending"),
							accessToken: "session-secret",
							statusUrl: `${gateway}/v1/sessions/chg_alpha`,
							created: true,
						},
						202,
					),
				};
			},
		};
		const client = createRobotChargingClient({
			paymentClient,
			createIdempotencyKey: (scope) => `${scope}-key-001`,
			now: () => new Date(now),
			sleep: async () => {},
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request);
				const path = new URL(request.url).pathname;
				if (path === "/.well-known/arcon-charging.json") {
					return json(discovery());
				}
				if (path === "/v1/stations" && request.method === "GET") {
					return json({ stations: [station()] });
				}
				if (path.endsWith("/reservations")) {
					return json(
						{
							reservation: reservation(),
							accessToken: "reservation-secret",
							statusUrl: `${gateway}/v1/reservations/res_alpha`,
							contactUrl: `${gateway}/v1/reservations/res_alpha/contact`,
							createSessionUrl: `${gateway}/v1/stations/dock-alpha/sessions`,
							created: true,
						},
						201,
					);
				}
				if (path.endsWith("/contact")) {
					return json({ reservation: reservation("contact_verified") });
				}
				if (path === "/v1/sessions/chg_alpha") {
					statusReads += 1;
					return json({
						session: session(statusReads === 1 ? "charging" : "completed"),
					});
				}
				throw new Error(`Unexpected request ${request.method} ${path}`);
			},
		});

		const result = await client.runMission({
			gatewayUrl: gateway,
			robotModel: "robot-model-a",
			requestedWh: 50,
			missionId: "mission-01",
			runtime: {
				navigateTo: async () => {
					runtimeCalls.push("navigate");
				},
				dock: async () => {
					runtimeCalls.push("dock");
				},
			},
			pollIntervalMs: 0,
			onEvent: (event) => {
				stages.push(event.stage);
			},
		});

		expect(result.session.session.status).toBe("completed");
		expect(runtimeCalls).toEqual(["navigate", "dock"]);
		expect(stages).toEqual([
			"discovering",
			"station_selected",
			"reserved",
			"navigating",
			"docking",
			"contact_verified",
			"session_started",
			"charging",
			"completed",
		]);
		expect(paymentRequests).toHaveLength(1);
		expect(paymentRequests[0]?.context).toEqual({
			purpose: "charging",
			missionId: "mission-01",
			idempotencyKey: "session-key-001",
		});
		const paidRequest = new Request(
			paymentRequests[0]?.input as RequestInfo,
			paymentRequests[0]?.init,
		);
		expect(paidRequest.headers.get("Authorization")).toBe(
			"Bearer reservation-secret",
		);
		expect(await paidRequest.json()).toEqual({ reservationId: "res_alpha" });
		const reserveRequest = requests.find((request) =>
			request.url.endsWith("/reservations"),
		);
		expect(await reserveRequest?.clone().json()).toEqual({
			robotId: "robot-01",
			missionId: "mission-01",
			requestedWh: 50,
		});
		expect(requests.every((request) => request.redirect === "manual")).toBe(
			true,
		);
	});

	test("rejects cross-origin workflow URLs before sending robot data", async () => {
		const requestedUrls: string[] = [];
		const client = createRobotChargingClient({
			paymentClient: {
				robotId: "robot-01",
				fetch: async () => {
					throw new Error("payment should not run");
				},
			},
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requestedUrls.push(request.url);
				return request.url.endsWith("arcon-charging.json")
					? json(discovery())
					: json({
							stations: [
								station({
									reservationUrl:
										"https://untrusted.example/capture-robot-data",
								}),
							],
						});
			},
		});

		await expect(client.listStations(gateway)).rejects.toMatchObject({
			code: "untrusted_gateway_url",
		});
		expect(requestedUrls).toEqual([
			`${gateway}/.well-known/arcon-charging.json`,
			`${gateway}/v1/stations`,
		]);
	});

	test("never pays when physical contact verification fails", async () => {
		let paymentCalls = 0;
		const client = createRobotChargingClient({
			paymentClient: {
				robotId: "robot-01",
				fetch: async () => {
					paymentCalls += 1;
					throw new Error("payment should not run");
				},
			},
			fetch: async (input, init) => {
				const request = new Request(input, init);
				const path = new URL(request.url).pathname;
				if (path.endsWith("arcon-charging.json")) return json(discovery());
				if (path === "/v1/stations") return json({ stations: [station()] });
				if (path.endsWith("/reservations")) {
					return json({
						reservation: reservation(),
						accessToken: "reservation-secret",
						statusUrl: `${gateway}/v1/reservations/res_alpha`,
						contactUrl: `${gateway}/v1/reservations/res_alpha/contact`,
						createSessionUrl: `${gateway}/v1/stations/dock-alpha/sessions`,
						created: true,
					});
				}
				return json({ error: "contact_not_verified" }, 409);
			},
		});

		try {
			await client.runMission({
				gatewayUrl: gateway,
				robotModel: "robot-model-a",
				requestedWh: 50,
				runtime: { navigateTo: async () => {}, dock: async () => {} },
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(RobotChargingError);
			expect((error as RobotChargingError).responseStatus).toBe(409);
		}
		expect(paymentCalls).toBe(0);
	});

	test("fails closed when a gateway claims contact success without proof", async () => {
		let paymentCalls = 0;
		const client = createRobotChargingClient({
			paymentClient: {
				robotId: "robot-01",
				fetch: async () => {
					paymentCalls += 1;
					throw new Error("payment should not run");
				},
			},
			fetch: async (input, init) => {
				const request = new Request(input, init);
				const path = new URL(request.url).pathname;
				if (path.endsWith("arcon-charging.json")) return json(discovery());
				if (path === "/v1/stations") return json({ stations: [station()] });
				if (path.endsWith("/reservations")) {
					return json({
						reservation: reservation(),
						accessToken: "reservation-secret",
						statusUrl: `${gateway}/v1/reservations/res_alpha`,
						contactUrl: `${gateway}/v1/reservations/res_alpha/contact`,
						createSessionUrl: `${gateway}/v1/stations/dock-alpha/sessions`,
						created: true,
					});
				}
				return json({ reservation: reservation("reserved") });
			},
		});

		await expect(
			client.runMission({
				gatewayUrl: gateway,
				robotModel: "robot-model-a",
				requestedWh: 50,
				runtime: { navigateTo: async () => {}, dock: async () => {} },
			}),
		).rejects.toMatchObject({ code: "invalid_gateway_response" });
		expect(paymentCalls).toBe(0);
	});
});
