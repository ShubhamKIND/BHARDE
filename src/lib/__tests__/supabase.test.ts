import { describe, expect, it } from 'vitest';
import {
  createSupabaseClient,
  getSupabaseEnvConfig,
  supabase,
} from '../supabase';

describe('Supabase Client Configuration', () => {
  it('successfully loads environment configuration with valid URL and key', () => {
    const config = getSupabaseEnvConfig();
    expect(config.url).toBeDefined();
    expect(config.url).toMatch(/^https?:\/\//);
    expect(config.anonKey).toBeDefined();
    expect(config.anonKey.length).toBeGreaterThan(10);
  });

  it('fails with a clear error message when URL is missing', () => {
    expect(() =>
      createSupabaseClient({ url: '', anonKey: 'test-key' }),
    ).toThrowError(/Missing VITE_SUPABASE_URL/);
  });

  it('fails with a clear error message when URL format is invalid without leaking the URL', () => {
    const invalidUrl = 'http://not-a-valid-domain-format:::';
    try {
      createSupabaseClient({ url: invalidUrl, anonKey: 'test-key' });
      expect.fail('Expected createSupabaseClient to throw on invalid URL');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toMatch(/Invalid VITE_SUPABASE_URL provided/);
      expect(message).not.toContain(invalidUrl);
    }
  });

  it('fails with a clear error message when anon key is missing', () => {
    expect(() =>
      createSupabaseClient({ url: 'http://127.0.0.1:54321', anonKey: '' }),
    ).toThrowError(/Missing VITE_SUPABASE_ANON_KEY/);
  });

  it('does not leak anon key in error messages', () => {
    const sensitiveKey = 'super-secret-token-value-12345';
    try {
      createSupabaseClient({ url: 'invalid-url', anonKey: sensitiveKey });
      expect.fail('Expected createSupabaseClient to throw');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(sensitiveKey);
    }
  });

  it('creates a client instance with standard methods and properties', () => {
    expect(supabase).toBeDefined();
    expect(supabase.auth).toBeDefined();
    expect(typeof supabase.auth.getSession).toBe('function');
    expect(typeof supabase.from).toBe('function');
    expect(typeof supabase.rpc).toBe('function');
  });

  it('probes network-backed Auth health endpoint on local Supabase', async () => {
    const config = getSupabaseEnvConfig();
    const healthUrl = `${config.url}/auth/v1/health`;

    // Perform genuinely network-backed HTTP GET to GoTrue health endpoint
    const response = await fetch(healthUrl);
    expect(response.status).toBe(200);

    const data = (await response.json()) as { name?: string; version?: string };
    expect(data.name).toBe('GoTrue');
    expect(typeof data.version).toBe('string');
    expect(data.version?.trim().length).toBeGreaterThan(0);

    // Verify client auth service method operates without error
    const { data: sessionData, error: sessionError } =
      await supabase.auth.getSession();
    expect(sessionError).toBeNull();
    expect(sessionData).toBeDefined();
    expect(sessionData.session).toBeNull();
  });

  it('probes local PostgREST gateway and verifies schema-level authorization', async () => {
    // Read-only query: attempt to read from public.profiles under anon role
    const { status, error } = await supabase
      .from('profiles')
      .select('id')
      .limit(1);

    // In BHARDE's hardened schema (Migration 002), all privileges on public.profiles
    // were explicitly REVOKED from the anon role.
    // PostgREST must enforce this policy and return HTTP 401 Unauthorized with code 42501.
    expect(status).toBe(401);
    expect(error).toBeDefined();
    expect(error?.code).toBe('42501');
    expect(error?.message).toMatch(/permission denied for table profiles/i);
  });
});
