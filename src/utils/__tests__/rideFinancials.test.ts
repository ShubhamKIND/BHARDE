import { describe, expect, it } from 'vitest';
import {
  MOCK_GROUP_MEMBERS,
  MOCK_GROUPS,
} from '../../data/mockData';
import {
  calculateEqualSplitPaise,
  formatPaiseToInr,
  parseInrToPaise,
} from '../money';
import {
  createRideRecords,
  evaluateCustomSplit,
  validateRideForm,
} from '../ride';

const collegeGroup = MOCK_GROUPS.find((g) => g.id === 'college-friends')!;
const collegeMembers = MOCK_GROUP_MEMBERS.filter(
  (m) => m.groupId === 'college-friends',
);
const dailyMembers = MOCK_GROUP_MEMBERS.filter(
  (m) => m.groupId === 'daily-commute',
);

describe('INR parsing and formatting (integer paise)', () => {
  it('parses valid INR inputs into exact integer paise', () => {
    expect(parseInrToPaise('120')).toBe(12000);
    expect(parseInrToPaise('120.00')).toBe(12000);
    expect(parseInrToPaise('120.5')).toBe(12050);
    expect(parseInrToPaise('33.34')).toBe(3334);
    expect(parseInrToPaise('0.01')).toBe(1);
    expect(parseInrToPaise(' 45.90 ')).toBe(4590);
  });

  it('rejects zero, negative, >2 decimals, and invalid inputs', () => {
    expect(parseInrToPaise('')).toBeNull();
    expect(parseInrToPaise('0')).toBeNull();
    expect(parseInrToPaise('0.00')).toBeNull();
    expect(parseInrToPaise('-10')).toBeNull();
    expect(parseInrToPaise('-0.50')).toBeNull();
    expect(parseInrToPaise('10.123')).toBeNull();
    expect(parseInrToPaise('.50')).toBeNull();
    expect(parseInrToPaise('10.')).toBeNull();
    expect(parseInrToPaise('1,000')).toBeNull();
    expect(parseInrToPaise('abc')).toBeNull();
  });

  it('formats integer paise without floating-point rounding artifacts', () => {
    expect(formatPaiseToInr(12000)).toBe('₹120');
    expect(formatPaiseToInr(3334)).toBe('₹33.34');
    expect(formatPaiseToInr(12050)).toBe('₹120.50');
    expect(formatPaiseToInr(1)).toBe('₹0.01');
  });
});

describe('Equal split calculations', () => {
  it('splits 12000 paise across 4 passengers evenly', () => {
    const shares = calculateEqualSplitPaise(12000, ['a', 'b', 'c', 'd']);
    expect(shares).toEqual({ a: 3000, b: 3000, c: 3000, d: 3000 });
    expect(Object.values(shares).reduce((s, v) => s + v, 0)).toBe(12000);
  });

  it('splits 10000 paise across 3 passengers deterministically', () => {
    const firstRun = calculateEqualSplitPaise(10000, ['a', 'b', 'c']);
    const secondRun = calculateEqualSplitPaise(10000, ['a', 'b', 'c']);

    expect(firstRun).toEqual({ a: 3334, b: 3333, c: 3333 });
    expect(secondRun).toEqual(firstRun);
    expect(Object.values(firstRun).reduce((s, v) => s + v, 0)).toBe(10000);
  });

  it('allocates equal-split remainder in ascending ID order regardless of input selection order', () => {
    const run1 = calculateEqualSplitPaise(10000, ['c', 'a', 'b']);
    const run2 = calculateEqualSplitPaise(10000, ['b', 'c', 'a']);
    const run3 = calculateEqualSplitPaise(10000, ['a', 'b', 'c']);

    // 'a' is lexicographically smallest, so it receives the extra paisa in all runs
    const expected = { a: 3334, b: 3333, c: 3333 };
    expect(run1).toEqual(expected);
    expect(run2).toEqual(expected);
    expect(run3).toEqual(expected);
  });

  it('allocates remainder matching rpc_create_ride UUID ascending order', () => {
    const uuid1 = '11111111-1111-1111-1111-111111111111';
    const uuid2 = '22222222-2222-2222-2222-222222222222';
    const uuid3 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    // 10001 paise / 3 passengers = 3333 base + 2 remainder (allocated to first 2 in UUID order)
    const result = calculateEqualSplitPaise(10001, [uuid3, uuid1, uuid2]);
    expect(result).toEqual({
      [uuid1]: 3334,
      [uuid2]: 3334,
      [uuid3]: 3333,
    });
    expect(Object.values(result).reduce((s, v) => s + v, 0)).toBe(10001);
  });

  it('splits 1 paisa for 1 passenger and 2 paise across 2 passengers', () => {
    expect(calculateEqualSplitPaise(1, ['a'])).toEqual({ a: 1 });
    expect(calculateEqualSplitPaise(2, ['a', 'b'])).toEqual({ a: 1, b: 1 });
  });

  it('rejects equal split when totalPaise is less than passenger count (e.g. 1 paisa / 3 passengers)', () => {
    expect(calculateEqualSplitPaise(1, ['a', 'b', 'c'])).toEqual({});

    const validation = validateRideForm({
      group: collegeGroup,
      totalPaise: 1,
      payerMember: collegeMembers[0],
      orderedPassengers: collegeMembers.slice(0, 3),
      splitType: 'equal',
      customInputs: {},
      dateTimeLocal: '2026-11-27T10:00',
    });

    expect(validation.isValid).toBe(false);
    expect(validation.error).toContain('at least ₹0.03');

    const created = createRideRecords(
      {
        groupId: collegeGroup.id,
        totalPaise: 1,
        paidByMemberId: collegeMembers[0].id,
        paidByName: collegeMembers[0].name,
        splitType: 'equal',
        shares: [
          {
            memberId: collegeMembers[0].id,
            memberName: collegeMembers[0].name,
            amountPaise: 1,
          },
          {
            memberId: collegeMembers[1].id,
            memberName: collegeMembers[1].name,
            amountPaise: 0,
          },
          {
            memberId: collegeMembers[2].id,
            memberName: collegeMembers[2].name,
            amountPaise: 0,
          },
        ],
        dateTimeIso: '2026-11-27T10:00',
        dateTimeLabel: 'Today, 10:00 AM',
        description: '',
      },
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
    );
    expect(created).toBeNull();
  });

  it('assigns the full amount to a single passenger', () => {
    const shares = calculateEqualSplitPaise(12000, ['solo']);
    expect(shares).toEqual({ solo: 12000 });
  });
});

describe('Custom split validation', () => {
  const passengers = collegeMembers.slice(0, 3);

  it('accepts exact allocation matching total paise', () => {
    const result = evaluateCustomSplit(10000, passengers, {
      [passengers[0].id]: '40',
      [passengers[1].id]: '35.50',
      [passengers[2].id]: '24.50',
    });

    expect(result.isValid).toBe(true);
    expect(result.allocatedPaise).toBe(10000);
    expect(result.diffPaise).toBe(0);
    expect(result.allSharesPositive).toBe(true);
  });

  it('rejects under-allocation and reports remaining paise', () => {
    const result = evaluateCustomSplit(10000, passengers, {
      [passengers[0].id]: '40',
      [passengers[1].id]: '30',
      [passengers[2].id]: '20',
    });

    expect(result.isValid).toBe(false);
    expect(result.allocatedPaise).toBe(9000);
    expect(result.diffPaise).toBe(1000);
  });

  it('rejects over-allocation and reports negative diffPaise', () => {
    const result = evaluateCustomSplit(10000, passengers, {
      [passengers[0].id]: '50',
      [passengers[1].id]: '30',
      [passengers[2].id]: '30',
    });

    expect(result.isValid).toBe(false);
    expect(result.allocatedPaise).toBe(11000);
    expect(result.diffPaise).toBe(-1000);
  });

  it('rejects zero and negative shares', () => {
    const zeroResult = evaluateCustomSplit(10000, passengers, {
      [passengers[0].id]: '50',
      [passengers[1].id]: '50',
      [passengers[2].id]: '0',
    });
    expect(zeroResult.allSharesPositive).toBe(false);
    expect(zeroResult.isValid).toBe(false);

    const negativeResult = evaluateCustomSplit(10000, passengers, {
      [passengers[0].id]: '60',
      [passengers[1].id]: '50',
      [passengers[2].id]: '-10',
    });
    expect(negativeResult.allSharesPositive).toBe(false);
    expect(negativeResult.isValid).toBe(false);
  });

  it('rejects non-numeric or >2 decimal invalid shares', () => {
    const invalidResult = evaluateCustomSplit(10000, passengers, {
      [passengers[0].id]: '50',
      [passengers[1].id]: '25.123',
      [passengers[2].id]: 'abc',
    });

    expect(invalidResult.allSharesPositive).toBe(false);
    expect(invalidResult.isValid).toBe(false);
  });
});

describe('Payer and passenger independence', () => {
  const payer = collegeMembers[0];
  const otherPassengers = collegeMembers.slice(1, 3);

  it('allows the payer to also be a passenger', () => {
    const result = validateRideForm({
      group: collegeGroup,
      totalPaise: 12000,
      payerMember: payer,
      orderedPassengers: [payer, ...otherPassengers],
      splitType: 'equal',
      customInputs: {},
      dateTimeLocal: '2026-11-27T10:00',
    });

    expect(result.isValid).toBe(true);
    expect(result.shares.map((s) => s.memberId)).toEqual([
      payer.id,
      otherPassengers[0].id,
      otherPassengers[1].id,
    ]);
  });

  it('allows the payer to NOT be a passenger without adding payer to shares', () => {
    const result = validateRideForm({
      group: collegeGroup,
      totalPaise: 12000,
      payerMember: payer,
      orderedPassengers: otherPassengers,
      splitType: 'equal',
      customInputs: {},
      dateTimeLocal: '2026-11-27T10:00',
    });

    expect(result.isValid).toBe(true);
    expect(result.shares.some((s) => s.memberId === payer.id)).toBe(false);
    expect(result.shares).toHaveLength(2);
    expect(result.shares.reduce((sum, s) => sum + s.amountPaise, 0)).toBe(
      12000,
    );
  });

  it('requires explicit passenger selection even when payer is selected', () => {
    const result = validateRideForm({
      group: collegeGroup,
      totalPaise: 12000,
      payerMember: payer,
      orderedPassengers: [],
      splitType: 'equal',
      customInputs: {},
      dateTimeLocal: '2026-11-27T10:00',
    });

    expect(result.isValid).toBe(false);
    expect(result.error).toBe('Select at least one passenger.');
    expect(result.shares).toHaveLength(0);
  });
});

describe('Ride creation and data integrity', () => {
  const payer = collegeMembers[0];
  const passengers = collegeMembers.slice(0, 4);

  it('creates ride and activity records with exact group ID, payer, shares, and total paise', () => {
    const validation = validateRideForm({
      group: collegeGroup,
      totalPaise: 12000,
      payerMember: payer,
      orderedPassengers: passengers,
      splitType: 'equal',
      customInputs: {},
      dateTimeLocal: '2026-11-27T10:00',
    });

    expect(validation.isValid).toBe(true);

    const created = createRideRecords(
      {
        groupId: collegeGroup.id,
        totalPaise: 12000,
        paidByMemberId: payer.id,
        paidByName: payer.name,
        splitType: 'equal',
        shares: validation.shares,
        dateTimeIso: '2026-11-27T10:00',
        dateTimeLabel: 'Today, 10:00 AM',
        description: 'Station to Campus Gate',
      },
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      'test-1',
    );

    expect(created).not.toBeNull();
    expect(created!.ride).toMatchObject({
      id: 'ride-test-1',
      groupId: 'college-friends',
      paidBy: payer.name,
      amountPaise: 12000,
      participantCount: 4,
      splitType: 'equal',
    });
    expect(created!.ride.shares).toHaveLength(4);
    expect(
      created!.ride.shares!.reduce((sum, s) => sum + s.amountPaise, 0),
    ).toBe(12000);
    expect(created!.activity).toMatchObject({
      id: 'act-test-1',
      groupId: 'college-friends',
      amountPaise: 12000,
      type: 'Ride added',
    });
  });

  it('rejects invalid ride payloads (unknown group, mismatched shares, cross-group members, zero total)', () => {
    const validShares = passengers.map((p) => ({
      memberId: p.id,
      memberName: p.name,
      amountPaise: 3000,
    }));

    expect(
      createRideRecords(
        {
          groupId: 'non-existent',
          totalPaise: 12000,
          paidByMemberId: payer.id,
          paidByName: payer.name,
          splitType: 'equal',
          shares: validShares,
          dateTimeIso: '2026-11-27T10:00',
          dateTimeLabel: 'Today, 10:00 AM',
          description: '',
        },
        MOCK_GROUPS,
        MOCK_GROUP_MEMBERS,
      ),
    ).toBeNull();

    // Mismatched shares total
    expect(
      createRideRecords(
        {
          groupId: collegeGroup.id,
          totalPaise: 10000,
          paidByMemberId: payer.id,
          paidByName: payer.name,
          splitType: 'custom',
          shares: validShares,
          dateTimeIso: '2026-11-27T10:00',
          dateTimeLabel: 'Today, 10:00 AM',
          description: '',
        },
        MOCK_GROUPS,
        MOCK_GROUP_MEMBERS,
      ),
    ).toBeNull();

    // Member from another group cannot be charged
    expect(
      createRideRecords(
        {
          groupId: collegeGroup.id,
          totalPaise: 3000,
          paidByMemberId: payer.id,
          paidByName: payer.name,
          splitType: 'custom',
          shares: [
            {
              memberId: dailyMembers[0].id,
              memberName: dailyMembers[0].name,
              amountPaise: 3000,
            },
          ],
          dateTimeIso: '2026-11-27T10:00',
          dateTimeLabel: 'Today, 10:00 AM',
          description: '',
        },
        MOCK_GROUPS,
        MOCK_GROUP_MEMBERS,
      ),
    ).toBeNull();

    // Zero total paise rejected
    expect(
      createRideRecords(
        {
          groupId: collegeGroup.id,
          totalPaise: 0,
          paidByMemberId: payer.id,
          paidByName: payer.name,
          splitType: 'equal',
          shares: [],
          dateTimeIso: '2026-11-27T10:00',
          dateTimeLabel: 'Today, 10:00 AM',
          description: '',
        },
        MOCK_GROUPS,
        MOCK_GROUP_MEMBERS,
      ),
    ).toBeNull();
  });
});
