import { RobotChargingError } from "./charging-errors.js";
import type {
	ChargingGatewayDiscovery,
	ChargingMissionEvent,
	ChargingMissionOptions,
	ChargingMissionResult,
	ChargingReservation,
	ChargingReservationHandle,
	ChargingSession,
	ChargingSessionHandle,
	ChargingStation,
	ChargingStationSelection,
	ChargingWaitOptions,
	RobotChargingClientOptions,
	RobotPosition,
} from "./charging-types.js";

const terminalStatuses = new Set<ChargingSession["status"]>([
	"payment_failed",
	"completed",
	"stopped",
	"hardware_failed",
]);
const reservationStatuses = new Set<ChargingReservation["status"]>([
	"reserved",
	"contact_verified",
	"consumed",
	"expired",
	"canceled",
]);
const sessionStatuses = new Set<ChargingSession["status"]>([
	"settlement_pending",
	"activation_pending",
	"payment_failed",
	"reserved",
	"contact_verified",
	"charging",
	"completed",
	"stopped",
	"hardware_failed",
]);

function defaultIdempotencyKey(scope: "reservation" | "session") {
	return `arcon-${scope}-${globalThis.crypto.randomUUID()}`;
}

function defaultSleep(milliseconds: number, signal?: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(signal?.reason);
		};
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, milliseconds);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireRecord(
	value: unknown,
	field: string,
	responseBody?: unknown,
): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new RobotChargingError(
			"invalid_gateway_response",
			`The gateway response is missing ${field}.`,
			{ responseBody },
		);
	}
	return value;
}

function requireString(
	value: unknown,
	field: string,
	responseBody?: unknown,
): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new RobotChargingError(
			"invalid_gateway_response",
			`The gateway response is missing ${field}.`,
			{ responseBody },
		);
	}
	return value;
}

function parseReservation(value: unknown, responseBody: unknown) {
	const reservation = requireRecord(value, "reservation", responseBody);
	requireString(reservation.id, "reservation.id", responseBody);
	const status = requireString(
		reservation.status,
		"reservation.status",
		responseBody,
	);
	if (!reservationStatuses.has(status as ChargingReservation["status"])) {
		throw new RobotChargingError(
			"invalid_gateway_response",
			`The gateway returned an unsupported reservation status: ${status}.`,
			{ responseBody },
		);
	}
	requireString(reservation.expiresAt, "reservation.expiresAt", responseBody);
	return reservation as ChargingReservation;
}

function parseSession(value: unknown, responseBody: unknown) {
	const session = requireRecord(value, "session", responseBody);
	requireString(session.id, "session.id", responseBody);
	const status = requireString(session.status, "session.status", responseBody);
	if (!sessionStatuses.has(status as ChargingSession["status"])) {
		throw new RobotChargingError(
			"invalid_gateway_response",
			`The gateway returned an unsupported charging status: ${status}.`,
			{ responseBody },
		);
	}
	requireString(session.paymentStatus, "session.paymentStatus", responseBody);
	return session as ChargingSession;
}

function coordinatesAreValid(position: RobotPosition) {
	return (
		Number.isFinite(position.latitude) &&
		position.latitude >= -90 &&
		position.latitude <= 90 &&
		Number.isFinite(position.longitude) &&
		position.longitude >= -180 &&
		position.longitude <= 180
	);
}

function distanceMeters(a: RobotPosition, b: RobotPosition) {
	const radians = (degrees: number) => (degrees * Math.PI) / 180;
	const latitudeDelta = radians(b.latitude - a.latitude);
	const longitudeDelta = radians(b.longitude - a.longitude);
	const startLatitude = radians(a.latitude);
	const endLatitude = radians(b.latitude);
	const haversine =
		Math.sin(latitudeDelta / 2) ** 2 +
		Math.cos(startLatitude) *
			Math.cos(endLatitude) *
			Math.sin(longitudeDelta / 2) ** 2;
	return (
		6_371_000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine))
	);
}

export class RobotChargingClient {
	private readonly paymentClient: RobotChargingClientOptions["paymentClient"];
	private readonly fetchImplementation: NonNullable<
		RobotChargingClientOptions["fetch"]
	>;
	private readonly allowedOrigins: Set<string>;
	private readonly now: () => Date;
	private readonly createIdempotencyKey: (
		scope: "reservation" | "session",
	) => string;
	private readonly sleep: (
		milliseconds: number,
		signal?: AbortSignal,
	) => Promise<void>;

	constructor(options: RobotChargingClientOptions) {
		this.paymentClient = options.paymentClient;
		this.fetchImplementation =
			options.fetch ?? globalThis.fetch.bind(globalThis);
		this.now = options.now ?? (() => new Date());
		this.createIdempotencyKey =
			options.createIdempotencyKey ?? defaultIdempotencyKey;
		this.sleep = options.sleep ?? defaultSleep;
		this.allowedOrigins = new Set(
			(options.allowedGatewayOrigins ?? []).map((origin) =>
				this.parseOrigin(origin),
			),
		);
	}

	async discover(
		gatewayUrl: string,
		signal?: AbortSignal,
	): Promise<ChargingGatewayDiscovery> {
		const baseUrl = this.parseUrl(gatewayUrl, "gatewayUrl");
		const discoveryUrl = new URL("/.well-known/arcon-charging.json", baseUrl);
		const body = await this.fetchJson(discoveryUrl, { signal });
		const discovery = requireRecord(body, "discovery document", body);
		const stationsUrl = this.assertTrustedUrl(
			requireString(discovery.stationsUrl, "stationsUrl", body),
			baseUrl.origin,
		);
		const openapi = this.assertTrustedUrl(
			requireString(discovery.openapi, "openapi", body),
			baseUrl.origin,
		);
		const capabilities = requireRecord(
			discovery.capabilities,
			"capabilities",
			body,
		);
		const x402 = requireRecord(capabilities.x402, "capabilities.x402", body);
		if (
			capabilities.reservations !== true ||
			capabilities.contactProof !== true ||
			x402.version !== 2
		) {
			throw new RobotChargingError(
				"invalid_gateway_response",
				"The gateway does not support reservations, contact proof, and x402 v2.",
				{ responseBody: body },
			);
		}

		return {
			...(discovery as ChargingGatewayDiscovery),
			stationsUrl: stationsUrl.href,
			openapi: openapi.href,
		};
	}

	async listStations(
		gatewayUrl: string,
		signal?: AbortSignal,
	): Promise<ChargingStation[]> {
		const gatewayOrigin = this.parseUrl(gatewayUrl, "gatewayUrl").origin;
		const discovery = await this.discover(gatewayUrl, signal);
		const stationsUrl = this.assertTrustedUrl(
			discovery.stationsUrl,
			gatewayOrigin,
		);
		const body = await this.fetchJson(stationsUrl, { signal });
		const payload = requireRecord(body, "station list", body);
		if (!Array.isArray(payload.stations)) {
			throw new RobotChargingError(
				"invalid_gateway_response",
				"The gateway response does not contain a station list.",
				{ responseBody: body },
			);
		}

		return payload.stations.map((value, index) => {
			const station = requireRecord(value, `stations[${index}]`, body);
			requireString(station.id, `stations[${index}].id`, body);
			requireString(
				station.availability,
				`stations[${index}].availability`,
				body,
			);
			if (
				!Array.isArray(station.robotModels) ||
				!station.robotModels.every((model) => typeof model === "string")
			) {
				throw new RobotChargingError(
					"invalid_gateway_response",
					`The gateway response contains invalid stations[${index}].robotModels.`,
					{ responseBody: body },
				);
			}
			const reservationUrl = this.assertTrustedUrl(
				requireString(
					station.reservationUrl,
					`stations[${index}].reservationUrl`,
					body,
				),
				stationsUrl.origin,
			);
			const createSessionUrl = this.assertTrustedUrl(
				requireString(
					station.createSessionUrl,
					`stations[${index}].createSessionUrl`,
					body,
				),
				stationsUrl.origin,
			);
			return {
				...(station as unknown as Omit<ChargingStation, "gatewayOrigin">),
				reservationUrl: reservationUrl.href,
				createSessionUrl: createSessionUrl.href,
				gatewayOrigin: stationsUrl.origin,
			};
		});
	}

	selectStation(
		stations: readonly ChargingStation[],
		selection: ChargingStationSelection,
	): ChargingStation {
		if (
			selection.robotPosition &&
			!coordinatesAreValid(selection.robotPosition)
		) {
			throw new RobotChargingError(
				"configuration_error",
				"robotPosition must contain valid latitude and longitude values.",
			);
		}

		const compatible = stations.filter(
			(station) =>
				station.availability === "available" &&
				station.robotModels.includes(selection.robotModel) &&
				(!selection.stationId || station.id === selection.stationId),
		);
		if (compatible.length === 0) {
			throw new RobotChargingError(
				"no_compatible_station",
				"No available charging station matches this robot.",
			);
		}
		if (!selection.robotPosition) {
			return compatible[0] as ChargingStation;
		}

		const robotPosition = selection.robotPosition;
		return [...compatible].sort((left, right) => {
			if (!left.location && !right.location) return 0;
			if (!left.location) return 1;
			if (!right.location) return -1;
			return (
				distanceMeters(robotPosition, left.location) -
				distanceMeters(robotPosition, right.location)
			);
		})[0] as ChargingStation;
	}

	async reserve(
		station: ChargingStation,
		input: {
			requestedWh: number;
			missionId?: string;
			idempotencyKey?: string;
			signal?: AbortSignal;
		},
	): Promise<ChargingReservationHandle> {
		const reservationUrl = this.assertTrustedUrl(
			station.reservationUrl,
			station.gatewayOrigin,
		);
		const body = await this.fetchJson(reservationUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Idempotency-Key":
					input.idempotencyKey ?? this.createIdempotencyKey("reservation"),
			},
			body: JSON.stringify({
				robotId: this.paymentClient.robotId,
				missionId: input.missionId,
				requestedWh: input.requestedWh,
			}),
			signal: input.signal,
		});
		const payload = requireRecord(body, "reservation response", body);
		const accessToken = requireString(payload.accessToken, "accessToken", body);
		return {
			reservation: parseReservation(payload.reservation, body),
			accessToken,
			statusUrl: this.assertTrustedUrl(
				requireString(payload.statusUrl, "statusUrl", body),
				station.gatewayOrigin,
			).href,
			contactUrl: this.assertTrustedUrl(
				requireString(payload.contactUrl, "contactUrl", body),
				station.gatewayOrigin,
			).href,
			createSessionUrl: this.assertTrustedUrl(
				requireString(payload.createSessionUrl, "createSessionUrl", body),
				station.gatewayOrigin,
			).href,
			created: payload.created === true,
			gatewayOrigin: station.gatewayOrigin,
		};
	}

	async verifyContact(
		handle: ChargingReservationHandle,
		signal?: AbortSignal,
	): Promise<ChargingReservationHandle> {
		const body = await this.fetchJson(
			this.assertTrustedUrl(handle.contactUrl, handle.gatewayOrigin),
			{
				method: "POST",
				headers: { Authorization: `Bearer ${handle.accessToken}` },
				signal,
			},
		);
		const payload = requireRecord(body, "contact response", body);
		const reservation = parseReservation(payload.reservation, body);
		if (
			reservation.status !== "contact_verified" ||
			reservation.contactTelemetry?.contactDetected !== true
		) {
			throw new RobotChargingError(
				"invalid_gateway_response",
				"The gateway did not provide proof of physical charging contact.",
				{ responseBody: body },
			);
		}
		return {
			...handle,
			reservation,
		};
	}

	async startCharging(
		handle: ChargingReservationHandle,
		input: {
			missionId?: string;
			idempotencyKey?: string;
			signal?: AbortSignal;
		},
	): Promise<ChargingSessionHandle> {
		this.throwIfAborted(input.signal);
		const payment = await this.paymentClient.fetch({
			input: this.assertTrustedUrl(
				handle.createSessionUrl,
				handle.gatewayOrigin,
			),
			init: {
				method: "POST",
				headers: {
					Authorization: `Bearer ${handle.accessToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ reservationId: handle.reservation.id }),
				signal: input.signal,
			},
			context: {
				purpose: "charging",
				missionId: input.missionId,
				idempotencyKey:
					input.idempotencyKey ?? this.createIdempotencyKey("session"),
			},
		});
		const body = await this.readJsonResponse(payment.response.clone());
		if (!payment.response.ok) {
			throw new RobotChargingError(
				"gateway_rejected",
				"The gateway rejected the charging session.",
				{
					responseStatus: payment.response.status,
					responseBody: body,
				},
			);
		}
		const payload = requireRecord(body, "charging session response", body);
		return {
			session: parseSession(payload.session, body),
			accessToken: requireString(payload.accessToken, "accessToken", body),
			statusUrl: this.assertTrustedUrl(
				requireString(payload.statusUrl, "statusUrl", body),
				handle.gatewayOrigin,
			).href,
			created: payload.created === true,
			gatewayOrigin: handle.gatewayOrigin,
			payment,
		};
	}

	async getSession(
		handle: ChargingSessionHandle,
		signal?: AbortSignal,
	): Promise<ChargingSessionHandle> {
		const body = await this.fetchJson(
			this.assertTrustedUrl(handle.statusUrl, handle.gatewayOrigin),
			{
				headers: { Authorization: `Bearer ${handle.accessToken}` },
				signal,
			},
		);
		const payload = requireRecord(body, "session status response", body);
		return { ...handle, session: parseSession(payload.session, body) };
	}

	async stop(
		handle: ChargingSessionHandle,
		signal?: AbortSignal,
	): Promise<ChargingSessionHandle> {
		const stopUrl = this.assertTrustedUrl(
			`${handle.statusUrl.replace(/\/+$/, "")}/stop`,
			handle.gatewayOrigin,
		);
		const body = await this.fetchJson(stopUrl, {
			method: "POST",
			headers: { Authorization: `Bearer ${handle.accessToken}` },
			signal,
		});
		const payload = requireRecord(body, "stop response", body);
		return { ...handle, session: parseSession(payload.session, body) };
	}

	async waitForSession(
		handle: ChargingSessionHandle,
		options: ChargingWaitOptions = {},
	): Promise<ChargingSessionHandle> {
		const waitUntil = options.waitUntil ?? "terminal";
		const pollIntervalMs = options.pollIntervalMs ?? 2_000;
		const timeoutMs = options.timeoutMs ?? 60 * 60 * 1_000;
		if (pollIntervalMs < 0 || timeoutMs <= 0) {
			throw new RobotChargingError(
				"configuration_error",
				"Polling interval must be non-negative and timeout must be positive.",
			);
		}

		const deadline = this.now().getTime() + timeoutMs;
		let current = handle;
		while (true) {
			this.throwIfAborted(options.signal);
			if (
				terminalStatuses.has(current.session.status) ||
				(waitUntil === "charging" && current.session.status === "charging")
			) {
				return current;
			}
			if (this.now().getTime() >= deadline) {
				throw new RobotChargingError(
					"mission_timeout",
					"The charging session did not reach the requested state before timeout.",
				);
			}
			try {
				await this.sleep(pollIntervalMs, options.signal);
			} catch (error) {
				if (options.signal?.aborted) {
					throw new RobotChargingError(
						"mission_aborted",
						"The charging mission was aborted.",
						{ cause: error },
					);
				}
				throw error;
			}
			current = await this.getSession(current, options.signal);
			await options.onUpdate?.(current.session);
		}
	}

	async runMission(
		options: ChargingMissionOptions,
	): Promise<ChargingMissionResult> {
		let station: ChargingStation | undefined;
		let reservation: ChargingReservationHandle | undefined;
		let session: ChargingSessionHandle | undefined;
		let emittedSessionStage: "charging" | undefined;
		const emit = async (event: Omit<ChargingMissionEvent, "timestamp">) => {
			await options.onEvent?.({
				...event,
				timestamp: this.now().toISOString(),
			});
		};

		try {
			this.throwIfAborted(options.signal);
			await emit({ stage: "discovering" });
			const stations = await this.listStations(
				options.gatewayUrl,
				options.signal,
			);
			station = this.selectStation(stations, options);
			await emit({ stage: "station_selected", station });

			reservation = await this.reserve(station, {
				requestedWh: options.requestedWh,
				missionId: options.missionId,
				idempotencyKey: options.idempotencyKeys?.reservation,
				signal: options.signal,
			});
			await emit({
				stage: "reserved",
				station,
				reservation: reservation.reservation,
			});

			await emit({
				stage: "navigating",
				station,
				reservation: reservation.reservation,
			});
			await options.runtime.navigateTo({
				station,
				missionId: options.missionId,
				signal: options.signal,
			});
			this.throwIfAborted(options.signal);

			await emit({
				stage: "docking",
				station,
				reservation: reservation.reservation,
			});
			await options.runtime.dock({
				station,
				reservation: reservation.reservation,
				missionId: options.missionId,
				signal: options.signal,
			});
			this.throwIfAborted(options.signal);

			reservation = await this.verifyContact(reservation, options.signal);
			await emit({
				stage: "contact_verified",
				station,
				reservation: reservation.reservation,
			});

			session = await this.startCharging(reservation, {
				missionId: options.missionId,
				idempotencyKey: options.idempotencyKeys?.session,
				signal: options.signal,
			});
			await emit({
				stage: "session_started",
				station,
				reservation: reservation.reservation,
				session: session.session,
			});

			let lastStatus = session.session.status;
			session = await this.waitForSession(session, {
				waitUntil: options.waitUntil,
				pollIntervalMs: options.pollIntervalMs,
				timeoutMs: options.timeoutMs,
				signal: options.signal,
				onUpdate: async (updated) => {
					if (updated.status === lastStatus) return;
					lastStatus = updated.status;
					if (updated.status === "charging") {
						emittedSessionStage = "charging";
						await emit({
							stage: "charging",
							station,
							reservation: reservation?.reservation,
							session: updated,
						});
					}
				},
			});

			if (
				session.session.status === "payment_failed" ||
				session.session.status === "hardware_failed"
			) {
				throw new RobotChargingError(
					"session_failed",
					session.session.lastError ?? "The charging session failed.",
				);
			}
			const finalStage =
				session.session.status === "completed"
					? "completed"
					: session.session.status === "stopped"
						? "stopped"
						: session.session.status === "charging"
							? "charging"
							: undefined;
			if (finalStage && finalStage !== emittedSessionStage) {
				await emit({
					stage: finalStage,
					station,
					reservation: reservation.reservation,
					session: session.session,
				});
			}
			return { station, reservation, session };
		} catch (error) {
			await emit({
				stage: "failed",
				station,
				reservation: reservation?.reservation,
				session: session?.session,
				error,
			});
			throw error;
		}
	}

	private parseOrigin(value: string) {
		return this.parseUrl(value, "allowedGatewayOrigins").origin;
	}

	private parseUrl(value: string, field: string) {
		try {
			const url = new URL(value);
			if (url.protocol !== "https:" && url.protocol !== "http:") {
				throw new Error("unsupported protocol");
			}
			return url;
		} catch (error) {
			throw new RobotChargingError(
				"configuration_error",
				`${field} must be an absolute HTTP URL.`,
				{ cause: error },
			);
		}
	}

	private assertTrustedUrl(value: string, expectedOrigin: string) {
		const url = this.parseUrl(value, "gateway URL");
		if (url.origin !== expectedOrigin && !this.allowedOrigins.has(url.origin)) {
			throw new RobotChargingError(
				"untrusted_gateway_url",
				`The gateway attempted to move the charging flow to ${url.origin}.`,
			);
		}
		return url;
	}

	private async fetchJson(url: URL, init: RequestInit = {}) {
		this.throwIfAborted(init.signal ?? undefined);
		let response: Response;
		try {
			response = await this.fetchImplementation(url, {
				...init,
				redirect: "manual",
				headers: {
					Accept: "application/json",
					...Object.fromEntries(new Headers(init.headers).entries()),
				},
			});
		} catch (error) {
			if (init.signal?.aborted) {
				throw new RobotChargingError(
					"mission_aborted",
					"The charging mission was aborted.",
					{ cause: error },
				);
			}
			throw new RobotChargingError(
				"gateway_request_failed",
				`The charging gateway request to ${url.origin} failed.`,
				{ cause: error },
			);
		}
		const body = await this.readJsonResponse(response);
		if (!response.ok) {
			throw new RobotChargingError(
				"gateway_rejected",
				`The charging gateway returned HTTP ${response.status}.`,
				{ responseStatus: response.status, responseBody: body },
			);
		}
		return body;
	}

	private async readJsonResponse(response: Response) {
		try {
			return await response.json();
		} catch (error) {
			throw new RobotChargingError(
				"invalid_gateway_response",
				"The charging gateway did not return valid JSON.",
				{ cause: error, responseStatus: response.status },
			);
		}
	}

	private throwIfAborted(signal?: AbortSignal) {
		if (signal?.aborted) {
			throw new RobotChargingError(
				"mission_aborted",
				"The charging mission was aborted.",
				{ cause: signal.reason },
			);
		}
	}
}

export function createRobotChargingClient(options: RobotChargingClientOptions) {
	return new RobotChargingClient(options);
}
