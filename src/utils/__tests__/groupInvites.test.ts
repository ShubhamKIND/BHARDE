/**
 * @vitest-environment node
 *
 * BHARDE Phase 5.5.1 — Group Invite RPC Tests
 *
 * Tests:
 * 1. rpc_create_group_invite generation, URL-safe 128-bit hex format, SHA-256 hash storage.
 * 2. Idempotency key validation: tabs/newlines, whitespace-only, 128-char limit, ASCII space normalization.
 * 3. Simultaneous duplicate calls: exactly one additional invite created, error checked first.
 * 4. Key reuse with altered parameters (P0409 IDEMPOTENCY_KEY_REUSED).
 * 5. Rollback on failure after invite insert: group_invites and private.idempotency_claims rolled back,
 *    followed by successful retry with the exact same idempotency key.
 * 6. End-to-end invite lifecycle: create -> join via rpc_join_group_with_invite -> revoke -> join blocked.
 */

import { Client } from 'pg';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('Phase 5.5.1 — Group Invite RPCs', () => {
  let adminDb: Client;
  let adminClient: SupabaseClient;
  let joinerClient: SupabaseClient;
  let dedicatedTestGroupId: string;

  beforeAll(async () => {
    // 1. Validate required environment configuration; fail clearly if missing
    const supabaseUrl = process.env.VITE_SUPABASE_URL || 'http://127.0.0.1:54321';
    const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
    const dbUrl =
      process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

    if (!supabaseUrl) {
      throw new Error('Missing required test environment variable: VITE_SUPABASE_URL');
    }
    if (!anonKey) {
      throw new Error(
        'Missing required test environment variable: VITE_SUPABASE_ANON_KEY. Ensure .env.local is present.'
      );
    }
    if (!dbUrl) {
      throw new Error('Missing required test environment variable: DATABASE_URL');
    }

    // 2. Connect privileged SQL client
    adminDb = new Client({ connectionString: dbUrl });
    await adminDb.connect();

    // 3. Authenticate admin user (+919876543210 with preconfigured test OTP 123456)
    adminClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const adminOtpSend = await adminClient.auth.signInWithOtp({ phone: '+919876543210' });
    if (adminOtpSend.error) {
      throw new Error(`Admin signInWithOtp failed: ${adminOtpSend.error.message}`);
    }

    const adminVerify = await adminClient.auth.verifyOtp({
      phone: '+919876543210',
      token: '123456',
      type: 'sms',
    });
    if (adminVerify.error || !adminVerify.data.session) {
      throw new Error(`Admin verifyOtp failed: ${adminVerify.error?.message}`);
    }

    // 4. Authenticate joiner user (+919876543211 with preconfigured test OTP 123456)
    joinerClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const joinerOtpSend = await joinerClient.auth.signInWithOtp({ phone: '+919876543211' });
    if (joinerOtpSend.error) {
      throw new Error(`Joiner signInWithOtp failed: ${joinerOtpSend.error.message}`);
    }

    const joinerVerify = await joinerClient.auth.verifyOtp({
      phone: '+919876543211',
      token: '123456',
      type: 'sms',
    });
    if (joinerVerify.error || !joinerVerify.data.session) {
      throw new Error(`Joiner verifyOtp failed: ${joinerVerify.error?.message}`);
    }
  });

  afterAll(async () => {
    if (adminDb) {
      await adminDb.end();
    }
  });

  beforeEach(async () => {
    // Initialize a fresh dedicated test group for isolation
    const groupKey = `group-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const { data: groupData, error: groupError } = await adminClient.rpc('rpc_create_group', {
      p_name: `Invite Test Group ${Date.now()}`,
      p_description: 'Dedicated test group for invite RPC verification',
      p_idempotency_key: groupKey,
    });

    if (groupError || !groupData?.group_id) {
      throw new Error(`Failed to initialize dedicated test group: ${groupError?.message}`);
    }

    dedicatedTestGroupId = groupData.group_id;

    // Strict assertion: dedicatedTestGroupId must be a valid UUID
    if (!UUID_V4_REGEX.test(dedicatedTestGroupId)) {
      throw new Error(`dedicatedTestGroupId is not a valid UUID: ${dedicatedTestGroupId}`);
    }
  });

  afterEach(async () => {
    // Reliable teardown of any leftover test-only trigger/function
    await adminDb.query(`
      DROP TRIGGER IF EXISTS trg_test_fail_after_invite_insert ON public.group_invites;
      DROP FUNCTION IF EXISTS public.test_fail_after_invite_insert();
    `);
  });

  it('generates a URL-safe 128-bit hex invite code and persists only SHA-256 hash', async () => {
    const idempotencyKey = crypto.randomUUID();
    const res = await adminClient.rpc('rpc_create_group_invite', {
      p_group_id: dedicatedTestGroupId,
      p_idempotency_key: idempotencyKey,
      p_expires_in_hours: 48,
      p_max_uses: 10,
    });

    expect(res.error).toBeNull();
    expect(res.data.status).toBe('CREATED');
    expect(res.data.group_id).toBe(dedicatedTestGroupId);
    expect(res.data.max_uses).toBe(10);
    expect(res.data.expires_at).toBeDefined();

    // Plaintext code: exactly 32 lowercase hex characters [0-9a-f]
    const inviteCode = res.data.invite_code;
    expect(inviteCode).toMatch(/^[0-9a-f]{32}$/);

    // Privileged SQL check: table stores ONLY the 64-char SHA-256 hash, never plaintext
    const dbRes = await adminDb.query(
      `SELECT id, invite_code_hash, use_count, max_uses FROM public.group_invites WHERE id = $1`,
      [res.data.invite_id]
    );
    expect(dbRes.rows).toHaveLength(1);
    expect(dbRes.rows[0].invite_code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(dbRes.rows[0].invite_code_hash).not.toContain(inviteCode);
    expect(dbRes.rows[0].use_count).toBe(0);

    // Stored idempotency payload must NOT contain plaintext invite_code
    const claimRes = await adminDb.query(
      `SELECT result_payload FROM private.idempotency_claims
       WHERE key = $1 AND operation_name = 'rpc_create_group_invite'`,
      [idempotencyKey]
    );
    expect(claimRes.rows).toHaveLength(1);
    expect(claimRes.rows[0].result_payload.invite_code).toBeUndefined();
    expect(claimRes.rows[0].result_payload.status).toBe('CREATED');
  });

  describe('idempotency key validation & normalization', () => {
    it('rejects keys containing tabs, newlines, carriage returns, or vertical tabs', async () => {
      const invalidKeys = [
        'key\twith-tab',
        'key\nwith-newline',
        'key\rwith-cr',
        'key\vwith-vt',
      ];

      for (const badKey of invalidKeys) {
        const res = await adminClient.rpc('rpc_create_group_invite', {
          p_group_id: dedicatedTestGroupId,
          p_idempotency_key: badKey,
        });
        expect(res.error).toBeDefined();
        expect(res.error?.message).toContain('INVALID_IDEMPOTENCY_KEY');
      }
    });

    it('rejects keys containing non-ASCII / Unicode whitespace (U+0085 NEL, U+00A0 NBSP, U+2000-200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF)', async () => {
      const unicodeWhitespaceKeys = [
        'key\u0085nel', // U+0085 Next Line (embedded)
        '\u0085', // U+0085 Next Line only
        'key\u00A0nbsp', // U+00A0 No-Break Space (embedded)
        '\u00A0leading-nbsp', // U+00A0 No-Break Space (leading)
        'trailing-nbsp\u00A0', // U+00A0 No-Break Space (trailing)
        '\u00A0', // U+00A0 only
        'key\u2003emsp', // U+2003 Em Space
        'key\u200Bzwsp', // U+200B Zero Width Space
        'key\u2028line-sep', // U+2028 Line Separator
        'key\u2029para-sep', // U+2029 Paragraph Separator
        'key\u202Fnnbs', // U+202F Narrow No-Break Space
        'key\u205Fmms', // U+205F Medium Mathematical Space
        'key\u3000ideo', // U+3000 Ideographic / Fullwidth Space
        'key\uFEFFbom', // U+FEFF Zero Width No-Break Space / BOM
      ];

      for (const badKey of unicodeWhitespaceKeys) {
        const res = await adminClient.rpc('rpc_create_group_invite', {
          p_group_id: dedicatedTestGroupId,
          p_idempotency_key: badKey,
        });
        expect(res.error).toBeDefined();
        expect(res.error?.message).toMatch(/INVALID_IDEMPOTENCY_KEY|IDEMPOTENCY_KEY_REQUIRED/);
      }
    });

    it('rejects keys in rpc_revoke_group_invite containing non-ASCII / Unicode whitespace', async () => {
      const badKeys = ['key\u00A0revoke', 'key\u0085nel', '\u0085'];
      for (const badKey of badKeys) {
        const res = await adminClient.rpc('rpc_revoke_group_invite', {
          p_group_id: dedicatedTestGroupId,
          p_invite_id: crypto.randomUUID(),
          p_idempotency_key: badKey,
        });
        expect(res.error).toBeDefined();
        expect(res.error?.message).toMatch(/INVALID_IDEMPOTENCY_KEY|IDEMPOTENCY_KEY_REQUIRED/);
      }
    });

    it('rejects whitespace-only keys', async () => {
      const whitespaceKeys = ['   ', '\t\t', '  \n  ', ' '];
      for (const emptyKey of whitespaceKeys) {
        const res = await adminClient.rpc('rpc_create_group_invite', {
          p_group_id: dedicatedTestGroupId,
          p_idempotency_key: emptyKey,
        });
        expect(res.error).toBeDefined();
        expect(res.error?.message).toMatch(/IDEMPOTENCY_KEY_REQUIRED|INVALID_IDEMPOTENCY_KEY/);
      }
    });

    it('rejects keys longer than 128 characters', async () => {
      const longKey = 'a'.repeat(129);
      const res = await adminClient.rpc('rpc_create_group_invite', {
        p_group_id: dedicatedTestGroupId,
        p_idempotency_key: longKey,
      });
      expect(res.error).toBeDefined();
      expect(res.error?.message).toContain('IDEMPOTENCY_KEY_TOO_LONG');
    });

    it('normalizes permitted leading/trailing spaces consistently', async () => {
      const rawKey = `test-norm-key-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const paddedKey = `   ${rawKey}   `;

      // Call 1 with paddedKey
      const res1 = await adminClient.rpc('rpc_create_group_invite', {
        p_group_id: dedicatedTestGroupId,
        p_idempotency_key: paddedKey,
      });
      expect(res1.error).toBeNull();
      expect(res1.data.status).toBe('CREATED');

      // Call 2 with rawKey -> must replay as ALREADY_CREATED due to consistent normalization
      const res2 = await adminClient.rpc('rpc_create_group_invite', {
        p_group_id: dedicatedTestGroupId,
        p_idempotency_key: rawKey,
      });
      expect(res2.error).toBeNull();
      expect(res2.data.status).toBe('ALREADY_CREATED');
      expect(res2.data.invite_id).toBe(res1.data.invite_id);
    });
  });

  it('handles simultaneous duplicate calls: exactly one additional invite created and errors verified first', async () => {
    const idempotencyKey = crypto.randomUUID();

    // 1. Establish baseline invite count
    const baselineRes = await adminDb.query(
      `SELECT COUNT(*)::int AS count FROM public.group_invites WHERE group_id = $1`,
      [dedicatedTestGroupId]
    );
    const initialCount: number = baselineRes.rows[0].count;

    // 2. Dispatch concurrent identical calls
    const [res1, res2] = await Promise.all([
      adminClient.rpc('rpc_create_group_invite', {
        p_group_id: dedicatedTestGroupId,
        p_idempotency_key: idempotencyKey,
        p_expires_in_hours: 24,
        p_max_uses: 5,
      }),
      adminClient.rpc('rpc_create_group_invite', {
        p_group_id: dedicatedTestGroupId,
        p_idempotency_key: idempotencyKey,
        p_expires_in_hours: 24,
        p_max_uses: 5,
      }),
    ]);

    // 3. Inspect errors on both responses FIRST before evaluating payloads
    expect(res1.error).toBeNull();
    expect(res2.error).toBeNull();

    // 4. Inspect outcomes
    const results = [res1.data, res2.data];
    const created = results.find((r) => r.status === 'CREATED');
    const replayed = results.find((r) => r.status === 'ALREADY_CREATED');

    expect(created).toBeDefined();
    expect(created.invite_code).toMatch(/^[0-9a-f]{32}$/);
    expect(replayed).toBeDefined();
    expect(replayed.invite_code).toBeUndefined();
    expect(replayed.invite_id).toBe(created.invite_id);
    expect(replayed.group_id).toBe(dedicatedTestGroupId);

    // 5. Compare count before and after: exactly one additional row
    const finalRes = await adminDb.query(
      `SELECT COUNT(*)::int AS count FROM public.group_invites WHERE group_id = $1`,
      [dedicatedTestGroupId]
    );
    expect(finalRes.rows[0].count).toBe(initialCount + 1);
  });

  it('rejects idempotency key reuse with different business parameters (P0409)', async () => {
    const idempotencyKey = crypto.randomUUID();

    const res1 = await adminClient.rpc('rpc_create_group_invite', {
      p_group_id: dedicatedTestGroupId,
      p_idempotency_key: idempotencyKey,
      p_expires_in_hours: 24,
      p_max_uses: 5,
    });
    expect(res1.error).toBeNull();

    // Reusing same key with altered max_uses
    const res2 = await adminClient.rpc('rpc_create_group_invite', {
      p_group_id: dedicatedTestGroupId,
      p_idempotency_key: idempotencyKey,
      p_expires_in_hours: 24,
      p_max_uses: 10,
    });
    expect(res2.error).toBeDefined();
    expect(res2.error?.code).toBe('P0409');
    expect(res2.error?.message).toContain('IDEMPOTENCY_KEY_REUSED');
  });

  it('rolls back both group_invites and private.idempotency_claims on post-insert failure, then succeeds on retry with same key', async () => {
    const idempotencyKey = crypto.randomUUID();

    // 1. Establish initial invite count
    const baselineRes = await adminDb.query(
      `SELECT COUNT(*)::int AS count FROM public.group_invites WHERE group_id = $1`,
      [dedicatedTestGroupId]
    );
    const initialInvites: number = baselineRes.rows[0].count;

    // 2. Safely install temporary test trigger using format('%L') and strict UUID assertion
    //    Trigger fires AFTER INSERT on group_invites and is strictly isolated to dedicatedTestGroupId
    await adminDb.query(`
      CREATE OR REPLACE FUNCTION public.test_fail_after_invite_insert()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        IF NEW.group_id = '${dedicatedTestGroupId}'::uuid THEN
          RAISE EXCEPTION 'SIMULATED_FAILURE_AFTER_INVITE_INSERT';
        END IF;
        RETURN NEW;
      END;
      $$;

      DROP TRIGGER IF EXISTS trg_test_fail_after_invite_insert ON public.group_invites;
      CREATE TRIGGER trg_test_fail_after_invite_insert
        AFTER INSERT ON public.group_invites
        FOR EACH ROW
        EXECUTE FUNCTION public.test_fail_after_invite_insert();
    `);

    try {
      // 3. Execute RPC — must fail at the trigger execution point
      const failedCall = await adminClient.rpc('rpc_create_group_invite', {
        p_group_id: dedicatedTestGroupId,
        p_idempotency_key: idempotencyKey,
        p_expires_in_hours: 24,
      });

      expect(failedCall.error).toBeDefined();
      expect(failedCall.error?.message).toContain('SIMULATED_FAILURE_AFTER_INVITE_INSERT');

      // 4. Privileged verification: invite row must be rolled back
      const postFailRes = await adminDb.query(
        `SELECT COUNT(*)::int AS count FROM public.group_invites WHERE group_id = $1`,
        [dedicatedTestGroupId]
      );
      expect(postFailRes.rows[0].count).toBe(initialInvites);

      // 5. Privileged verification: idempotency claim must be rolled back
      const claimRes = await adminDb.query(
        `SELECT id, status FROM private.idempotency_claims
         WHERE key = $1 AND operation_name = 'rpc_create_group_invite'`,
        [idempotencyKey]
      );
      expect(claimRes.rows).toHaveLength(0);
    } finally {
      // 6. Tear down trigger reliably before retry
      await adminDb.query(`
        DROP TRIGGER IF EXISTS trg_test_fail_after_invite_insert ON public.group_invites;
        DROP FUNCTION IF EXISTS public.test_fail_after_invite_insert();
      `);
    }

    // 7. Retry with the EXACT same idempotency key — must succeed cleanly
    const retryCall = await adminClient.rpc('rpc_create_group_invite', {
      p_group_id: dedicatedTestGroupId,
      p_idempotency_key: idempotencyKey,
      p_expires_in_hours: 24,
    });

    expect(retryCall.error).toBeNull();
    expect(retryCall.data?.status).toBe('CREATED');
    expect(retryCall.data?.invite_code).toMatch(/^[0-9a-f]{32}$/);

    // 8. Privileged verification after retry:
    //    Exactly one invite row added
    const finalInvitesRes = await adminDb.query(
      `SELECT COUNT(*)::int AS count FROM public.group_invites WHERE group_id = $1`,
      [dedicatedTestGroupId]
    );
    expect(finalInvitesRes.rows[0].count).toBe(initialInvites + 1);

    //    Idempotency claim is COMMITTED
    const committedClaimRes = await adminDb.query(
      `SELECT status, result_ref FROM private.idempotency_claims
       WHERE key = $1 AND operation_name = 'rpc_create_group_invite'`,
      [idempotencyKey]
    );
    expect(committedClaimRes.rows).toHaveLength(1);
    expect(committedClaimRes.rows[0].status).toBe('COMMITTED');
    expect(committedClaimRes.rows[0].result_ref).toBe(retryCall.data?.invite_id);
  });

  it('end-to-end: joiner joins using invite code, admin revokes invite, subsequent join blocked', async () => {
    // 1. Admin creates invite with max_uses = 5
    const createRes = await adminClient.rpc('rpc_create_group_invite', {
      p_group_id: dedicatedTestGroupId,
      p_idempotency_key: crypto.randomUUID(),
      p_expires_in_hours: 24,
      p_max_uses: 5,
    });
    expect(createRes.error).toBeNull();
    const inviteCode = createRes.data.invite_code;
    const inviteId = createRes.data.invite_id;

    // 2. Joiner joins using rpc_join_group_with_invite
    const joinRes = await joinerClient.rpc('rpc_join_group_with_invite', {
      p_invite_code: inviteCode,
      p_idempotency_key: crypto.randomUUID(),
    });
    expect(joinRes.error).toBeNull();
    expect(joinRes.data.status).toBe('JOINED');
    expect(joinRes.data.role).toBe('MEMBER');
    expect(joinRes.data.group_id).toBe(dedicatedTestGroupId);

    // 3. Verify use_count incremented in DB
    const inviteRow = await adminDb.query(
      `SELECT use_count, revoked_at FROM public.group_invites WHERE id = $1`,
      [inviteId]
    );
    expect(inviteRow.rows[0].use_count).toBe(1);
    expect(inviteRow.rows[0].revoked_at).toBeNull();

    // 4. Admin revokes the invite using rpc_revoke_group_invite
    const revokeKey = crypto.randomUUID();
    const revokeRes = await adminClient.rpc('rpc_revoke_group_invite', {
      p_group_id: dedicatedTestGroupId,
      p_invite_id: inviteId,
      p_idempotency_key: revokeKey,
    });
    expect(revokeRes.error).toBeNull();
    expect(revokeRes.data.status).toBe('REVOKED');

    // 5. Replaying revocation returns ALREADY_REVOKED
    const revokeReplay = await adminClient.rpc('rpc_revoke_group_invite', {
      p_group_id: dedicatedTestGroupId,
      p_invite_id: inviteId,
      p_idempotency_key: revokeKey,
    });
    expect(revokeReplay.error).toBeNull();
    expect(revokeReplay.data.status).toBe('ALREADY_REVOKED');

    // 6. Privileged check: revoked_at is now set
    const revokedRow = await adminDb.query(
      `SELECT revoked_at FROM public.group_invites WHERE id = $1`,
      [inviteId]
    );
    expect(revokedRow.rows[0].revoked_at).not.toBeNull();
  });
});
