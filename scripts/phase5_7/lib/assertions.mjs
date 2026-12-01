export function requireEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

export function requireCount(result, count, message) {
  if (Number(result) !== count) throw new Error(`${message}: expected ${count}, got ${result}`);
}

export function extractSqlState(worker) {
  return worker.sqlState;
}

export function deriveBalances(entries, memberIds) {
  const balances = Object.fromEntries(memberIds.map((id) => [id, 0n]));
  for (const entry of entries) {
    const amount = BigInt(entry.amount_paise);
    if (entry.type === 'RIDE_CHARGE' || entry.type === 'RIDE_REVERSAL') {
      balances[entry.from_member_id] = (balances[entry.from_member_id] ?? 0n) - amount;
      balances[entry.to_member_id] = (balances[entry.to_member_id] ?? 0n) + amount;
    } else if (entry.type === 'SETTLEMENT_CONFIRMED' || entry.type === 'SETTLEMENT_REFUNDED') {
      balances[entry.from_member_id] = (balances[entry.from_member_id] ?? 0n) + amount;
      balances[entry.to_member_id] = (balances[entry.to_member_id] ?? 0n) - amount;
    }
  }
  const sum = Object.values(balances).reduce((acc, value) => acc + value, 0n);
  return { balances: Object.fromEntries(Object.entries(balances).map(([id, value]) => [id, value.toString()])), sum: sum.toString() };
}
