import type {
	RobotPaymentFetch,
	RobotPaymentRequest,
	RobotPaymentResult,
} from "./types.js";

export type ChargingStationAvailability =
	| "available"
	| "reserved"
	| "contact_verified"
	| "charging"
	| "completed"
	| "stopped"
	| "fault"
	| "offline";

export type ChargingTelemetry = {
	phase: ChargingStationAvailability;
	batteryPercent?: number;
	inputPowerWatts?: number;
	energyDeliveredWh?: number;
	contactDetected?: boolean;
	providerSessionId?: string;
	observedAt: string;
};

export type ChargingPaymentOption = {
	chainName: string;
	network: `${string}:${string}`;
	environment: "testnet" | "mainnet";
	asset: string;
	assetName: string;
	assetDecimals?: number;
	amountAtomic: string;
};

export type ChargingStation = {
	id: string;
	name: string;
	provider: string;
	adapter: "simulator" | "http";
	robotModels: string[];
	dockType: string;
	powerWatts: number;
	energyPackageWh: number;
	availability: ChargingStationAvailability;
	hardware: ChargingTelemetry;
	location?: { latitude: number; longitude: number };
	reservationUrl: string;
	createSessionUrl: string;
	payments: ChargingPaymentOption[];
	gatewayOrigin: string;
};

export type ChargingGatewayDiscovery = {
	schemaVersion: string;
	provider: string;
	stationsUrl: string;
	openapi: string;
	capabilities: {
		discovery: boolean;
		reservations: boolean;
		contactProof: boolean;
		x402: {
			version: number;
			schemes: string[];
			networks: Array<{
				chainName: string;
				network: string;
				environment: "testnet" | "mainnet";
				asset: string;
			}>;
		};
		hardwareAdapters: string[];
	};
};

export type ChargingReservationStatus =
	| "reserved"
	| "contact_verified"
	| "consumed"
	| "expired"
	| "canceled";

export type ChargingReservation = {
	id: string;
	idempotencyKey: string;
	stationId: string;
	robotId: string;
	missionId?: string;
	requestedWh: number;
	status: ChargingReservationStatus;
	contactTelemetry?: ChargingTelemetry;
	contactVerifiedAt?: string;
	sessionId?: string;
	expiresAt: string;
	createdAt: string;
	updatedAt: string;
};

export type ChargingReservationHandle = {
	reservation: ChargingReservation;
	accessToken: string;
	statusUrl: string;
	contactUrl: string;
	createSessionUrl: string;
	created: boolean;
	gatewayOrigin: string;
};

export type ChargingSessionStatus =
	| "settlement_pending"
	| "activation_pending"
	| "payment_failed"
	| "reserved"
	| "contact_verified"
	| "charging"
	| "completed"
	| "stopped"
	| "hardware_failed";

export type ChargingSession = {
	id: string;
	idempotencyKey: string;
	reservationId: string;
	stationId: string;
	robotId: string;
	missionId?: string;
	requestedWh: number;
	status: ChargingSessionStatus;
	paymentStatus: "pending" | "settled" | "failed";
	paymentNetwork?: string;
	paymentAsset?: string;
	paymentTransaction?: string;
	payer?: string;
	telemetry?: ChargingTelemetry;
	compensationRequired: boolean;
	lastError?: string;
	createdAt: string;
	updatedAt: string;
};

export type ChargingSessionHandle = {
	session: ChargingSession;
	accessToken: string;
	statusUrl: string;
	created: boolean;
	gatewayOrigin: string;
	payment: RobotPaymentResult;
};

export interface ChargingPaymentExecutor {
	readonly robotId: string;
	fetch(request: RobotPaymentRequest): Promise<RobotPaymentResult>;
}

export type RobotPosition = { latitude: number; longitude: number };

export type ChargingStationSelection = {
	stationId?: string;
	robotModel: string;
	robotPosition?: RobotPosition;
};

export interface RobotChargingRuntime {
	navigateTo(input: {
		station: ChargingStation;
		missionId?: string;
		signal?: AbortSignal;
	}): Promise<void>;
	dock(input: {
		station: ChargingStation;
		reservation: ChargingReservation;
		missionId?: string;
		signal?: AbortSignal;
	}): Promise<void>;
}

export type ChargingMissionStage =
	| "discovering"
	| "station_selected"
	| "reserved"
	| "navigating"
	| "docking"
	| "contact_verified"
	| "session_started"
	| "charging"
	| "completed"
	| "stopped"
	| "failed";

export type ChargingMissionEvent = {
	stage: ChargingMissionStage;
	timestamp: string;
	station?: ChargingStation;
	reservation?: ChargingReservation;
	session?: ChargingSession;
	error?: unknown;
};

export type ChargingMissionEventHandler = (
	event: Readonly<ChargingMissionEvent>,
) => void | Promise<void>;

export type ChargingWaitTarget = "charging" | "terminal";

export type ChargingWaitOptions = {
	waitUntil?: ChargingWaitTarget;
	pollIntervalMs?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
	onUpdate?: (session: Readonly<ChargingSession>) => void | Promise<void>;
};

export type ChargingMissionOptions = ChargingStationSelection & {
	gatewayUrl: string;
	requestedWh: number;
	missionId?: string;
	runtime: RobotChargingRuntime;
	waitUntil?: ChargingWaitTarget;
	pollIntervalMs?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
	idempotencyKeys?: { reservation?: string; session?: string };
	onEvent?: ChargingMissionEventHandler;
};

export type ChargingMissionResult = {
	station: ChargingStation;
	reservation: ChargingReservationHandle;
	session: ChargingSessionHandle;
};

export type RobotChargingClientOptions = {
	paymentClient: ChargingPaymentExecutor;
	allowedGatewayOrigins?: readonly string[];
	fetch?: RobotPaymentFetch;
	now?: () => Date;
	createIdempotencyKey?: (scope: "reservation" | "session") => string;
	sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
};
