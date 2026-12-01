/**
 * Parses a positive INR decimal string (up to 2 decimal places) into integer paise.
 * Avoids floating-point arithmetic completely.
 */
export function parseInrToPaise(rawInput: string): number | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match) return null;

  const rupees = Number.parseInt(match[1], 10);
  const paiseDigits = (match[2] ?? '').padEnd(2, '0');
  const paise = Number.parseInt(paiseDigits, 10);

  if (!Number.isSafeInteger(rupees) || !Number.isSafeInteger(paise)) {
    return null;
  }

  const totalPaise = rupees * 100 + paise;
  if (!Number.isSafeInteger(totalPaise)) {
    return null;
  }

  return totalPaise > 0 ? totalPaise : null;
}

/**
 * Formats integer paise into an INR display string (e.g. 12000 -> "₹120", 3334 -> "₹33.34").
 */
export function formatPaiseToInr(paise: number): string {
  const isNegative = paise < 0;
  const absPaise = Math.abs(Math.trunc(paise));
  const rupees = Math.trunc(absPaise / 100);
  const remPaise = absPaise % 100;

  const formattedRupees = rupees.toLocaleString('en-IN');
  const prefix = isNegative ? '-₹' : '₹';

  if (remPaise === 0) {
    return `${prefix}${formattedRupees}`;
  }

  return `${prefix}${formattedRupees}.${String(remPaise).padStart(2, '0')}`;
}

/**
 * Splits totalPaise equally among passengerIds using deterministic paise remainder distribution.
 * IDs are sorted in ascending string order (matching rpc_create_ride member_id UUID order)
 * so that the first (totalPaise % count) passengers in sorted order receive 1 extra paisa
 * regardless of the order passengerIds were passed in.
 */
export function calculateEqualSplitPaise(
  totalPaise: number,
  passengerIds: string[],
): Record<string, number> {
  const uniqueIds = Array.from(new Set(passengerIds));
  const count = uniqueIds.length;
  if (
    !Number.isInteger(totalPaise) ||
    totalPaise <= 0 ||
    count === 0 ||
    totalPaise < count
  ) {
    return {};
  }

  // Sort unique IDs ascending by UUID string order to match rpc_create_ride
  const sortedIds = [...uniqueIds].sort();
  const baseShare = Math.trunc(totalPaise / count);
  const remainder = totalPaise % count;

  const shares: Record<string, number> = {};
  sortedIds.forEach((id, index) => {
    shares[id] = baseShare + (index < remainder ? 1 : 0);
  });

  return shares;
}
