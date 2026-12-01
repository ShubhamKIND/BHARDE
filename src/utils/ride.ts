import type {
  ActivityItem,
  GroupMember,
  GroupRide,
  GroupSummary,
  RideShare,
  SplitType,
} from '../data/mockData';
import {
  calculateEqualSplitPaise,
  formatPaiseToInr,
  parseInrToPaise,
} from './money';

export interface CustomSplitEvaluation {
  parsedShares: Record<string, number | null>;
  allocatedPaise: number;
  allSharesPositive: boolean;
  diffPaise: number;
  isValid: boolean;
}

export function evaluateCustomSplit(
  totalPaise: number | null,
  orderedPassengers: GroupMember[],
  customInputs: Record<string, string>,
): CustomSplitEvaluation {
  const parsedShares: Record<string, number | null> = {};
  let allocatedPaise = 0;
  let allSharesPositive = orderedPassengers.length > 0;

  for (const passenger of orderedPassengers) {
    const parsed = parseInrToPaise(customInputs[passenger.id] ?? '');
    parsedShares[passenger.id] = parsed;
    if (parsed === null) {
      allSharesPositive = false;
    } else {
      allocatedPaise += parsed;
    }
  }

  const diffPaise = totalPaise !== null ? totalPaise - allocatedPaise : 0;
  const isValid =
    totalPaise !== null &&
    orderedPassengers.length > 0 &&
    allSharesPositive &&
    allocatedPaise === totalPaise;

  return {
    parsedShares,
    allocatedPaise,
    allSharesPositive,
    diffPaise,
    isValid,
  };
}

export interface RideFormValidationInput {
  group: GroupSummary | null;
  totalPaise: number | null;
  payerMember: GroupMember | null;
  orderedPassengers: GroupMember[];
  splitType: SplitType;
  customInputs: Record<string, string>;
  dateTimeLocal: string;
}

export interface RideFormValidationResult {
  isValid: boolean;
  error: string;
  shares: RideShare[];
  customEvaluation: CustomSplitEvaluation;
}

export function validateRideForm(
  input: RideFormValidationInput,
): RideFormValidationResult {
  const {
    group,
    totalPaise,
    payerMember,
    orderedPassengers,
    splitType,
    customInputs,
    dateTimeLocal,
  } = input;

  const customEvaluation = evaluateCustomSplit(
    totalPaise,
    orderedPassengers,
    customInputs,
  );

  const isDateValid =
    dateTimeLocal.trim().length > 0 &&
    !Number.isNaN(new Date(dateTimeLocal).getTime());

  let error = '';
  if (!group) {
    error = 'Select a group first.';
  } else if (totalPaise === null) {
    error = 'Enter a valid fare greater than ₹0.';
  } else if (!payerMember) {
    error = 'Select who paid the full fare.';
  } else if (orderedPassengers.length === 0) {
    error = 'Select at least one passenger.';
  } else if (splitType === 'equal') {
    if (totalPaise < orderedPassengers.length) {
      error = `Fare must be at least ${formatPaiseToInr(orderedPassengers.length)} to split equally among ${orderedPassengers.length} passengers.`;
    }
  } else if (splitType === 'custom') {
    if (!customEvaluation.allSharesPositive) {
      error = 'Enter a valid positive share for every selected passenger.';
    } else if (customEvaluation.allocatedPaise !== totalPaise) {
      error = `Custom shares must total ${formatPaiseToInr(totalPaise)}.`;
    }
  }
  if (!error && !isDateValid) {
    error = 'Select a valid date and time.';
  }

  const passengerIds = orderedPassengers.map((p) => p.id);
  const equalMap =
    totalPaise !== null && passengerIds.length > 0
      ? calculateEqualSplitPaise(totalPaise, passengerIds)
      : {};

  const shares: RideShare[] = orderedPassengers.map((passenger) => ({
    memberId: passenger.id,
    memberName: passenger.name,
    amountPaise:
      splitType === 'equal'
        ? (equalMap[passenger.id] ?? 0)
        : (customEvaluation.parsedShares[passenger.id] ?? 0),
  }));

  return {
    isValid: error === '',
    error,
    shares,
    customEvaluation,
  };
}

export interface CreateRidePayload {
  groupId: string;
  totalPaise: number;
  paidByMemberId: string;
  paidByName: string;
  splitType: SplitType;
  shares: RideShare[];
  dateTimeIso: string;
  dateTimeLabel: string;
  description: string;
}

export function createRideRecords(
  payload: CreateRidePayload,
  groups: GroupSummary[],
  members: GroupMember[],
  idSuffix: string = String(Date.now()),
): { ride: GroupRide; activity: ActivityItem } | null {
  const targetGroup = groups.find((g) => g.id === payload.groupId);
  if (!targetGroup) return null;

  if (!Number.isInteger(payload.totalPaise) || payload.totalPaise <= 0) {
    return null;
  }

  const groupMembers = members.filter((m) => m.groupId === payload.groupId);
  const payer = groupMembers.find((m) => m.id === payload.paidByMemberId);
  if (!payer) return null;

  if (payload.shares.length === 0) return null;

  let sharesSum = 0;
  for (const share of payload.shares) {
    const isGroupMember = groupMembers.some((m) => m.id === share.memberId);
    if (!isGroupMember) return null;
    if (!Number.isInteger(share.amountPaise) || share.amountPaise <= 0) {
      return null;
    }
    sharesSum += share.amountPaise;
  }

  if (sharesSum !== payload.totalPaise) return null;

  const rideTitle = payload.description.trim() || 'Shared rickshaw ride';
  const currentUserMember = groupMembers.find(
    (member) => member.isCurrentUser === true,
  );
  const isCurrentUserPayer = currentUserMember?.id === payer.id;

  const ride: GroupRide = {
    id: `ride-${idSuffix}`,
    groupId: targetGroup.id,
    description: rideTitle,
    dateTime: payload.dateTimeLabel,
    amountInr: Math.trunc(payload.totalPaise / 100),
    amountPaise: payload.totalPaise,
    paidBy: payer.name,
    participantCount: payload.shares.length,
    splitType: payload.splitType,
    shares: payload.shares,
  };

  const activity: ActivityItem = {
    id: `act-${idSuffix}`,
    groupId: targetGroup.id,
    type: 'Ride added',
    detail: rideTitle,
    groupName: targetGroup.name,
    timestamp: payload.dateTimeLabel,
    amountInr: Math.trunc(payload.totalPaise / 100),
    amountPaise: payload.totalPaise,
    direction: isCurrentUserPayer ? 'receive' : 'give',
  };

  return { ride, activity };
}
