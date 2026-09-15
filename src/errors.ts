import type {
	RobotPaymentPolicyDecision,
	RobotPaymentReceipt,
} from "./types.js";

export type RobotPaymentErrorCode =
	| "approval_denied"
	| "configuration_error"
	| "invalid_payment_required"
	| "ledger_write_failed"
	| "payment_outcome_unknown"
	| "policy_denied"
	| "unsupported_protocol";

export class RobotPaymentError extends Error {
	readonly code: RobotPaymentErrorCode;
	readonly receipt?: RobotPaymentReceipt;

	constructor(
		code: RobotPaymentErrorCode,
		message: string,
		options?: { cause?: unknown; receipt?: RobotPaymentReceipt },
	) {
		super(message, { cause: options?.cause });
		this.name = "RobotPaymentError";
		this.code = code;
		this.receipt = options?.receipt;
	}
}

export class RobotPaymentPolicyError extends RobotPaymentError {
	readonly decision: RobotPaymentPolicyDecision;

	constructor(message: string, decision: RobotPaymentPolicyDecision) {
		super("policy_denied", message);
		this.name = "RobotPaymentPolicyError";
		this.decision = decision;
	}
}
