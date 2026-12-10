import { describe, expect, it, vi } from 'vitest';
import {
  createSingletonSupabaseClient,
  shouldAllowMockSupabaseFallback,
} from '../supabase';

describe('FIND-03 — Production Supabase Fail-Closed Guard', () => {
  it('disallows mock fallback in production builds even on web', () => {
    expect(
      shouldAllowMockSupabaseFallback({
        isNative: false,
        capacitorBuild: false,
        isProd: true,
        mode: 'production',
      }),
    ).toBe(false);
  });

  it('disallows mock fallback on native, Capacitor builds, and custom non-dev modes', () => {
    expect(
      shouldAllowMockSupabaseFallback({
        isNative: true,
        capacitorBuild: false,
        isProd: false,
        mode: 'development',
      }),
    ).toBe(false);
    expect(
      shouldAllowMockSupabaseFallback({
        isNative: false,
        capacitorBuild: true,
        isProd: false,
        mode: 'development',
      }),
    ).toBe(false);
    expect(
      shouldAllowMockSupabaseFallback({
        isNative: false,
        capacitorBuild: false,
        isProd: false,
        mode: 'staging',
      }),
    ).toBe(false);
  });

  it('fails closed when VITE_SUPABASE_URL is missing in production', () => {
    expect(() =>
      createSingletonSupabaseClient({
        url: '',
        anonKey: 'anon-key-value',
        isNative: false,
        capacitorBuild: false,
        isProd: true,
        mode: 'production',
      }),
    ).toThrowError(/Missing VITE_SUPABASE_URL/);
  });

  it('fails closed when VITE_SUPABASE_ANON_KEY is missing in production', () => {
    expect(() =>
      createSingletonSupabaseClient({
        url: 'https://example.supabase.co',
        anonKey: '',
        isNative: false,
        capacitorBuild: false,
        isProd: true,
        mode: 'production',
      }),
    ).toThrowError(/Missing VITE_SUPABASE_ANON_KEY/);
  });

  it('uses real client when production env vars are configured', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = createSingletonSupabaseClient({
      url: 'https://example.supabase.co',
      anonKey: 'public-anon-key-placeholder-123456',
      isNative: false,
      capacitorBuild: false,
      isProd: true,
      mode: 'production',
    });
    expect(client).toBeDefined();
    expect(typeof client.from).toBe('function');
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('allows mock fallback only in unconfigured local dev/test modes', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = createSingletonSupabaseClient({
      url: '',
      anonKey: '',
      isNative: false,
      capacitorBuild: false,
      isProd: false,
      mode: 'development',
    });
    expect(client).toBeDefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });
});
