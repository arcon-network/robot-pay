export type RobotChargingErrorCode =
	| "configuration_error"
	| "gateway_request_failed"
	| "gateway_rejected"
	| "invalid_gateway_response"
	| "mission_aborted"
	| "mission_timeout"
	| "no_compatible_station"
	| "session_failed"
	| "untrusted_gateway_url";

export class RobotChargingError extends Error {
	readonly code: RobotChargingErrorCode;
	readonly responseStatus?: number;
	readonly responseBody?: unknown;

	constructor(
		code: RobotChargingErrorCode,
		message: string,
		options?: {
			cause?: unknown;
			responseStatus?: number;
			responseBody?: unknown;
		},
	) {
		super(message, { cause: options?.cause });
		this.name = "RobotChargingError";
		this.code = code;
		this.responseStatus = options?.responseStatus;
		this.responseBody = options?.responseBody;
	}
}
