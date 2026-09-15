import type {
	RobotPaymentLedger,
	RobotSpendQuery,
	RobotSpendRecord,
	RobotSpendUsage,
} from "./types.js";

export class InMemoryRobotPaymentLedger implements RobotPaymentLedger {
	private readonly records: RobotSpendRecord[] = [];

	async findByIdempotencyKey(
		robotId: string,
		idempotencyKey: string,
	): Promise<RobotSpendRecord | undefined> {
		return this.records.find(
			(record) =>
				record.robotId === robotId && record.idempotencyKey === idempotencyKey,
		);
	}

	async getUsage(query: RobotSpendQuery): Promise<RobotSpendUsage> {
		const asset = query.asset.toLowerCase();
		const records = this.records.filter(
			(record) =>
				record.robotId === query.robotId &&
				record.network === query.network &&
				record.asset.toLowerCase() === asset &&
				new Date(record.createdAt) >= query.since,
		);
		const amount = records.reduce(
			(total, record) => total + BigInt(record.amountAtomic),
			0n,
		);

		return {
			amountAtomic: amount.toString(),
			paymentCount: records.length,
		};
	}

	async record(record: RobotSpendRecord): Promise<void> {
		this.records.push(structuredClone(record));
	}

	entries(): readonly RobotSpendRecord[] {
		return this.records.map((record) => structuredClone(record));
	}
}
