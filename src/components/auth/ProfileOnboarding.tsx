/**
 * BHARDE Phase 5.4 — Profile Onboarding Screen
 *
 * Shown after successful phone OTP authentication when the user's profile
 * has no usable display name (i.e. it is the trigger's default "Member" fallback,
 * or is missing entirely).
 *
 * The trigger always creates a row; it sets "Member" if no metadata is present.
 * We treat "Member" as requiring onboarding because phone signup does not carry
 * a display name in raw_user_meta_data, so every new phone user lands here.
 *
 * Profile update path: authenticated PATCH to public.profiles via RLS-enforced
 * PostgREST — no service-role key involved.
 *
 * Props:
 *   userId   — authenticated user's ID (from AuthContext)
 *   onSaved  — callback invoked after profile is successfully saved
 */

import { type FormEvent, useRef, useState } from 'react';
import { supabase } from '../../lib/supabase';

const MIN_LENGTH = 2;
const MAX_LENGTH = 80;

interface ProfileOnboardingProps {
  readonly userId: string;
  readonly onSaved: () => void | Promise<void>;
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

export function ProfileOnboarding({ userId, onSaved }: ProfileOnboardingProps) {
  const [displayName, setDisplayName] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const savingRef = useRef(false);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (savingRef.current) return;

    const trimmed = displayName.trim();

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

    savingRef.current = true;
    setIsSaving(true);

    try {
      const { data, error } = await supabase
        .from('profiles')
        .update({ display_name: trimmed })
        .eq('id', userId)
        .select('id')
        .single();

      if (error || !data) {
        setSubmitError('Could not save your name. Please try again.');
        return;
      }

      await onSaved();
    } catch {
      setSubmitError('Network error. Please check your connection and try again.');
    } finally {
      setIsSaving(false);
      savingRef.current = false;
    }
  };

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-[var(--bg-page)] px-4 py-12">
      <div className="w-full max-w-sm">
        {/* Brand */}
        <div className="mb-10 text-center">
          <span className="font-[var(--font-heading)] text-4xl font-extrabold tracking-tight text-[var(--text-primary)]">
            BHARDE.
          </span>
          <p className="mt-2 text-sm text-[var(--text-secondary)]">
            One last step.
          </p>
        </div>

        <div className="editorial-card p-6 sm:p-8">
          <form onSubmit={handleSubmit} noValidate className="space-y-5">
            <div>
              <h1 className="font-[var(--font-heading)] text-xl font-bold text-[var(--text-primary)]">
                What should we call you?
              </h1>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Your name appears to group members when splitting rides.
              </p>
            </div>

            <div>
              <label
                htmlFor="display-name-input"
                className="block text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]"
              >
                Your name
              </label>
              <input
                id="display-name-input"
                type="text"
                autoComplete="name"
                value={displayName}
                onChange={(ev) => {
                  setDisplayName(ev.target.value);
                  if (fieldError) setFieldError(null);
                  if (submitError) setSubmitError(null);
                }}
                placeholder="e.g. Aarav Sharma"
                maxLength={MAX_LENGTH}
                className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm"
                aria-describedby={fieldError ? 'name-error' : undefined}
                autoFocus
                disabled={isSaving}
              />
              {fieldError && (
                <p
                  id="name-error"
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

            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-3 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {isSaving ? (
                <>
                  <LoadingSpinner />
                  <span>Saving…</span>
                </>
              ) : (
                'Continue'
              )}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
