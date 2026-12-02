/**
 * BHARDE Phase 5.4 — Profile Screen
 *
 * Top-level screen for the Profile navigation tab.
 * Renders account information and the Linked Accounts panel.
 */

import type { Profile } from '../../context/AuthContext';
import { LinkedAccounts } from './LinkedAccounts';
import { PaymentDetailsSection } from './PaymentDetailsSection';

export interface ProfileScreenProps {
  readonly userId: string | null;
  readonly profile: Profile | null;
  readonly onSignOut: () => void;
}

export function ProfileScreen({ userId, profile, onSignOut }: ProfileScreenProps) {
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
          Manage your UPI payment details, QR code, and linked sign-in accounts.
        </p>
      </div>

      {/* Identity card */}
      {profile && (
        <div className="editorial-card p-5 sm:p-6">
          <p className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
            Account
          </p>
          <p className="mt-1 text-lg font-semibold text-[var(--text-primary)]">
            {profile.display_name}
          </p>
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
