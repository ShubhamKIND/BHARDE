/**
 * BHARDE Phase 5.4 — Profile Screen
 *
 * Top-level screen for the Profile navigation tab.
 * Renders account information, display-name editing, UPI payment details, and linked accounts.
 */

import { type FormEvent, useState, useRef } from 'react';
import { PROFILE_SELECT_COLUMNS, type Profile } from '../../context/AuthContext';
import { supabase } from '../../lib/supabase';
import { LinkedAccounts } from './LinkedAccounts';
import { PaymentDetailsSection } from './PaymentDetailsSection';

const MIN_LENGTH = 2;
const MAX_LENGTH = 80;

export interface ProfileScreenProps {
  readonly userId: string | null;
  readonly profile: Profile | null;
  readonly onSignOut: () => void;
  readonly onProfileUpdated?: () => void | Promise<void>;
}

function LoadingSpinner() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4 animate-spin"
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

export function ProfileScreen({
  userId,
  profile,
  onSignOut,
  onProfileUpdated,
}: ProfileScreenProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [nameInput, setNameInput] = useState(profile?.display_name ?? '');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const savingRef = useRef(false);

  const handleStartEdit = () => {
    setNameInput(profile?.display_name ?? '');
    setFieldError(null);
    setSubmitError(null);
    setSuccessMessage(null);
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setNameInput(profile?.display_name ?? '');
    setFieldError(null);
    setSubmitError(null);
  };

  const handleSaveName = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!userId || savingRef.current) return;

    const trimmed = nameInput.trim();

    if (trimmed.length < MIN_LENGTH) {
      setFieldError(`Name must be at least ${MIN_LENGTH} characters.`);
      return;
    }
    if (trimmed.length > MAX_LENGTH) {
      setFieldError(`Name must be ${MAX_LENGTH} characters or fewer.`);
      return;
    }
    if (trimmed.toLowerCase() === 'member') {
      setFieldError('Please enter your own name instead of "Member".');
      return;
    }

    setFieldError(null);
    setSubmitError(null);
    setSuccessMessage(null);
    savingRef.current = true;
    setIsSaving(true);

    try {
      const { data, error } = await supabase
        .from('profiles')
        .update({ display_name: trimmed, updated_at: new Date().toISOString() })
        .eq('id', userId)
        .select(PROFILE_SELECT_COLUMNS)
        .single();

      if (error || !data) {
        setSubmitError('Could not save your name. Please try again.');
        return;
      }

      if (onProfileUpdated) {
        await onProfileUpdated();
      }

      setIsEditing(false);
      setSuccessMessage('Profile name updated successfully.');
      setTimeout(() => {
        setSuccessMessage(null);
      }, 4000);
    } catch {
      setSubmitError('Network error. Please check your connection and try again.');
    } finally {
      setIsSaving(false);
      savingRef.current = false;
    }
  };

  return (
    <section aria-labelledby="profile-heading" className="space-y-6">
      {/* Page header */}
      <div>
        <p className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
          BHARDE.
        </p>
        <h1
          id="profile-heading"
          className="mt-1 font-[var(--font-heading)] text-3xl font-extrabold tracking-tight text-[var(--text-primary)]"
        >
          Profile
        </h1>
        <p className="mt-2 max-w-lg text-sm leading-relaxed text-[var(--text-secondary)]">
          Manage your account name, UPI payment details, QR code, and linked sign-in accounts.
        </p>
      </div>

      {successMessage && (
        <p
          role="status"
          aria-live="polite"
          className="rounded-[var(--radius-input)] border border-[var(--color-to-get)]/25 bg-[var(--bg-to-get)] px-4 py-3 text-sm font-medium text-[var(--color-to-get)]"
        >
          {successMessage}
        </p>
      )}

      {/* Identity card / Name Edit */}
      {profile && (
        <div className="editorial-card p-5 sm:p-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                Account Name
              </p>
              {!isEditing ? (
                <p className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
                  {profile.display_name}
                </p>
              ) : (
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  This name appears to group members when splitting rides.
                </p>
              )}
            </div>

            {!isEditing && (
              <button
                type="button"
                onClick={handleStartEdit}
                className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-card)] px-4 py-2 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
              >
                Edit Name
              </button>
            )}
          </div>

          {isEditing && (
            <form onSubmit={handleSaveName} noValidate className="mt-4 space-y-4 border-t border-[var(--border-default)] pt-4">
              <div>
                <label
                  htmlFor="profile-name-edit"
                  className="block text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]"
                >
                  New display name
                </label>
                <input
                  id="profile-name-edit"
                  type="text"
                  autoComplete="name"
                  value={nameInput}
                  onChange={(ev) => {
                    setNameInput(ev.target.value);
                    if (fieldError) setFieldError(null);
                    if (submitError) setSubmitError(null);
                  }}
                  placeholder="e.g. Aarav Sharma"
                  maxLength={MAX_LENGTH}
                  disabled={isSaving}
                  className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm"
                  aria-describedby={fieldError ? 'profile-name-error' : undefined}
                  autoFocus
                />
                {fieldError && (
                  <p
                    id="profile-name-error"
                    role="alert"
                    className="mt-1.5 text-xs font-medium text-[var(--color-to-give)]"
                  >
                    {fieldError}
                  </p>
                )}
              </div>

              {submitError && (
                <p
                  role="alert"
                  className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]"
                >
                  {submitError}
                </p>
              )}

              <div className="flex items-center gap-2.5">
                <button
                  type="submit"
                  disabled={isSaving}
                  className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  {isSaving ? (
                    <>
                      <LoadingSpinner />
                      <span>Saving…</span>
                    </>
                  ) : (
                    'Save Name'
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleCancelEdit}
                  disabled={isSaving}
                  className="inline-flex min-h-11 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-transparent px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* UPI payment details (optional UPI ID & QR code) */}
      <PaymentDetailsSection userId={userId} />

      {/* Linked accounts */}
      <LinkedAccounts userId={userId} />

      {/* Sign out */}
      <div className="pt-2">
        <button
          type="button"
          onClick={onSignOut}
          className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-transparent px-5 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
        >
          Sign Out
        </button>
      </div>
    </section>
  );
}
