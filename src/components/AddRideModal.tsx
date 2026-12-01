import { useState, useRef, type FormEvent } from 'react';
import {
  type GroupMember,
  type GroupSummary,
  type SplitType,
} from '../data/mockData';
import {
  calculateEqualSplitPaise,
  formatPaiseToInr,
  parseInrToPaise,
} from '../utils/money';
import {
  validateRideForm,
  type CreateRidePayload,
} from '../utils/ride';
import type { PendingRideSubmission } from '../utils/appReducer';
import { CheckCircleIcon, ChevronRightIcon, UsersIcon } from './Icons';
import { Modal } from './Modal';

export type NewRidePayload = CreateRidePayload;

interface AddRideModalProps {
  initialGroupId: string | null;
  groups: GroupSummary[];
  members: GroupMember[];
  submitError?: string | null;
  pendingSubmission?: PendingRideSubmission | null;
  onClearError?: () => void;
  onClose: () => void;
  onConfirmRide: (payload: NewRidePayload) => Promise<void> | void;
}

type ModalStep = 'select-group' | 'form' | 'preview' | 'conflict';

function getDefaultDateTimeLocal(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function formatDateTimeLabel(dateTimeLocal: string): string {
  const parsed = new Date(dateTimeLocal);
  if (Number.isNaN(parsed.getTime())) {
    return dateTimeLocal;
  }

  const now = new Date();
  const isSameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();

  const timePart = parsed.toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  if (isSameDay) {
    return `Today, ${timePart}`;
  }

  const datePart = parsed.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
  });

  return `${datePart}, ${timePart}`;
}

function getInitials(name: string): string {
  return name.trim().charAt(0).toUpperCase() || '?';
}

export function AddRideModal({
  initialGroupId,
  groups,
  members,
  submitError = null,
  pendingSubmission = null,
  onClearError,
  onClose,
  onConfirmRide,
}: AddRideModalProps) {
  const isPendingActive = Boolean(pendingSubmission);
  const hasGroupConflict =
    isPendingActive &&
    initialGroupId !== null &&
    pendingSubmission?.groupId !== initialGroupId;

  const isGroupLocked = (initialGroupId !== null || isPendingActive) && !hasGroupConflict;
  const [step, setStep] = useState<ModalStep>(
    hasGroupConflict
      ? 'conflict'
      : isPendingActive
        ? 'preview'
        : initialGroupId
          ? 'form'
          : 'select-group',
  );
  const [selectedGroupId, setSelectedGroupId] = useState<string>(
    hasGroupConflict
      ? (initialGroupId ?? '')
      : (pendingSubmission?.groupId ?? initialGroupId ?? ''),
  );

  const selectedGroup =
    groups.find((group) => group.id === selectedGroupId) ?? null;
  const groupMembers = selectedGroup
    ? members.filter((member) => member.groupId === selectedGroup.id)
    : [];

  const defaultPayerId =
    pendingSubmission?.payload.paidByMemberId ??
    groupMembers.find((member) => member.isCurrentUser)?.id ??
    groupMembers[0]?.id ??
    '';

  const [fareInput, setFareInput] = useState(
    pendingSubmission
      ? (pendingSubmission.payload.totalPaise / 100).toString()
      : '',
  );
  const [paidByMemberId, setPaidByMemberId] = useState(defaultPayerId);
  const [selectedPassengerIds, setSelectedPassengerIds] = useState<string[]>(
    pendingSubmission
      ? pendingSubmission.payload.shares.map((s) => s.memberId)
      : [],
  );
  const [splitType, setSplitType] = useState<SplitType>(
    pendingSubmission ? pendingSubmission.payload.splitType : 'equal',
  );
  const [customInputs, setCustomInputs] = useState<Record<string, string>>(
    pendingSubmission && pendingSubmission.payload.splitType === 'custom'
      ? Object.fromEntries(
          pendingSubmission.payload.shares.map((s) => [
            s.memberId,
            (s.amountPaise / 100).toString(),
          ]),
        )
      : {},
  );
  const [dateTimeLocal, setDateTimeLocal] = useState(
    pendingSubmission?.payload.dateTimeIso ?? getDefaultDateTimeLocal,
  );
  const [description, setDescription] = useState(
    pendingSubmission?.payload.description ?? '',
  );
  const [validationError, setValidationError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);

  const handleChooseGroup = (groupId: string) => {
    const nextGroupMembers = members.filter(
      (member) => member.groupId === groupId,
    );
    const nextDefaultPayer =
      nextGroupMembers.find((member) => member.isCurrentUser)?.id ??
      nextGroupMembers[0]?.id ??
      '';

    setSelectedGroupId(groupId);
    setPaidByMemberId(nextDefaultPayer);
    setSelectedPassengerIds([]);
    setCustomInputs({});
    setValidationError('');
    setStep('form');
  };

  const togglePassenger = (memberId: string) => {
    setValidationError('');
    setSelectedPassengerIds((prev) =>
      prev.includes(memberId)
        ? prev.filter((id) => id !== memberId)
        : [...prev, memberId],
    );
  };

  const orderedSelectedPassengers = groupMembers.filter((member) =>
    selectedPassengerIds.includes(member.id),
  );
  const orderedPassengerIds = orderedSelectedPassengers.map((m) => m.id);

  const totalPaise = parseInrToPaise(fareInput);
  const payerMember =
    groupMembers.find((member) => member.id === paidByMemberId) ?? null;

  const equalSharesMap =
    totalPaise !== null && orderedPassengerIds.length > 0
      ? calculateEqualSplitPaise(totalPaise, orderedPassengerIds)
      : {};

  const validation = validateRideForm({
    group: selectedGroup,
    totalPaise,
    payerMember,
    orderedPassengers: orderedSelectedPassengers,
    splitType,
    customInputs,
    dateTimeLocal,
  });

  const {
    allocatedPaise: customAllocatedPaise,
    allSharesPositive: allCustomSharesPositive,
    diffPaise: customDiffPaise,
  } = validation.customEvaluation;

  const isFormValid = validation.isValid;
  const finalShares = validation.shares;

  const handleReviewSplit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!validation.isValid) {
      setValidationError(validation.error);
      return;
    }

    setValidationError('');
    setStep('preview');
  };

  const handleConfirm = async () => {
    const currentlySubmitting =
      isSubmittingRef.current || (isSubmitting && !submitError);
    if (!isFormValid || currentlySubmitting || !selectedGroup || !payerMember || totalPaise === null) {
      return;
    }

    isSubmittingRef.current = true;
    onClearError?.();
    setIsSubmitting(true);
    try {
      await onConfirmRide({
        groupId: selectedGroup.id,
        totalPaise,
        paidByMemberId: payerMember.id,
        paidByName: payerMember.name,
        splitType,
        shares: finalShares,
        dateTimeIso: dateTimeLocal,
        dateTimeLabel: formatDateTimeLabel(dateTimeLocal),
        description: description.trim(),
      });
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const modalTitle =
    step === 'conflict'
      ? 'Unresolved Submission in Another Group'
      : step === 'select-group'
        ? 'Select Group'
        : step === 'preview'
          ? 'Review Split'
          : 'Add Ride';

  const modalDescription =
    step === 'conflict'
      ? 'You have an unresolved ride submission that must be resolved first.'
      : step === 'select-group'
        ? 'Choose which group this shared rickshaw ride belongs to.'
        : step === 'preview'
          ? 'Check the fare breakdown before adding this ride.'
          : 'Enter the fare, who paid, and who rode together.';

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={modalTitle}
      description={modalDescription}
      titleId="add-ride-modal-title"
    >
      {step === 'conflict' && (
        <div className="space-y-4">
          <div className="rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 text-sm">
            <p className="font-semibold text-[var(--text-primary)]">
              Unresolved Ride in {groups.find((g) => g.id === pendingSubmission?.groupId)?.name ?? 'Another Group'}
            </p>
            <p className="mt-1.5 text-xs text-[var(--text-secondary)]">
              You have an unresolved ride submission of{' '}
              <strong className="text-[var(--text-primary)]">
                {formatPaiseToInr(pendingSubmission?.payload.totalPaise ?? 0)}
              </strong>{' '}
              in{' '}
              <strong>
                {groups.find((g) => g.id === pendingSubmission?.groupId)?.name ?? 'another group'}
              </strong>.
            </p>
            <p className="mt-2 text-xs text-[var(--text-secondary)]">
              To protect financial consistency and avoid duplicate records, you must resolve or retry that ride before creating a new ride in{' '}
              <strong>
                {groups.find((g) => g.id === initialGroupId)?.name ?? 'this group'}
              </strong>.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => {
                if (pendingSubmission) {
                  setSelectedGroupId(pendingSubmission.groupId);
                  setStep('preview');
                }
              }}
              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
            >
              Go to {groups.find((g) => g.id === pendingSubmission?.groupId)?.name ?? 'Pending'} Submission
            </button>
          </div>
        </div>
      )}

      {step === 'select-group' && (
        <div className="space-y-3">
          {groups.map((group) => (
            <button
              key={group.id}
              type="button"
              onClick={() => handleChooseGroup(group.id)}
              className="flex min-h-12 w-full items-center justify-between gap-3 rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-page)] px-4 py-3 text-left transition-colors hover:border-[var(--color-ink-black)]/35 hover:bg-[var(--bg-subtle)]"
            >
              <div className="min-w-0">
                <p className="font-[var(--font-heading)] text-sm font-bold text-[var(--text-primary)]">
                  {group.name}
                </p>
                <p className="mt-0.5 inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <UsersIcon className="h-3.5 w-3.5" />
                  <span>{group.memberCount} members</span>
                </p>
              </div>
              <ChevronRightIcon className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
            </button>
          ))}

          <div className="flex justify-end pt-2">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {step === 'form' && selectedGroup && (
        <form onSubmit={handleReviewSplit} noValidate className="space-y-5">
          {/* A. Selected Group (Read-only) */}
          <div className="flex items-center justify-between gap-3 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] px-3.5 py-2.5">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                Group
              </p>
              <p className="truncate text-sm font-bold text-[var(--text-primary)]">
                {selectedGroup.name}
              </p>
            </div>
            {!isGroupLocked && (
              <button
                type="button"
                onClick={() => setStep('select-group')}
                className="min-h-12 shrink-0 px-2 text-xs font-semibold text-[var(--text-primary)] underline-offset-4 hover:underline"
              >
                Change
              </button>
            )}
          </div>

          {/* B. Total Fare */}
          <div>
            <label
              htmlFor="ride-total-fare"
              className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
            >
              Total fare (INR)
            </label>
            <div className="relative mt-1.5">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 font-[var(--font-numeric)] text-base font-bold text-[var(--text-secondary)]"
              >
                ₹
              </span>
              <input
                id="ride-total-fare"
                type="text"
                inputMode="decimal"
                value={fareInput}
                onChange={(event) => {
                  setFareInput(event.target.value);
                  if (validationError) setValidationError('');
                }}
                placeholder="120"
                className="amount min-h-12 w-full py-2.5 pr-3.5 pl-8 text-base font-bold"
                autoFocus
              />
            </div>
            {totalPaise !== null && (
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                Total: <span className="amount font-semibold text-[var(--text-primary)]">{formatPaiseToInr(totalPaise)}</span>
              </p>
            )}
          </div>

          {/* C. Paid By */}
          <fieldset className="space-y-2">
            <legend className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
              Paid by
            </legend>
            <p className="text-xs text-[var(--text-secondary)]">
              Person who paid the full fare. The payer does not have to be a passenger.
            </p>
            <div className="grid grid-cols-2 gap-2 pt-1">
              {groupMembers.map((member) => {
                const isPayer = paidByMemberId === member.id;
                return (
                  <button
                    key={member.id}
                    type="button"
                    onClick={() => {
                      setPaidByMemberId(member.id);
                      if (validationError) setValidationError('');
                    }}
                    aria-pressed={isPayer}
                    className={`flex min-h-12 items-center gap-2.5 rounded-[var(--radius-button)] border px-3 py-2 text-left text-sm font-medium transition-colors ${
                      isPayer
                        ? 'border-[var(--color-ink-black)] bg-[var(--color-ink-black)] text-[var(--color-card-white)]'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
                    }`}
                  >
                    <span
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                        isPayer
                          ? 'bg-[var(--color-card-white)] text-[var(--color-ink-black)]'
                          : 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                      }`}
                    >
                      {getInitials(member.name)}
                    </span>
                    <span className="truncate">
                      {member.name}
                      {member.isCurrentUser ? ' (You)' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          {/* D. Passengers */}
          <fieldset className="space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <legend className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                Passengers
              </legend>
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                {orderedSelectedPassengers.length} selected
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {groupMembers.map((member) => {
                const isSelected = selectedPassengerIds.includes(member.id);
                return (
                  <button
                    key={member.id}
                    type="button"
                    onClick={() => togglePassenger(member.id)}
                    aria-pressed={isSelected}
                    className={`flex min-h-12 items-center justify-between gap-2 rounded-[var(--radius-button)] border px-3 py-2 text-left text-sm font-medium transition-colors ${
                      isSelected
                        ? 'border-[var(--color-ink-black)] bg-[var(--bg-subtle)] font-semibold text-[var(--text-primary)]'
                        : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-page)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--bg-page)] text-xs font-bold text-[var(--text-primary)]">
                        {getInitials(member.name)}
                      </span>
                      <span className="truncate">{member.name}</span>
                    </span>
                    {isSelected && (
                      <CheckCircleIcon className="h-4 w-4 shrink-0 text-[var(--text-primary)]" />
                    )}
                  </button>
                );
              })}
            </div>
          </fieldset>

          {/* E. Split Type */}
          <div className="space-y-3">
            <span className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
              Split type
            </span>
            <div
              role="radiogroup"
              aria-label="Split type"
              className="grid grid-cols-2 gap-1 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-page)] p-1"
            >
              {(
                [
                  { id: 'equal', label: 'Equal Split' },
                  { id: 'custom', label: 'Custom Split' },
                ] as const
              ).map((option) => {
                const isActive = splitType === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={isActive}
                    onClick={() => {
                      setSplitType(option.id);
                      if (validationError) setValidationError('');
                    }}
                    className={`min-h-12 rounded-[calc(var(--radius-button)-4px)] px-3 py-2 text-xs font-semibold transition-colors sm:text-sm ${
                      isActive
                        ? 'bg-[var(--color-ink-black)] text-[var(--color-card-white)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            {orderedSelectedPassengers.length > 0 && (
              <div className="space-y-2 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] p-3.5">
                {splitType === 'equal' ? (
                  totalPaise !== null &&
                  totalPaise < orderedSelectedPassengers.length ? (
                    <p className="text-xs font-medium text-[var(--color-to-give)]">
                      Fare must be at least{' '}
                      {formatPaiseToInr(orderedSelectedPassengers.length)} to
                      split equally among {orderedSelectedPassengers.length}{' '}
                      passengers.
                    </p>
                  ) : (
                    <ul className="m-0 list-none space-y-1.5 p-0">
                      {orderedSelectedPassengers.map((passenger) => (
                        <li
                          key={passenger.id}
                          className="flex items-center justify-between text-sm"
                        >
                          <span className="text-[var(--text-primary)]">
                            {passenger.name}
                          </span>
                          <span className="amount font-bold text-[var(--text-primary)]">
                            {totalPaise !== null
                              ? formatPaiseToInr(
                                  equalSharesMap[passenger.id] ?? 0,
                                )
                              : '—'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )
                ) : (
                  <div className="space-y-2.5">
                    {orderedSelectedPassengers.map((passenger) => (
                      <div
                        key={passenger.id}
                        className="flex items-center justify-between gap-3"
                      >
                        <label
                          htmlFor={`custom-share-${passenger.id}`}
                          className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--text-primary)]"
                        >
                          {passenger.name}
                        </label>
                        <div className="relative w-28 shrink-0">
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-[var(--font-numeric)] text-xs font-bold text-[var(--text-secondary)]"
                          >
                            ₹
                          </span>
                          <input
                            id={`custom-share-${passenger.id}`}
                            type="text"
                            inputMode="decimal"
                            value={customInputs[passenger.id] ?? ''}
                            onChange={(event) => {
                              setCustomInputs((prev) => ({
                                ...prev,
                                [passenger.id]: event.target.value,
                              }));
                              if (validationError) setValidationError('');
                            }}
                            placeholder="0.00"
                            className="amount min-h-12 w-full py-2 pr-2.5 pl-6 text-right text-sm font-bold"
                          />
                        </div>
                      </div>
                    ))}

                    <div className="border-t border-[var(--border-default)] pt-2 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-secondary)]">
                          Allocated
                        </span>
                        <span className="amount font-bold text-[var(--text-primary)]">
                          {formatPaiseToInr(customAllocatedPaise)}
                          {totalPaise !== null
                            ? ` / ${formatPaiseToInr(totalPaise)}`
                            : ''}
                        </span>
                      </div>

                      {totalPaise !== null && (
                        <p
                          className={`mt-1 font-medium ${
                            customDiffPaise === 0 && allCustomSharesPositive
                              ? 'text-[var(--color-success-green)]'
                              : customDiffPaise > 0
                                ? 'text-[var(--color-warning-amber)]'
                                : 'text-[var(--color-to-give)]'
                          }`}
                        >
                          {customDiffPaise === 0 && allCustomSharesPositive
                            ? 'Allocation matches total fare.'
                            : customDiffPaise > 0
                              ? `Remaining: ${formatPaiseToInr(customDiffPaise)}`
                              : `Excess: ${formatPaiseToInr(Math.abs(customDiffPaise))}`}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* F. Date and Time */}
          <div>
            <label
              htmlFor="ride-datetime"
              className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
            >
              Date &amp; time
            </label>
            <input
              id="ride-datetime"
              type="datetime-local"
              value={dateTimeLocal}
              onChange={(event) => {
                setDateTimeLocal(event.target.value);
                if (validationError) setValidationError('');
              }}
              className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm"
            />
          </div>

          {/* G. Description */}
          <div>
            <label
              htmlFor="ride-description"
              className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
            >
              Description (optional)
            </label>
            <input
              id="ride-description"
              type="text"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="e.g. College to Station"
              className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm"
            />
          </div>

          {validationError && (
            <p
              role="alert"
              className="text-xs font-medium text-[var(--color-to-give)]"
            >
              {validationError}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
            >
              Review Split
            </button>
          </div>
        </form>
      )}

      {step === 'preview' && selectedGroup && payerMember && totalPaise !== null && (
        <div className="space-y-4">
          <div className="space-y-3 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] p-4">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                Total fare
              </span>
              <span className="amount text-xl font-extrabold text-[var(--text-primary)]">
                {formatPaiseToInr(totalPaise)}
              </span>
            </div>

            <div className="space-y-1.5 border-t border-[var(--border-default)] pt-3 text-sm">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[var(--text-secondary)]">Group</span>
                <span className="font-semibold text-[var(--text-primary)]">
                  {selectedGroup.name}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[var(--text-secondary)]">Paid by</span>
                <span className="font-semibold text-[var(--text-primary)]">
                  {payerMember.name}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[var(--text-secondary)]">Split type</span>
                <span className="font-medium text-[var(--text-primary)]">
                  {splitType === 'equal' ? 'Equal Split' : 'Custom Split'}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[var(--text-secondary)]">Date &amp; time</span>
                <span className="font-medium text-[var(--text-primary)]">
                  {formatDateTimeLabel(dateTimeLocal)}
                </span>
              </div>
              {description.trim() && (
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-[var(--text-secondary)]">Note</span>
                  <span className="text-right font-medium text-[var(--text-primary)]">
                    {description.trim()}
                  </span>
                </div>
              )}
            </div>

            <div className="border-t border-[var(--border-default)] pt-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                  Passengers ({finalShares.length})
                </span>
                {!selectedPassengerIds.includes(payerMember.id) && (
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    Payer is not riding
                  </span>
                )}
              </div>
              <ul className="m-0 mt-2 list-none space-y-1.5 p-0">
                {finalShares.map((share) => (
                  <li
                    key={share.memberId}
                    className="flex items-center justify-between text-sm"
                  >
                    <span className="text-[var(--text-primary)]">
                      {share.memberName}
                    </span>
                    <span className="amount font-bold text-[var(--text-primary)]">
                      {formatPaiseToInr(share.amountPaise)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {isPendingActive && (
            <div className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
              <span className="font-semibold text-[var(--text-primary)]">
                Pending submission recovered:{' '}
              </span>
              A previous request had an uncertain outcome. Retry this exact submission to complete or verify creation.
            </div>
          )}

          {(submitError || (isPendingActive && pendingSubmission?.error)) && (
            <p
              role="alert"
              className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]"
            >
              {submitError || pendingSubmission?.error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {isPendingActive ? (
              <button
                type="button"
                onClick={onClose}
                disabled={isSubmitting && !submitError}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
              >
                Close
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  onClearError?.();
                  setIsSubmitting(false);
                  setStep('form');
                }}
                disabled={isSubmitting && !submitError}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
              >
                Back / Edit
              </button>
            )}
            <button
              type="button"
              onClick={handleConfirm}
              disabled={!isFormValid || (isSubmitting && !submitError)}
              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
            >
              {isSubmitting && !submitError ? 'Saving...' : 'Confirm Ride'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
