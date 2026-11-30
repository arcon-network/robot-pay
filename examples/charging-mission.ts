import {
	createRobotChargingClient,
	createRobotPaymentClient,
} from "@arcon-network/robot-pay";
import { toClientEvmSigner } from "@x402/evm";
import { createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

function required(name: string) {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`${name} is required.`);
	return value;
}

const gatewayUrl = required("GATEWAY_URL");
const privateKey = required("ROBOT_PRIVATE_KEY") as `0x${string}`;
const payTo = required("PAY_TO_ADDRESS");
const robotId = process.env.ROBOT_ID?.trim() || "robot-demo-01";
const robotModel = process.env.ROBOT_MODEL?.trim() || "unitree-go2";
const requestedWh = Number(process.env.REQUESTED_WH || "50");
const network = (process.env.PAYMENT_NETWORK ||
	"eip155:5042002") as `${string}:${string}`;
const asset =
	process.env.PAYMENT_ASSET ||
	(network === "eip155:99901"
		? "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"
		: "0x3600000000000000000000000000000000000000");
const account = privateKeyToAccount(privateKey);

const payments = createRobotPaymentClient({
	robotId,
	signer:
		network === "eip155:99901"
			? toClientEvmSigner(
					account,
					createPublicClient({
						transport: http(
							process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz",
						),
					}),
				)
			: account,
	policy: {
		allowedOrigins: [new URL(gatewayUrl).origin],
		allowedPurposes: ["charging"],
		allowedRecipients: [payTo],
		paymentRules: [
			{
				id: "charging-budget",
				network,
				asset,
				maxAmountPerPayment: process.env.MAX_AMOUNT_ATOMIC || "500000",
				maxAmountPerWindow: process.env.DAILY_AMOUNT_ATOMIC || "5000000",
				maxPaymentsPerWindow: Number(process.env.DAILY_PAYMENT_LIMIT || "20"),
				windowMs: 86_400_000,
			},
		],
	},
});

const charging = createRobotChargingClient({ paymentClient: payments });

const result = await charging.runMission({
	gatewayUrl,
	robotModel,
	requestedWh,
	missionId: process.env.MISSION_ID || "charging-demo-01",
	waitUntil: "charging",
	runtime: {
		navigateTo: async ({ station }) => {
			console.log(`[runtime] Navigate to ${station.name}.`);
		},
		dock: async ({ station }) => {
			console.log(`[runtime] Dock with ${station.id}.`);
		},
	},
	onEvent: (event) => {
		console.log(`[mission] ${event.stage}`);
	},
});

console.log(
	JSON.stringify(
		{
			stationId: result.station.id,
			reservationId: result.reservation.reservation.id,
			sessionId: result.session.session.id,
			status: result.session.session.status,
			paymentTransaction: result.session.session.paymentTransaction,
		},
		null,
		2,
	),
);
