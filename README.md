# @arcon-network/robot-pay

Policy-bound x402 v2 payments for autonomous machines. The SDK handles one
payment challenge and one paid replay per call. It never stores a private key
and never treats payment as permission to operate robot hardware.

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
  robotId: "go2-shanghai-07",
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
