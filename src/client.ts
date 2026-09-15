import { x402Client, x402HTTPClient } from "@x402/core/client";
import type {
	PaymentRequired,
	PaymentRequirements,
	SettleResponse,
} from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { RobotPaymentError, RobotPaymentPolicyError } from "./errors.js";
import { InMemoryRobotPaymentLedger } from "./ledger.js";
import {
	evaluateRequestPolicy,
	evaluateRequirementPolicy,
	resourceUrlMatches,
	validateRobotPaymentPolicy,
} from "./policy.js";
import type {
	RobotPaymentClientOptions,
	RobotPaymentFetch,
	RobotPaymentLedger,
	RobotPaymentPolicyDecision,
	RobotPaymentQuote,
	RobotPaymentReceipt,
	RobotPaymentReceiptStatus,
	RobotPaymentRequest,
	RobotPaymentResult,
	RobotPaymentRule,
} from "./types.js";

const PAYMENT_RESPONSE_HEADERS = ["PAYMENT-RESPONSE", "X-PAYMENT-RESPONSE"];

function defaultTraceId() {
	return `arp_${globalThis.crypto.randomUUID()}`;
}

function policyError(
	message: string,
	violations: RobotPaymentPolicyDecision["violations"],
) {
	return new RobotPaymentPolicyError(message, {
		allowed: false,
		violations,
	});
}

function withSdkHeaders(
	request: Request,
	traceId: string,
	idempotencyKey: string,
) {
	const headers = new Headers(request.headers);
	const existingIdempotencyKey = headers.get("Idempotency-Key");

	if (existingIdempotencyKey && existingIdempotencyKey !== idempotencyKey) {
		throw new RobotPaymentError(
			"configuration_error",
			"The request Idempotency-Key does not match the robot payment context.",
		);
	}

	headers.set("Idempotency-Key", idempotencyKey);
	headers.set("X-Arcon-Trace-Id", traceId);

	return new Request(request, { headers, redirect: "manual" });
}

async function readPaymentRequired(
	httpClient: x402HTTPClient,
	response: Response,
): Promise<PaymentRequired> {
	let body: unknown;
	if (!response.headers.get("PAYMENT-REQUIRED")) {
		try {
			body = await response.clone().json();
		} catch {
			body = undefined;
		}
	}

	try {
		return httpClient.getPaymentRequiredResponse(
			(name) => response.headers.get(name),
			body,
		);
	} catch (error) {
		throw new RobotPaymentError(
			"invalid_payment_required",
			"The server returned an invalid payment requirement.",
			{ cause: error },
		);
	}
}

function getSettlement(
	httpClient: x402HTTPClient,
	response: Response,
): SettleResponse | undefined {
	if (
		!PAYMENT_RESPONSE_HEADERS.some((header) => response.headers.has(header))
	) {
		return undefined;
	}

	try {
		return httpClient.getPaymentSettleResponse((name) =>
			response.headers.get(name),
		);
	} catch {
		return undefined;
	}
}

function receiptStatus(
	response: Response,
	settlement?: SettleResponse,
): RobotPaymentReceiptStatus {
	if (settlement?.success) {
		return "settled";
	}
	if (response.status === 402 || settlement?.success === false) {
		return "rejected";
	}
	if (response.ok) {
		return "submitted";
	}
	return "outcome_unknown";
}

export class RobotPaymentClient {
	private readonly robotId: string;
	private readonly options: RobotPaymentClientOptions;
	private readonly httpClient: x402HTTPClient;
	private readonly ledger: RobotPaymentLedger;
	private readonly fetchImplementation: RobotPaymentFetch;
	private readonly now: () => Date;
	private readonly createTraceId: () => string;
	private paymentQueue: Promise<void> = Promise.resolve();

	constructor(options: RobotPaymentClientOptions) {
		if (!options.robotId.trim()) {
			throw new RobotPaymentError(
				"configuration_error",
				"A robot id is required.",
			);
		}
		validateRobotPaymentPolicy(options.policy);
		this.robotId = options.robotId;
		this.options = options;
		this.ledger = options.ledger ?? new InMemoryRobotPaymentLedger();
		this.fetchImplementation =
			options.fetch ?? globalThis.fetch.bind(globalThis);
		this.now = options.now ?? (() => new Date());
		this.createTraceId = options.createTraceId ?? defaultTraceId;

		const client = new x402Client();
		registerExactEvmScheme(client, { signer: options.signer });
		this.httpClient = new x402HTTPClient(client);
	}

	async fetch(request: RobotPaymentRequest): Promise<RobotPaymentResult> {
		const traceId = this.createTraceId();
		const idempotencyKey = request.context.idempotencyKey?.trim() || traceId;
		const baseRequest = withSdkHeaders(
			new Request(request.input, request.init),
			traceId,
			idempotencyKey,
		);
		const requestedUrl = new URL(baseRequest.url);
		const requestDecision = evaluateRequestPolicy(
			requestedUrl,
			request.context,
			this.options.policy,
		);

		if (!requestDecision.allowed) {
			throw new RobotPaymentPolicyError(
				"The robot request was denied by policy.",
				requestDecision,
			);
		}

		const duplicate = await this.ledger.findByIdempotencyKey(
			this.robotId,
			idempotencyKey,
		);
		if (duplicate) {
			throw policyError("This robot request has already been paid.", [
				{
					code: "duplicate_request",
					message: `Idempotency key ${idempotencyKey} was already used.`,
				},
			]);
		}

		const initialResponse = await this.fetchImplementation(baseRequest.clone());
		if (initialResponse.status !== 402) {
			return { response: initialResponse, paid: false, traceId };
		}

		const paymentRequired = await readPaymentRequired(
			this.httpClient,
			initialResponse,
		);
		if (paymentRequired.x402Version !== 2) {
			throw new RobotPaymentError(
				"unsupported_protocol",
				`x402 version ${paymentRequired.x402Version} is not supported by this SDK release.`,
			);
		}
		if (
			!resourceUrlMatches(
				requestedUrl,
				paymentRequired.resource.url,
				this.options.policy.resourceUrlMatch,
			)
		) {
			throw policyError("The payment resource does not match the request.", [
				{
					code: "resource_url_mismatch",
					message: `The server declared ${paymentRequired.resource.url} for ${requestedUrl.href}.`,
				},
			]);
		}

		return this.withPaymentLock(async () => {
			const repeated = await this.ledger.findByIdempotencyKey(
				this.robotId,
				idempotencyKey,
			);
			if (repeated) {
				throw policyError("This robot request has already been paid.", [
					{
						code: "duplicate_request",
						message: `Idempotency key ${idempotencyKey} was already used.`,
					},
				]);
			}

			const { requirement, rule } = await this.selectRequirement(
				paymentRequired.accepts,
			);
			const quote: RobotPaymentQuote = {
				traceId,
				robotId: this.robotId,
				purpose: request.context.purpose,
				missionId: request.context.missionId,
				resource: paymentRequired.resource,
				requirement,
				ruleId: rule.id,
			};

			if (
				this.options.approvePayment &&
				!(await this.options.approvePayment(quote))
			) {
				throw new RobotPaymentError(
					"approval_denied",
					"The payment approval callback denied this purchase.",
				);
			}

			const paymentPayload = await this.httpClient.createPaymentPayload({
				...paymentRequired,
				accepts: [requirement],
			});
			const paymentHeaders =
				this.httpClient.encodePaymentSignatureHeader(paymentPayload);
			const replayHeaders = new Headers(baseRequest.headers);
			for (const [name, value] of Object.entries(paymentHeaders)) {
				replayHeaders.set(name, value);
			}

			let paidResponse: Response;
			try {
				paidResponse = await this.fetchImplementation(
					new Request(baseRequest.clone(), { headers: replayHeaders }),
				);
			} catch (error) {
				const receipt = this.createReceipt(
					quote,
					idempotencyKey,
					"outcome_unknown",
				);
				await this.recordReceipt(receipt);
				throw new RobotPaymentError(
					"payment_outcome_unknown",
					"The payment authorization was sent, but the server response was not received.",
					{ cause: error, receipt },
				);
			}

			const settlement = getSettlement(this.httpClient, paidResponse);
			const status = receiptStatus(paidResponse, settlement);
			const receipt = this.createReceipt(
				quote,
				idempotencyKey,
				status,
				paidResponse.status,
				settlement,
			);
			await this.recordReceipt(receipt);

			return {
				response: paidResponse,
				paid: true,
				traceId,
				quote,
				receipt,
				settlement,
			};
		});
	}

	private async selectRequirement(
		requirements: PaymentRequirements[],
	): Promise<{ requirement: PaymentRequirements; rule: RobotPaymentRule }> {
		const violations: RobotPaymentPolicyDecision["violations"] = [];

		for (const requirement of requirements) {
			const evaluation = evaluateRequirementPolicy(
				requirement,
				this.options.policy,
			);
			violations.push(...evaluation.decision.violations);
			if (!evaluation.decision.allowed || !evaluation.rule) {
				continue;
			}

			const budgetDecision = await this.evaluateBudget(
				requirement,
				evaluation.rule,
			);
			violations.push(...budgetDecision.violations);
			if (budgetDecision.allowed) {
				return { requirement, rule: evaluation.rule };
			}
		}

		const resolvedViolations =
			violations.length > 0
				? violations
				: [
						{
							code: "unsupported_payment" as const,
							message: "The server did not offer a supported payment.",
						},
					];
		throw policyError("No offered payment satisfies the robot policy.", [
			...new Map(
				resolvedViolations.map((violation) => [
					`${violation.code}:${violation.ruleId ?? ""}:${violation.message}`,
					violation,
				]),
			).values(),
		]);
	}

	private async evaluateBudget(
		requirement: PaymentRequirements,
		rule: RobotPaymentRule,
	): Promise<RobotPaymentPolicyDecision> {
		if (!rule.windowMs) {
			return { allowed: true, violations: [] };
		}

		const now = this.now();
		const usage = await this.ledger.getUsage({
			robotId: this.robotId,
			network: requirement.network,
			asset: requirement.asset,
			since: new Date(now.getTime() - rule.windowMs),
		});
		const violations: RobotPaymentPolicyDecision["violations"] = [];

		if (
			rule.maxAmountPerWindow !== undefined &&
			BigInt(usage?.amountAtomic ?? "0") + BigInt(requirement.amount) >
				BigInt(rule.maxAmountPerWindow)
		) {
			violations.push({
				code: "budget_exceeded",
				message: `Payment would exceed the spending window for rule ${rule.id}.`,
				ruleId: rule.id,
			});
		}
		if (
			rule.maxPaymentsPerWindow !== undefined &&
			(usage?.paymentCount ?? 0) + 1 > rule.maxPaymentsPerWindow
		) {
			violations.push({
				code: "payment_rate_exceeded",
				message: `Payment would exceed the request count for rule ${rule.id}.`,
				ruleId: rule.id,
			});
		}

		return { allowed: violations.length === 0, violations };
	}

	private createReceipt(
		quote: RobotPaymentQuote,
		idempotencyKey: string,
		status: RobotPaymentReceiptStatus,
		responseStatus?: number,
		settlement?: SettleResponse,
	): RobotPaymentReceipt {
		return {
			traceId: quote.traceId,
			robotId: quote.robotId,
			purpose: quote.purpose,
			missionId: quote.missionId,
			idempotencyKey,
			status,
			network: quote.requirement.network,
			asset: quote.requirement.asset,
			amountAtomic: quote.requirement.amount,
			payTo: quote.requirement.payTo,
			transaction: settlement?.transaction || undefined,
			payer: settlement?.payer,
			responseStatus,
			createdAt: this.now().toISOString(),
		};
	}

	private async recordReceipt(receipt: RobotPaymentReceipt): Promise<void> {
		try {
			await this.ledger.record(receipt);
		} catch (error) {
			throw new RobotPaymentError(
				"ledger_write_failed",
				"The payment was authorized, but its receipt could not be recorded.",
				{ cause: error, receipt },
			);
		}
	}

	private async withPaymentLock<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.paymentQueue;
		let release: (() => void) | undefined;
		this.paymentQueue = new Promise<void>((resolve) => {
			release = resolve;
		});

		await previous;
		try {
			return await operation();
		} finally {
			release?.();
		}
	}
}

export function createRobotPaymentClient(
	options: RobotPaymentClientOptions,
): RobotPaymentClient {
	return new RobotPaymentClient(options);
}
