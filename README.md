# @arcon-network/robot-pay

Policy-bound x402 v2 payments and charging missions for autonomous machines.
The SDK can discover an Arcon Edge Gateway, reserve a compatible station,
coordinate robot docking, verify physical contact, pay, and monitor charging.
It never stores a private key and never treats payment as permission to operate
robot hardware.

## Install

```sh
bun add @arcon-network/robot-pay viem
```

Or with npm:

```sh
npm install @arcon-network/robot-pay viem
```

## Quick start

```ts
import { createRobotPaymentClient } from "@arcon-network/robot-pay";
import { privateKeyToAccount } from "viem/accounts";

const robot = createRobotPaymentClient({
  robotId: "robot-07",
  signer: privateKeyToAccount(process.env.ROBOT_PRIVATE_KEY as `0x${string}`),
  policy: {
    allowedOrigins: ["https://dock.example"],
    allowedPurposes: ["charging"],
    allowedRecipients: ["0x1111111111111111111111111111111111111111"],
    paymentRules: [
      {
        id: "arc-usdc-charging",
        network: "eip155:5042002",
        asset: "0x3600000000000000000000000000000000000000",
        maxAmountPerPayment: "500000",
        maxAmountPerWindow: "5000000",
        maxPaymentsPerWindow: 20,
        windowMs: 86_400_000
      },
      {
        id: "base-mainnet-usdc-charging",
        network: "eip155:8453",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        maxAmountPerPayment: "500000",
        maxAmountPerWindow: "2000000",
        maxPaymentsPerWindow: 8,
        windowMs: 86_400_000
      }
    ]
  }
});

const result = await robot.fetch({
  input: "https://dock.example/charge/start",
  init: {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestedWh: 50 })
  },
  context: {
    purpose: "charging",
    missionId: "inspection-204",
    idempotencyKey: "inspection-204-charge-1"
  }
});

if (result.paid) {
  console.log(result.receipt);
}
```

## Kinetiq Elysium Mainnet

For the charging mission example, set the following values to pay in bridged USDC:

```env
PAYMENT_NETWORK=eip155:99901
PAYMENT_ASSET=0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65
ELYSIUM_RPC_URL=https://rpc.elysium.kinetiq.xyz
```

In your own client, allow that network and asset in the payment rule and use
an RPC-backed signer for Permit2 allowance and EIP-2612 nonce reads:

```ts
import { toClientEvmSigner } from "@x402/evm";
import { createPublicClient, http } from "viem";

const signer = toClientEvmSigner(account, createPublicClient({
  transport: http("https://rpc.elysium.kinetiq.xyz")
}));
```

Pass this signer to `createRobotPaymentClient`. The gateway must offer an
exact Permit2 quote with signing domain `USDC` version `1` and the
`eip2612GasSponsoring` extension for first-use sponsored approval.

## Charging mission

`RobotChargingClient` connects the payment client to an Arcon Edge Gateway and
keeps robot motion behind callbacks owned by the robot runtime:

```ts
import {
  createRobotChargingClient,
  createRobotPaymentClient
} from "@arcon-network/robot-pay";

const payments = createRobotPaymentClient({
  robotId: "robot-07",
  signer,
  policy
});

const charging = createRobotChargingClient({ paymentClient: payments });

const result = await charging.runMission({
  gatewayUrl: "https://dock.example",
  robotModel: "unitree-go2",
  requestedWh: 50,
  missionId: "inspection-204",
  runtime: {
    navigateTo: async ({ station, signal }) => {
      await robot.navigateTo(station.location, { signal });
    },
    dock: async ({ station, signal }) => {
      await robot.dock(station.dockType, { signal });
    }
  },
  onEvent: (event) => console.log(event.stage)
});

console.log(result.session.session.status);
```

The mission runs this sequence:

1. Read the Gateway discovery document and compatible stations.
2. Select an available station. A caller-provided robot position is used only
   in local memory for sorting; the SDK does not infer location from IP or send
   that position to the Gateway.
3. Create an expiring, exclusive reservation.
4. Call the runtime's navigation and docking functions.
5. Require explicit Gateway proof of physical contact before payment.
6. Complete the paid session request through the policy-bound x402 client.
7. Poll private session telemetry until charging starts or reaches a terminal
   state.

By default, `runMission` waits until the charging session completes. Set
`waitUntil: "charging"` when the runtime should regain control as soon as power
starts. Reservation and session access tokens are secrets and must not be
logged or persisted without encryption.

The repository includes a runnable simulator-oriented example:

```sh
GATEWAY_URL=http://localhost:5203 \
ROBOT_PRIVATE_KEY=0x... \
PAY_TO_ADDRESS=0x... \
bun run example:charging
```

Replace the two runtime callbacks with ROS2, a robot vendor SDK, or a fleet
controller integration. The payment and Gateway workflow does not depend on a
specific robot runtime.

All monetary limits are integer strings in the token's atomic unit. For USDC,
`500000` means 0.5 USDC. A robot only selects a mainnet quote when its policy
contains an explicit rule for that network, asset, recipient, and budget.

## Safety model

- Origins, purposes, recipients, networks, assets, and amounts are denied unless
  explicitly allowed.
- The server-declared resource must match the requested origin and path by
  default.
- An idempotency key is required by default, and a completed or uncertain
  payment cannot be repeated with the same key.
- Redirects are returned to the caller instead of being followed, preventing a
  payment authorization from being forwarded to another endpoint.
- Charging discovery, reservation, contact, and telemetry requests also reject
  cross-origin workflow URLs unless the origin is explicitly allowed.
- Payment is never attempted until the Gateway returns explicit physical
  contact proof.
- A payment callback can add operator or fleet-control approval before signing.
- Only x402 v2 Exact EVM payments are supported in this first release.
- A successful payment is a commercial authorization, not a robot motion or
  actuator authorization.

The built-in ledger is process-local. Production fleets should provide a
persistent `RobotPaymentLedger`; an edge wallet daemon can make budget
reservations atomic across multiple processes.

## Development

```sh
bun install --frozen-lockfile
bun run check
```

Node.js 20 or newer is supported. Bun is used for development, tests, and
package builds.

## Security

Please read [SECURITY.md](./SECURITY.md) before reporting a vulnerability. Do
not disclose security issues in a public GitHub issue.

## License

Licensed under the [Apache License 2.0](./LICENSE).
