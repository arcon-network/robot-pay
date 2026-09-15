import type {
	PaymentRequired,
	PaymentRequirements,
	SettleResponse,
} from "@x402/core/types";
import type { ClientEvmSigner } from "@x402/evm";

export type RobotPaymentContext = {
	purpose: string;
	idempotencyKey?: string;
	missionId?: string;
};

export type RobotPaymentRule = {
	id: string;
	network: `${string}:${string}`;
	asset: string;
	maxAmountPerPayment: string;
	maxAmountPerWindow?: string;
	maxPaymentsPerWindow?: number;
	windowMs?: number;
};

export type ResourceUrlMatch = "exact" | "origin-and-path" | "origin" | "none";

export type RobotPaymentPolicy = {
	allowedOrigins: readonly string[];
	allowedPurposes: readonly string[];
	allowedRecipients: readonly string[];
	paymentRules: readonly RobotPaymentRule[];
	requireIdempotencyKey?: boolean;
	resourceUrlMatch?: ResourceUrlMatch;
};

export type RobotPaymentViolationCode =
	| "amount_exceeds_limit"
	| "asset_not_allowed"
	| "budget_exceeded"
	| "duplicate_request"
	| "idempotency_key_required"
	| "invalid_amount"
	| "network_not_allowed"
	| "origin_not_allowed"
	| "payment_rate_exceeded"
	| "purpose_not_allowed"
	| "recipient_not_allowed"
	| "resource_url_mismatch"
	| "unsupported_payment";

export type RobotPaymentViolation = {
	code: RobotPaymentViolationCode;
	message: string;
	ruleId?: string;
};

export type RobotPaymentPolicyDecision = {
	allowed: boolean;
	violations: RobotPaymentViolation[];
};

export type RobotPaymentQuote = {
	traceId: string;
	robotId: string;
	purpose: string;
	missionId?: string;
	resource: PaymentRequired["resource"];
	requirement: PaymentRequirements;
	ruleId: string;
};

export type RobotPaymentApproval = (
	quote: Readonly<RobotPaymentQuote>,
) => boolean | Promise<boolean>;

export type RobotPaymentReceiptStatus =
	| "settled"
	| "submitted"
	| "rejected"
	| "outcome_unknown";

export type RobotPaymentReceipt = {
	traceId: string;
	robotId: string;
	purpose: string;
	missionId?: string;
	idempotencyKey: string;
	status: RobotPaymentReceiptStatus;
	network: string;
	asset: string;
	amountAtomic: string;
	payTo: string;
	transaction?: string;
	payer?: string;
	responseStatus?: number;
	createdAt: string;
};

export type RobotPaymentResult = {
	response: Response;
	paid: boolean;
	traceId: string;
	quote?: RobotPaymentQuote;
	receipt?: RobotPaymentReceipt;
	settlement?: SettleResponse;
};

export type RobotSpendRecord = RobotPaymentReceipt;

export type RobotSpendQuery = {
	robotId: string;
	network: string;
	asset: string;
	since: Date;
};

export type RobotSpendUsage = {
	amountAtomic: string;
	paymentCount: number;
};

export interface RobotPaymentLedger {
	findByIdempotencyKey(
		robotId: string,
		idempotencyKey: string,
	): Promise<RobotSpendRecord | undefined>;
	getUsage(query: RobotSpendQuery): Promise<RobotSpendUsage>;
	record(record: RobotSpendRecord): Promise<void>;
}

export type RobotPaymentFetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;

export type RobotPaymentRequest = {
	input: RequestInfo | URL;
	init?: RequestInit;
	context: RobotPaymentContext;
};

export type RobotPaymentClientOptions = {
	robotId: string;
	signer: ClientEvmSigner;
	policy: RobotPaymentPolicy;
	approvePayment?: RobotPaymentApproval;
	ledger?: RobotPaymentLedger;
	fetch?: RobotPaymentFetch;
	now?: () => Date;
	createTraceId?: () => string;
};
