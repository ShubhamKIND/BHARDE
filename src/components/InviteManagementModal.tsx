import { useEffect, useRef, useState, type FormEvent } from 'react';
import { supabase } from '../lib/supabase';
import {
  createGroupInvite,
  fetchGroupInvites,
  revokeGroupInvite,
  generateIdempotencyKey,
  type GroupInviteSummary,
  type InviteStatus,
} from '../lib/groupService';
import { Modal } from './Modal';
import { CheckCircleIcon, ClockIcon, XCircleIcon } from './Icons';

interface InviteManagementModalProps {
  isOpen: boolean;
  onClose: () => void;
  groupId: string;
}

const EXPIRY_OPTIONS = [
  { label: '24 hours', value: 24 },
  { label: '48 hours', value: 48 },
  { label: '72 hours (3 days)', value: 72 },
  { label: '1 week', value: 168 },
  { label: '2 weeks', value: 336 },
  { label: '30 days', value: 720 },
  { label: 'No expiry', value: 0 },
];

const STATUS_BADGES: Record<
  InviteStatus,
  { label: string; badgeClass: string; icon?: React.ReactNode }
> = {
  ACTIVE: {
    label: 'Active',
    badgeClass:
      'border-[var(--color-success-green)]/25 bg-[var(--color-success-green)]/10 text-[var(--color-success-green)]',
    icon: <CheckCircleIcon className="h-3 w-3 shrink-0" />,
  },
  REVOKED: {
    label: 'Revoked',
    badgeClass:
      'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
    icon: <XCircleIcon className="h-3 w-3 shrink-0" />,
  },
  EXPIRED: {
    label: 'Expired',
    badgeClass:
      'border-[var(--color-warning-amber)]/25 bg-[var(--color-warning-amber)]/10 text-[var(--color-warning-amber)]',
    icon: <ClockIcon className="h-3 w-3 shrink-0" />,
  },
  EXHAUSTED: {
    label: 'Exhausted',
    badgeClass:
      'border-[var(--color-to-give)]/25 bg-[var(--bg-to-give)] text-[var(--color-to-give)]',
    icon: <XCircleIcon className="h-3 w-3 shrink-0" />,
  },
};

export function InviteManagementModal({
  isOpen,
  onClose,
  groupId,
}: InviteManagementModalProps) {
  // Invites list state
  const [invites, setInvites] = useState<ReadonlyArray<GroupInviteSummary>>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  // Create form state
  const [expiresInHours, setExpiresInHours] = useState<number>(72);
  const [maxUsesInput, setMaxUsesInput] = useState<string>('');
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Freshly created code state (only retained until dismissed or closed)
  const [newInviteCode, setNewInviteCode] = useState<string | null>(null);
  const [isReplayWithoutCode, setIsReplayWithoutCode] = useState(false);
  const [copied, setCopied] = useState(false);

  // Revoke state
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  // Stable idempotency keys
  const createKeyRef = useRef<string>(generateIdempotencyKey());
  const revokeKeyMapRef = useRef<Map<string, string>>(new Map());

  const handleClose = () => {
    setNewInviteCode(null);
    setIsReplayWithoutCode(false);
    setCopied(false);
    setCreateError(null);
    setRevokeError(null);
    setConfirmRevokeId(null);
    onClose();
  };

  // Load invitations when modal opens or groupId changes
  useEffect(() => {
    if (!isOpen) return;

    let isMounted = true;

    // Use queueMicrotask so setState happens asynchronously during fetch start
    queueMicrotask(() => {
      if (isMounted) {
        setIsLoading(true);
        setListError(null);
      }
    });

    fetchGroupInvites(supabase, groupId)
      .then((data) => {
        if (isMounted) {
          setInvites(data);
          setIsLoading(false);
        }
      })
      .catch((err: Error) => {
        if (isMounted) {
          setListError(err.message || 'Failed to load invitations.');
          setIsLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen, groupId]);

  const handleCreateInvite = async (e: FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    setRevokeError(null);

    let parsedMaxUses: number | null = null;
    if (maxUsesInput.trim().length > 0) {
      const num = Number(maxUsesInput.trim());
      if (isNaN(num) || !Number.isInteger(num) || num <= 0 || num > 1000) {
        setCreateError('Maximum uses must be a whole number between 1 and 1000.');
        return;
      }
      parsedMaxUses = num;
    }

    setIsCreating(true);

    try {
      const result = await createGroupInvite(supabase, {
        groupId,
        expiresInHours: expiresInHours === 0 ? null : expiresInHours,
        maxUses: parsedMaxUses,
        idempotencyKey: createKeyRef.current,
      });

      // Prepare a new key for next distinct creation
      createKeyRef.current = generateIdempotencyKey();

      if (result.status === 'CREATED' && result.inviteCode) {
        setNewInviteCode(result.inviteCode);
        setIsReplayWithoutCode(false);
      } else if (result.status === 'ALREADY_CREATED') {
        setIsReplayWithoutCode(true);
        setNewInviteCode(null);
      }

      // Reset form fields
      setMaxUsesInput('');
      setExpiresInHours(72);

      // Refresh list
      const refreshed = await fetchGroupInvites(supabase, groupId);
      setInvites(refreshed);
    } catch (err: unknown) {
      setCreateError(
        err instanceof Error ? err.message : 'Failed to create invitation.',
      );
    } finally {
      setIsCreating(false);
    }
  };

  const handleCopyCode = async () => {
    if (!newInviteCode) return;
    try {
      await navigator.clipboard.writeText(newInviteCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback or ignore clipboard permission error
    }
  };

  const handleRevokeConfirm = async (inviteId: string) => {
    setRevokeError(null);
    setRevokingId(inviteId);

    let key = revokeKeyMapRef.current.get(inviteId);
    if (!key) {
      key = generateIdempotencyKey();
      revokeKeyMapRef.current.set(inviteId, key);
    }

    try {
      await revokeGroupInvite(supabase, {
        groupId,
        inviteId,
        idempotencyKey: key,
      });

      setConfirmRevokeId(null);

      // Refresh list
      const refreshed = await fetchGroupInvites(supabase, groupId);
      setInvites(refreshed);
    } catch (err: unknown) {
      setRevokeError(
        err instanceof Error ? err.message : 'Failed to revoke invitation.',
      );
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title="Manage Group Invites"
      description="Create, view, and revoke invitations for this group."
      titleId="invite-management-title"
    >
      <div className="mt-4 space-y-6">
        {/* --- Create Invitation Form --- */}
        <section
          aria-labelledby="create-invite-heading"
          className="rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4 sm:p-5"
        >
          <h3
            id="create-invite-heading"
            className="text-sm font-bold text-[var(--text-primary)]"
          >
            Create New Invite
          </h3>

          <form onSubmit={handleCreateInvite} className="mt-3 space-y-3">
            <div>
              <label
                htmlFor="invite-expiry"
                className="block text-xs font-semibold text-[var(--text-secondary)]"
              >
                Expires after
              </label>
              <select
                id="invite-expiry"
                value={expiresInHours}
                onChange={(e) => {
                  setExpiresInHours(Number(e.target.value));
                  createKeyRef.current = generateIdempotencyKey();
                }}
                disabled={isCreating}
                className="mt-1 block w-full rounded-[var(--radius-field)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--color-brand)] focus:outline-none"
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="invite-max-uses"
                className="block text-xs font-semibold text-[var(--text-secondary)]"
              >
                Maximum uses (optional)
              </label>
              <input
                id="invite-max-uses"
                type="number"
                min="1"
                max="1000"
                placeholder="Unlimited"
                value={maxUsesInput}
                onChange={(e) => {
                  setMaxUsesInput(e.target.value);
                  createKeyRef.current = generateIdempotencyKey();
                }}
                disabled={isCreating}
                className="mt-1 block w-full rounded-[var(--radius-field)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--color-brand)] focus:outline-none"
              />
            </div>

            {createError && (
              <p role="alert" className="text-xs text-[var(--color-to-give)]">
                {createError}
              </p>
            )}

            <button
              type="submit"
              disabled={isCreating}
              className="w-full rounded-[var(--radius-pill)] bg-[var(--color-brand)] px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:opacity-90 disabled:opacity-50"
            >
              {isCreating ? 'Creating...' : 'Create Invite'}
            </button>
          </form>
        </section>

        {/* --- Plaintext Code Display (After Creation) --- */}
        {newInviteCode && (
          <section
            role="status"
            aria-label="New invite created"
            className="rounded-[var(--radius-card)] border border-[var(--color-success-green)]/30 bg-[var(--color-success-green)]/10 p-4 sm:p-5"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-[var(--color-success-green)]">
                  Invite Created Successfully
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Save or share this code now. For security, it cannot be recovered after you close this modal.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNewInviteCode(null)}
                aria-label="Dismiss code"
                className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                ✕
              </button>
            </div>

            <div className="mt-3 flex items-center gap-2">
              <code className="block flex-1 select-all overflow-x-auto rounded-[var(--radius-field)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs font-semibold text-[var(--text-primary)] sm:text-sm">
                {newInviteCode}
              </code>
              <button
                type="button"
                onClick={handleCopyCode}
                className="shrink-0 rounded-[var(--radius-pill)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                {copied ? 'Copied!' : 'Copy'}
              </button>
            </div>
          </section>
        )}

        {/* --- Replay Without Code Warning --- */}
        {isReplayWithoutCode && (
          <section
            role="status"
            aria-label="Invite already created"
            className="rounded-[var(--radius-card)] border border-[var(--color-warning-amber)]/30 bg-[var(--color-warning-amber)]/10 p-4"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-xs font-bold text-[var(--color-warning-amber)]">
                  Invite Already Created (Replay)
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  This invite was already created previously. The original invite code cannot be displayed again because plaintext codes are never stored on the server. Please generate a new invite if needed.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsReplayWithoutCode(false)}
                aria-label="Dismiss message"
                className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                ✕
              </button>
            </div>
          </section>
        )}

        {/* --- Invites List --- */}
        <section aria-labelledby="invites-list-heading">
          <div className="flex items-baseline justify-between">
            <h3
              id="invites-list-heading"
              className="text-sm font-bold text-[var(--text-primary)]"
            >
              Existing Invites
            </h3>
            <span className="text-xs text-[var(--text-secondary)]">
              {invites.length} total
            </span>
          </div>

          {revokeError && (
            <p role="alert" className="mt-2 text-xs text-[var(--color-to-give)]">
              {revokeError}
            </p>
          )}

          {isLoading ? (
            <p className="mt-3 text-xs text-[var(--text-secondary)]">
              Loading invitations...
            </p>
          ) : listError ? (
            <p role="alert" className="mt-3 text-xs text-[var(--color-to-give)]">
              {listError}
            </p>
          ) : invites.length === 0 ? (
            <p className="mt-3 text-xs text-[var(--text-secondary)]">
              No invitations created yet.
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-[var(--border-default)] rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
              {invites.map((inv) => {
                const badge = STATUS_BADGES[inv.status];
                const isConfirming = confirmRevokeId === inv.id;
                const isThisRevoking = revokingId === inv.id;

                const expiresFormatted = inv.expiresAt
                  ? new Date(inv.expiresAt).toLocaleDateString('en-IN', {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : 'No expiry';

                const createdFormatted = new Date(inv.createdAt).toLocaleDateString(
                  'en-IN',
                  {
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                  },
                );

                return (
                  <li
                    key={inv.id}
                    className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.badgeClass}`}
                        >
                          {badge.icon}
                          {badge.label}
                        </span>
                        <span className="text-xs text-[var(--text-secondary)]">
                          Created {createdFormatted}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 text-xs text-[var(--text-secondary)]">
                        <span>Expires: {expiresFormatted}</span>
                        <span>
                          Uses: {inv.useCount} /{' '}
                          {inv.maxUses !== null ? inv.maxUses : 'unlimited'}
                        </span>
                      </div>
                    </div>

                    {inv.status === 'ACTIVE' && (
                      <div className="mt-2 sm:mt-0">
                        {isConfirming ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleRevokeConfirm(inv.id)}
                              disabled={isThisRevoking}
                              className="rounded-[var(--radius-field)] bg-[var(--color-to-give)] px-2.5 py-1 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                            >
                              {isThisRevoking ? 'Revoking...' : 'Confirm Revoke'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRevokeId(null)}
                              disabled={isThisRevoking}
                              className="rounded-[var(--radius-field)] border border-[var(--border-default)] px-2 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmRevokeId(inv.id)}
                            className="rounded-[var(--radius-field)] border border-[var(--color-to-give)]/40 px-2.5 py-1 text-xs font-semibold text-[var(--color-to-give)] hover:bg-[var(--bg-to-give)]"
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  );
}
