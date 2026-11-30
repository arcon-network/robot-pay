import { describe, expect, test } from "bun:test";
import {
	decodePaymentSignatureHeader,
	encodePaymentRequiredHeader,
	encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentRequired, SettleResponse } from "@x402/core/types";
import type { ClientEvmSigner } from "@x402/evm";
import {
	createRobotPaymentClient,
	InMemoryRobotPaymentLedger,
	RobotPaymentError,
	type RobotPaymentPolicy,
	RobotPaymentPolicyError,
} from "../src/index.js";

const endpoint = "https://dock.example/charge/start";
const network = "eip155:5042002" as const;
const asset = "0x3600000000000000000000000000000000000000";
const recipient = "0x1111111111111111111111111111111111111111";
const payer = "0x2222222222222222222222222222222222222222";
const transaction = `0x${"ab".repeat(32)}` as `0x${string}`;
const signature = `0x${"11".repeat(65)}` as `0x${string}`;

function paymentRequired(amount = "100000"): PaymentRequired {
	return {
		x402Version: 2,
		resource: {
			url: endpoint,
			description: "Start a robot charging session",
			mimeType: "application/json",
			serviceName: "Dock 17",
		},
		accepts: [
			{
				scheme: "exact",
				network,
				asset,
				amount,
				payTo: recipient,
				maxTimeoutSeconds: 300,
				extra: { name: "USDC", version: "2" },
			},
		],
	};
}

function challenge(amount = "100000") {
	return new Response(JSON.stringify({ error: "payment required" }), {
		status: 402,
		headers: {
			"Content-Type": "application/json",
			"PAYMENT-REQUIRED": encodePaymentRequiredHeader(paymentRequired(amount)),
		},
	});
}

function success(settledNetwork: SettleResponse["network"] = network) {
	const settlement: SettleResponse = {
		success: true,
		transaction,
		network: settledNetwork,
		payer,
	};

	return new Response(JSON.stringify({ charger: "unlocked" }), {
		status: 200,
		headers: {
			"Content-Type": "application/json",
			"PAYMENT-RESPONSE": encodePaymentResponseHeader(settlement),
		},
	});
}

function policy(
	overrides: Partial<RobotPaymentPolicy> = {},
): RobotPaymentPolicy {
	return {
		allowedOrigins: ["https://dock.example"],
		allowedPurposes: ["charging"],
		allowedRecipients: [recipient],
		paymentRules: [
			{
				id: "arc-usdc-charging",
				network,
				asset,
				maxAmountPerPayment: "500000",
				maxAmountPerWindow: "1000000",
				maxPaymentsPerWindow: 5,
				windowMs: 86_400_000,
			},
		],
		...overrides,
	};
}

function signer() {
	let signCount = 0;
	const value: ClientEvmSigner = {
		address: payer,
		signTypedData: async () => {
			signCount += 1;
			return signature;
		},
	};

	return { value, signCount: () => signCount };
}

describe("RobotPaymentClient", () => {
	test("attaches sponsored approval to an Elysium Permit2 payment with zero allowance", async () => {
		const network = "eip155:99901";
		const asset = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
		const quote = paymentRequired();
		quote.accepts[0] = {
			...quote.accepts[0],
			network,
			asset,
			extra: {
				name: "USDC",
				version: "1",
				assetTransferMethod: "permit2",
			},
		};
		quote.extensions = { eip2612GasSponsoring: { info: { version: "1" } } };
		const robotSigner = signer();
		const client = createRobotPaymentClient({
			robotId: "robot-elysium",
			signer: { ...robotSigner.value, readContract: async () => 0n },
			policy: policy({
				paymentRules: [{ ...policy().paymentRules[0], network, asset }],
			}),
			fetch: async (input) => {
				const header = (input as Request).headers.get("PAYMENT-SIGNATURE");
				if (!header)
					return new Response(null, {
						status: 402,
						headers: {
							"PAYMENT-REQUIRED": encodePaymentRequiredHeader(quote),
						},
					});
				const payment = decodePaymentSignatureHeader(header);
				expect(payment.payload).toHaveProperty("permit2Authorization");
				expect(payment.extensions?.eip2612GasSponsoring).toMatchObject({
					info: { asset, amount: "100000" },
				});
				return success(network);
			},
		});
		const result = await client.fetch({
			input: endpoint,
			context: { purpose: "charging", idempotencyKey: "elysium-mission" },
		});
		expect(result.paid).toBe(true);
		expect(robotSigner.signCount()).toBe(2);
	});

	test("returns free resources without signing", async () => {
		const requests: Request[] = [];
		const robotSigner = signer();
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy(),
			fetch: async (input) => {
				requests.push(input as Request);
				return new Response("free", { status: 200 });
			},
			createTraceId: () => "arp_free",
		});

		const result = await client.fetch({
			input: endpoint,
			context: {
				purpose: "charging",
				idempotencyKey: "free-request",
			},
		});

		expect(result.paid).toBe(false);
		expect(await result.response.text()).toBe("free");
		expect(robotSigner.signCount()).toBe(0);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.headers.get("Idempotency-Key")).toBe("free-request");
		expect(requests[0]?.headers.get("X-Arcon-Trace-Id")).toBe("arp_free");
	});

	test("pays once, preserves the request, and records a receipt", async () => {
		const requests: Request[] = [];
		const robotSigner = signer();
		const ledger = new InMemoryRobotPaymentLedger();
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy(),
			ledger,
			fetch: async (input) => {
				const request = input as Request;
				requests.push(request);
				return request.headers.has("PAYMENT-SIGNATURE")
					? success()
					: challenge();
			},
			now: () => new Date("2026-09-13T00:00:00.000Z"),
			createTraceId: () => "arp_paid",
		});

		const result = await client.fetch({
			input: endpoint,
			init: {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ requestedWh: 50 }),
			},
			context: {
				purpose: "charging",
				missionId: "inspection-204",
				idempotencyKey: "inspection-204-charge-1",
			},
		});

		expect(result.paid).toBe(true);
		expect(result.receipt).toMatchObject({
			status: "settled",
			transaction,
			robotId: "go2-07",
			purpose: "charging",
			missionId: "inspection-204",
			amountAtomic: "100000",
			responseStatus: 200,
		});
		expect(robotSigner.signCount()).toBe(1);
		expect(requests).toHaveLength(2);
		expect(requests[1]?.headers.has("PAYMENT-SIGNATURE")).toBe(true);
		expect(await requests[1]?.clone().json()).toEqual({ requestedWh: 50 });
		expect(ledger.entries()).toHaveLength(1);
	});

	test("denies an amount above the per-payment cap before signing", async () => {
		const robotSigner = signer();
		let requestCount = 0;
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy(),
			fetch: async () => {
				requestCount += 1;
				return challenge("500001");
			},
		});

		try {
			await client.fetch({
				input: endpoint,
				context: {
					purpose: "charging",
					idempotencyKey: "over-limit",
				},
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(RobotPaymentPolicyError);
			expect(
				(error as RobotPaymentPolicyError).decision.violations.some(
					(violation) => violation.code === "amount_exceeds_limit",
				),
			).toBe(true);
		}
		expect(robotSigner.signCount()).toBe(0);
		expect(requestCount).toBe(1);
	});

	test("enforces cumulative spend and request-count windows", async () => {
		const robotSigner = signer();
		let requestCount = 0;
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy({
				paymentRules: [
					{
						id: "tight-window",
						network,
						asset,
						maxAmountPerPayment: "700000",
						maxAmountPerWindow: "1000000",
						maxPaymentsPerWindow: 1,
						windowMs: 86_400_000,
					},
				],
			}),
			fetch: async (input) => {
				requestCount += 1;
				return (input as Request).headers.has("PAYMENT-SIGNATURE")
					? success()
					: challenge("600000");
			},
			now: () => new Date("2026-09-13T00:00:00.000Z"),
		});

		await client.fetch({
			input: endpoint,
			context: { purpose: "charging", idempotencyKey: "window-1" },
		});

		try {
			await client.fetch({
				input: endpoint,
				context: { purpose: "charging", idempotencyKey: "window-2" },
			});
			expect.unreachable();
		} catch (error) {
			const codes = (error as RobotPaymentPolicyError).decision.violations.map(
				(violation) => violation.code,
			);
			expect(codes).toContain("budget_exceeded");
			expect(codes).toContain("payment_rate_exceeded");
		}
		expect(robotSigner.signCount()).toBe(1);
		expect(requestCount).toBe(3);
	});

	test("blocks a reused idempotency key before another network call", async () => {
		const robotSigner = signer();
		let requestCount = 0;
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy(),
			fetch: async (input) => {
				requestCount += 1;
				return (input as Request).headers.has("PAYMENT-SIGNATURE")
					? success()
					: challenge();
			},
		});
		const request = {
			input: endpoint,
			context: { purpose: "charging", idempotencyKey: "same-key" },
		};

		await client.fetch(request);
		await expect(client.fetch(request)).rejects.toBeInstanceOf(
			RobotPaymentPolicyError,
		);
		expect(requestCount).toBe(2);
		expect(robotSigner.signCount()).toBe(1);
	});

	test("runs an approval callback before the signer", async () => {
		const robotSigner = signer();
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy(),
			fetch: async () => challenge(),
			approvePayment: (quote) => {
				expect(quote.requirement.amount).toBe("100000");
				expect(quote.ruleId).toBe("arc-usdc-charging");
				return false;
			},
		});

		try {
			await client.fetch({
				input: endpoint,
				context: {
					purpose: "charging",
					idempotencyKey: "needs-approval",
				},
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(RobotPaymentError);
			expect((error as RobotPaymentError).code).toBe("approval_denied");
		}
		expect(robotSigner.signCount()).toBe(0);
	});

	test("rejects a mismatched payment resource before signing", async () => {
		const robotSigner = signer();
		const declaration = paymentRequired();
		declaration.resource.url = "https://attacker.example/charge/start";
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy(),
			fetch: async () =>
				new Response(null, {
					status: 402,
					headers: {
						"PAYMENT-REQUIRED": encodePaymentRequiredHeader(declaration),
					},
				}),
		});

		try {
			await client.fetch({
				input: endpoint,
				context: {
					purpose: "charging",
					idempotencyKey: "resource-mismatch",
				},
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(RobotPaymentPolicyError);
			expect(
				(error as RobotPaymentPolicyError).decision.violations[0]?.code,
			).toBe("resource_url_mismatch");
		}
		expect(robotSigner.signCount()).toBe(0);
	});

	test("records an unknown outcome when the paid replay loses its response", async () => {
		const robotSigner = signer();
		const ledger = new InMemoryRobotPaymentLedger();
		let requestCount = 0;
		const client = createRobotPaymentClient({
			robotId: "go2-07",
			signer: robotSigner.value,
			policy: policy(),
			ledger,
			fetch: async (input) => {
				requestCount += 1;
				if ((input as Request).headers.has("PAYMENT-SIGNATURE")) {
					throw new Error("connection lost");
				}
				return challenge();
			},
			createTraceId: () => "arp_unknown",
		});

		const request = {
			input: endpoint,
			context: { purpose: "charging", idempotencyKey: "unknown-result" },
		};
		try {
			await client.fetch(request);
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(RobotPaymentError);
			expect((error as RobotPaymentError).code).toBe("payment_outcome_unknown");
			expect((error as RobotPaymentError).receipt?.status).toBe(
				"outcome_unknown",
			);
		}

		expect(ledger.entries()[0]?.status).toBe("outcome_unknown");
		await expect(client.fetch(request)).rejects.toBeInstanceOf(
			RobotPaymentPolicyError,
		);
		expect(requestCount).toBe(2);
	});
});
