import type { PaymentRequirements } from "@x402/core/types";
import { RobotPaymentError } from "./errors.js";
import type {
	ResourceUrlMatch,
	RobotPaymentContext,
	RobotPaymentPolicy,
	RobotPaymentPolicyDecision,
	RobotPaymentRule,
	RobotPaymentViolation,
} from "./types.js";

function parsePositiveAtomicAmount(value: string, field: string): bigint {
	try {
		const amount = BigInt(value);
		if (amount <= 0n) {
			throw new Error("not positive");
		}
		return amount;
	} catch {
		throw new RobotPaymentError(
			"configuration_error",
			`${field} must be a positive integer in atomic token units.`,
		);
	}
}

function normalizeOrigin(origin: string): string {
	try {
		return new URL(origin).origin;
	} catch {
		throw new RobotPaymentError(
			"configuration_error",
			`Invalid allowed origin: ${origin}`,
		);
	}
}

export function validateRobotPaymentPolicy(policy: RobotPaymentPolicy): void {
	if (policy.allowedOrigins.length === 0) {
		throw new RobotPaymentError(
			"configuration_error",
			"At least one allowed origin is required.",
		);
	}
	if (policy.allowedPurposes.length === 0) {
		throw new RobotPaymentError(
			"configuration_error",
			"At least one allowed purpose is required.",
		);
	}
	if (policy.allowedRecipients.length === 0) {
		throw new RobotPaymentError(
			"configuration_error",
			"At least one allowed payment recipient is required.",
		);
	}
	if (policy.paymentRules.length === 0) {
		throw new RobotPaymentError(
			"configuration_error",
			"At least one payment rule is required.",
		);
	}

	for (const origin of policy.allowedOrigins) {
		normalizeOrigin(origin);
	}

	const scopes = new Set<string>();
	for (const rule of policy.paymentRules) {
		if (!rule.id.trim()) {
			throw new RobotPaymentError(
				"configuration_error",
				"Every payment rule must have an id.",
			);
		}
		parsePositiveAtomicAmount(
			rule.maxAmountPerPayment,
			`${rule.id}.maxAmountPerPayment`,
		);

		const hasWindowLimit =
			rule.maxAmountPerWindow !== undefined ||
			rule.maxPaymentsPerWindow !== undefined;
		if (hasWindowLimit && (!rule.windowMs || rule.windowMs <= 0)) {
			throw new RobotPaymentError(
				"configuration_error",
				`${rule.id}.windowMs must be positive when a window limit is set.`,
			);
		}
		if (rule.maxAmountPerWindow !== undefined) {
			parsePositiveAtomicAmount(
				rule.maxAmountPerWindow,
				`${rule.id}.maxAmountPerWindow`,
			);
		}
		if (
			rule.maxPaymentsPerWindow !== undefined &&
			(!Number.isInteger(rule.maxPaymentsPerWindow) ||
				rule.maxPaymentsPerWindow <= 0)
		) {
			throw new RobotPaymentError(
				"configuration_error",
				`${rule.id}.maxPaymentsPerWindow must be a positive integer.`,
			);
		}

		const scope = `${rule.network}:${rule.asset.toLowerCase()}`;
		if (scopes.has(scope)) {
			throw new RobotPaymentError(
				"configuration_error",
				`Only one payment rule may target ${rule.network} and ${rule.asset}.`,
			);
		}
		scopes.add(scope);
	}
}

export function evaluateRequestPolicy(
	url: URL,
	context: RobotPaymentContext,
	policy: RobotPaymentPolicy,
): RobotPaymentPolicyDecision {
	const violations: RobotPaymentViolation[] = [];
	const allowedOrigins = policy.allowedOrigins.map(normalizeOrigin);

	if (!allowedOrigins.includes(url.origin)) {
		violations.push({
			code: "origin_not_allowed",
			message: `Origin ${url.origin} is not allowed.`,
		});
	}
	if (!policy.allowedPurposes.includes(context.purpose)) {
		violations.push({
			code: "purpose_not_allowed",
			message: `Purpose ${context.purpose} is not allowed.`,
		});
	}
	if (
		(policy.requireIdempotencyKey ?? true) &&
		!context.idempotencyKey?.trim()
	) {
		violations.push({
			code: "idempotency_key_required",
			message: "An idempotency key is required before a robot may pay.",
		});
	}

	return { allowed: violations.length === 0, violations };
}

export function evaluateRequirementPolicy(
	requirement: PaymentRequirements,
	policy: RobotPaymentPolicy,
): { decision: RobotPaymentPolicyDecision; rule?: RobotPaymentRule } {
	const violations: RobotPaymentViolation[] = [];

	if (
		requirement.scheme !== "exact" ||
		!requirement.network.startsWith("eip155:")
	) {
		violations.push({
			code: "unsupported_payment",
			message: `Payment ${requirement.scheme} on ${requirement.network} is not supported.`,
		});
	}

	const rule = policy.paymentRules.find(
		(candidate) =>
			candidate.network === requirement.network &&
			candidate.asset.toLowerCase() === requirement.asset.toLowerCase(),
	);
	if (!rule) {
		violations.push({
			code: policy.paymentRules.some(
				(candidate) => candidate.network === requirement.network,
			)
				? "asset_not_allowed"
				: "network_not_allowed",
			message: `No payment rule allows ${requirement.asset} on ${requirement.network}.`,
		});
	}

	if (
		!policy.allowedRecipients.some(
			(recipient) =>
				recipient.toLowerCase() === requirement.payTo.toLowerCase(),
		)
	) {
		violations.push({
			code: "recipient_not_allowed",
			message: `Recipient ${requirement.payTo} is not allowed.`,
			ruleId: rule?.id,
		});
	}

	let amount: bigint | undefined;
	try {
		amount = BigInt(requirement.amount);
		if (amount <= 0n) {
			throw new Error("not positive");
		}
	} catch {
		violations.push({
			code: "invalid_amount",
			message: `Payment amount ${requirement.amount} is not a positive integer.`,
			ruleId: rule?.id,
		});
	}

	if (rule && amount && amount > BigInt(rule.maxAmountPerPayment)) {
		violations.push({
			code: "amount_exceeds_limit",
			message: `Payment amount ${amount} exceeds rule ${rule.id}.`,
			ruleId: rule.id,
		});
	}

	return {
		decision: { allowed: violations.length === 0, violations },
		rule,
	};
}

export function resourceUrlMatches(
	requestedUrl: URL,
	declaredUrl: string,
	mode: ResourceUrlMatch = "origin-and-path",
): boolean {
	if (mode === "none") {
		return true;
	}

	let resourceUrl: URL;
	try {
		resourceUrl = new URL(declaredUrl);
	} catch {
		return false;
	}

	if (mode === "origin") {
		return requestedUrl.origin === resourceUrl.origin;
	}
	if (mode === "origin-and-path") {
		return (
			requestedUrl.origin === resourceUrl.origin &&
			requestedUrl.pathname === resourceUrl.pathname
		);
	}

	requestedUrl.hash = "";
	resourceUrl.hash = "";
	return requestedUrl.href === resourceUrl.href;
}
