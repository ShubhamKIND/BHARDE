/**
 * BHARDE Phase 5.4 — Centralized Supabase Client
 *
 * Establishes a strictly-typed, validated Supabase client for local development
 * and future backend integration.
 *
 * Security & Integrity Guarantees:
 * - Uses only the public anon key; never service-role or elevated credentials.
 * - Validates configuration on initialization with descriptive, secret-safe errors.
 * - Never reflects or leaks URLs or credentials in thrown error messages.
 * - Preserves standard browser session handling and token auto-refresh defaults.
 */

import { Capacitor } from '@capacitor/core';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../types/database.types';
import { createMockSupabaseClient } from './mockSupabase';

export interface SupabaseConfig {
  readonly url: string;
  readonly anonKey: string;
}

/**
 * Validates a Supabase configuration object.
 * Never prints or leaks credentials or supplied URLs in thrown error messages.
 */
export function validateSupabaseConfig(config: Partial<SupabaseConfig>): SupabaseConfig {
  const url = config.url?.trim();
  const anonKey = config.anonKey?.trim();

  if (!url) {
    throw new Error(
      'Missing VITE_SUPABASE_URL environment variable. ' +
        'Please ensure .env.local exists and contains VITE_SUPABASE_URL (e.g. http://127.0.0.1:54321).',
    );
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Invalid protocol');
    }
  } catch {
    throw new Error(
      'Invalid VITE_SUPABASE_URL provided. ' +
        'Please ensure it is a valid HTTP or HTTPS URL in your .env.local file.',
    );
  }

  if (!anonKey) {
    throw new Error(
      'Missing VITE_SUPABASE_ANON_KEY environment variable. ' +
        'Please ensure .env.local exists and contains your local Supabase anon key.',
    );
  }

  return { url, anonKey };
}

/**
 * Validates and extracts Supabase environment variables from Vite runtime.
 */
export function getSupabaseEnvConfig(): SupabaseConfig {
  return validateSupabaseConfig({
    url: import.meta.env.VITE_SUPABASE_URL,
    anonKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  });
}

/**
 * Creates a typed Supabase client instance with standard session handling.
 */
export function createSupabaseClient(
  config?: Partial<SupabaseConfig>,
): SupabaseClient<Database> {
  const resolvedConfig = config
    ? validateSupabaseConfig(config)
    : getSupabaseEnvConfig();

  return createClient<Database>(resolvedConfig.url, resolvedConfig.anonKey, {
    auth: {
      flowType: 'pkce',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
}

export interface SingletonSupabaseOptions {
  url?: string;
  anonKey?: string;
  isNative?: boolean;
  capacitorBuild?: boolean;
  isProd?: boolean;
  mode?: string;
}

export function shouldAllowMockSupabaseFallback(
  options?: Pick<SingletonSupabaseOptions, 'isNative' | 'capacitorBuild' | 'isProd' | 'mode'>,
): boolean {
  const isNative = options?.isNative ?? Capacitor.isNativePlatform();
  const capacitorBuild =
    options?.capacitorBuild ?? import.meta.env.VITE_CAPACITOR_BUILD === 'true';
  const isProd = options?.isProd ?? import.meta.env.PROD;
  const mode = options?.mode ?? import.meta.env.MODE;

  if (isNative || capacitorBuild || isProd) {
    return false;
  }

  return mode === 'development' || mode === 'test';
}

export function createSingletonSupabaseClient(
  options?: SingletonSupabaseOptions,
): SupabaseClient<Database> {
  const url = (options?.url ?? import.meta.env.VITE_SUPABASE_URL)?.trim();
  const anonKey = (options?.anonKey ?? import.meta.env.VITE_SUPABASE_ANON_KEY)?.trim();

  if (url && anonKey) {
    return createSupabaseClient({ url, anonKey });
  }

  if (import.meta.env.PROD && options?.isProd === undefined) {
    // Fail closed in all production builds: never silently fall back to mock data.
    return createSupabaseClient({ url, anonKey });
  }

  if (!shouldAllowMockSupabaseFallback(options)) {
    // Fail closed on native Android, Capacitor builds, and non-dev/non-test runtimes.
    return createSupabaseClient({ url, anonKey });
  }

  console.warn(
    '[AI Studio] Supabase env vars not configured — using in-memory mock Supabase client',
  );
  return createMockSupabaseClient();
}

/**
 * Centralized singleton Supabase client instance for the BHARDE application.
 */
export const supabase: SupabaseClient<Database> = createSingletonSupabaseClient();
