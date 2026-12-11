/**
 * BHARDE Phase 5.4 — Authentication Context & Provider
 *
 * Provides centralized Supabase authentication state and user profile management.
 *
 * Security & Integrity Guarantees:
 * - Restores verified sessions from Supabase Auth storage on application boot.
 * - Keeps onAuthStateChange synchronous (no awaited Supabase calls inside callback).
 * - Prevents initial getSession() from overwriting newer auth state change events.
 * - Fetches public.profiles in a dedicated effect keyed on user ID.
 * - Distinguishes profile fetch errors from missing profile rows via profileStatus.
 * - Guards against race conditions and stale async profile responses.
 * - Suppresses redundant profile fetches during token refresh events.
 * - Safely clears sensitive state on sign-out.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Session, User } from '@supabase/supabase-js';
import {
  clearPendingGoogleLink,
  clearPendingGoogleSignIn,
} from '../hooks/useOAuthReturn';
import { supabase } from '../lib/supabase';
import type { Database } from '../types/database.types';

export const PROFILE_SELECT_COLUMNS = 'id, display_name, created_at, updated_at' as const;

export type Profile = Pick<
  Database['public']['Tables']['profiles']['Row'],
  'id' | 'display_name' | 'created_at' | 'updated_at'
>;

export type ProfileStatus = 'idle' | 'loading' | 'ready' | 'missing' | 'error';

export interface AuthContextValue {
  readonly session: Session | null;
  readonly user: User | null;
  readonly profile: Profile | null;
  readonly profileStatus: ProfileStatus;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly signOut: () => Promise<void>;
  readonly refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export interface AuthProviderProps {
  readonly children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileStatus, setProfileStatus] = useState<ProfileStatus>('idle');
  const [isAuthLoading, setIsAuthLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Tracks mount status for async operations outside effects (e.g. refreshProfile)
  const isMountedRef = useRef<boolean>(true);
  // Tracks active fetch sequence to prevent stale async responses from overwriting state
  const fetchSequenceRef = useRef<number>(0);
  // Tracks active user ID to avoid duplicate profile refetches on TOKEN_REFRESHED
  const activeUserIdRef = useRef<string | null>(null);
  // Tracks auth state events to prevent initial getSession() from overwriting newer events
  const authEventSequenceRef = useRef<number>(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const fetchProfile = useCallback(async (userId: string) => {
    const sequenceId = ++fetchSequenceRef.current;

    try {
      const { data, error: fetchError } = await supabase
        .from('profiles')
        .select(PROFILE_SELECT_COLUMNS)
        .eq('id', userId)
        .maybeSingle();

      // Guard against unmount, stale fetch, or user switch while in flight
      if (
        !isMountedRef.current ||
        sequenceId !== fetchSequenceRef.current ||
        activeUserIdRef.current !== userId
      ) {
        return;
      }

      if (fetchError) {
        setProfile(null);
        setProfileStatus('error');
        setError(`Failed to fetch user profile: ${fetchError.message}`);
        return;
      }

      if (!data) {
        setProfile(null);
        setProfileStatus('missing');
        return;
      }

      setProfile(data);
      setProfileStatus('ready');
    } catch (err: unknown) {
      if (
        !isMountedRef.current ||
        sequenceId !== fetchSequenceRef.current ||
        activeUserIdRef.current !== userId
      ) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setProfile(null);
      setProfileStatus('error');
      setError(`Unexpected error loading profile: ${message}`);
    }
  }, []);

  const refreshProfile = useCallback(async () => {
    const currentUserId = activeUserIdRef.current;
    if (!currentUserId) return;
    setProfileStatus('loading');
    setError(null);
    await fetchProfile(currentUserId);
  }, [fetchProfile]);

  const handleSignOut = useCallback(async () => {
    // Invalidate any in-flight profile fetch and initial session restoration
    authEventSequenceRef.current++;
    fetchSequenceRef.current++;
    activeUserIdRef.current = null;

    clearPendingGoogleSignIn();
    clearPendingGoogleLink();

    setSession(null);
    setUser(null);
    setProfile(null);
    setProfileStatus('idle');
    setError(null);
    setIsAuthLoading(false);

    const attemptLocalSignOut = async (fallbackErr?: unknown) => {
      try {
        const { error: localSignOutError } = await supabase.auth.signOut({
          scope: 'local',
        });
        if (localSignOutError && isMountedRef.current) {
          setError(`Sign-out error: ${localSignOutError.message}`);
        }
      } catch (localErr: unknown) {
        if (isMountedRef.current) {
          const message =
            localErr instanceof Error
              ? localErr.message
              : fallbackErr instanceof Error
                ? fallbackErr.message
                : String(localErr);
          setError(`Sign-out failure: ${message}`);
        }
      }
    };

    try {
      const { error: signOutError } = await supabase.auth.signOut();
      if (signOutError) {
        await attemptLocalSignOut(signOutError);
      }
    } catch (err: unknown) {
      await attemptLocalSignOut(err);
    }
  }, []);

  // 1. Initial Session Restoration & Synchronous Auth State Listener
  useEffect(() => {
    let isEffectActive = true;
    const initialAuthSeq = authEventSequenceRef.current;

    async function restoreSession() {
      try {
        const {
          data: { session: initialSession },
          error: sessionError,
        } = await supabase.auth.getSession();

        // Discard stale result if unmounted or a newer auth event already arrived
        if (!isEffectActive || initialAuthSeq !== authEventSequenceRef.current) {
          return;
        }

        if (sessionError) {
          setError(`Session restoration error: ${sessionError.message}`);
          setIsAuthLoading(false);
          return;
        }

        setSession(initialSession);
        const initialUser = initialSession?.user ?? null;
        setUser(initialUser);

        if (initialUser) {
          activeUserIdRef.current = initialUser.id;
          setProfileStatus('loading');
        } else {
          activeUserIdRef.current = null;
          setProfile(null);
          setProfileStatus('idle');
        }
        setIsAuthLoading(false);
      } catch (err: unknown) {
        if (!isEffectActive || initialAuthSeq !== authEventSequenceRef.current) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        setError(`Session restoration failure: ${message}`);
        setIsAuthLoading(false);
      }
    }

    void restoreSession();

    // Synchronous callback: never await Supabase calls inside onAuthStateChange
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, currentSession) => {
      if (!isEffectActive) return;

      authEventSequenceRef.current++;
      setSession(currentSession);
      const currentUser = currentSession?.user ?? null;
      setUser(currentUser);
      setIsAuthLoading(false);

      if (event === 'SIGNED_OUT' || !currentUser) {
        fetchSequenceRef.current++;
        activeUserIdRef.current = null;
        setProfile(null);
        setProfileStatus('idle');
        setError(null);
        return;
      }

      // Skip profile refetch on TOKEN_REFRESHED if user is unchanged
      if (event === 'TOKEN_REFRESHED' && activeUserIdRef.current === currentUser.id) {
        return;
      }

      if (activeUserIdRef.current !== currentUser.id) {
        fetchSequenceRef.current++;
        activeUserIdRef.current = currentUser.id;
        setProfile(null);
        setProfileStatus('loading');
        setError(null);
      }
    });

    return () => {
      isEffectActive = false;
      subscription.unsubscribe();
    };
  }, []);

  // 2. Fetch profile in a dedicated effect whenever the authenticated user ID changes
  const userId = user?.id ?? null;
  useEffect(() => {
    if (!userId) {
      return;
    }
    let cancelled = false;
    async function loadUserProfile(id: string) {
      await Promise.resolve();
      if (!cancelled) {
        await fetchProfile(id);
      }
    }
    void loadUserProfile(userId);
    return () => {
      cancelled = true;
    };
  }, [userId, fetchProfile]);

  const isLoading = isAuthLoading || profileStatus === 'loading';

  const value: AuthContextValue = {
    session,
    user,
    profile,
    profileStatus,
    isLoading,
    error,
    signOut: handleSignOut,
    refreshProfile,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
