import crypto from 'node:crypto';

export class FixtureManager {
  constructor(psql) {
    this.psql = psql;
  }

  async createBase({ name, rideDebtPaise = 10000, rideStatus = 'ACTIVE' }) {
    const ids = {
      payerUser: crypto.randomUUID(),
      recipientUser: crypto.randomUUID(),
      outsiderUser: crypto.randomUUID(),
      group: crypto.randomUUID(),
      payerMember: crypto.randomUUID(),
      recipientMember: crypto.randomUUID(),
      outsiderMember: crypto.randomUUID(),
      ride: crypto.randomUUID(),
    };
    const sql = `
      BEGIN;
      INSERT INTO auth.users(id, email) VALUES
        ('${ids.payerUser}', '${ids.payerUser}@p57.invalid'),
        ('${ids.recipientUser}', '${ids.recipientUser}@p57.invalid'),
        ('${ids.outsiderUser}', '${ids.outsiderUser}@p57.invalid')
      ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.profiles(id, display_name, phone) VALUES
        ('${ids.payerUser}', 'P57 Payer', '+15550000001'),
        ('${ids.recipientUser}', 'P57 Recipient', '+15550000002'),
        ('${ids.outsiderUser}', 'P57 Outsider', '+15550000003')
      ON CONFLICT (id) DO UPDATE SET display_name=EXCLUDED.display_name;
      INSERT INTO public.groups(id, name, created_by)
      VALUES ('${ids.group}', '${name.replaceAll("'", "''")}', '${ids.payerUser}');
      INSERT INTO public.group_members(id, group_id, user_id, display_name, role) VALUES
        ('${ids.payerMember}', '${ids.group}', '${ids.payerUser}', 'P57 Payer', 'MEMBER'),
        ('${ids.recipientMember}', '${ids.group}', '${ids.recipientUser}', 'P57 Recipient', 'ADMIN'),
        ('${ids.outsiderMember}', '${ids.group}', '${ids.outsiderUser}', 'P57 Outsider', 'MEMBER');
      INSERT INTO public.rides(
        id, group_id, created_by_member_id, paid_by_member_id, paid_by_name_snapshot,
        description, ride_at, total_paise, split_type, status, idempotency_key
      ) VALUES (
        '${ids.ride}', '${ids.group}', '${ids.recipientMember}', '${ids.recipientMember}', 'P57 Recipient',
        '${name.replaceAll("'", "''")}', now(), ${rideDebtPaise}, 'custom', '${rideStatus}',
        'ride:${ids.ride}'
      );
      INSERT INTO public.ride_shares(
        ride_id, group_id, member_id, member_name_snapshot, amount_paise
      ) VALUES (
        '${ids.ride}', '${ids.group}', '${ids.payerMember}', 'P57 Payer', ${rideDebtPaise}
      );
      INSERT INTO public.ledger_entries(
        event_id, group_id, type, from_member_id, from_member_name_snapshot,
        to_member_id, to_member_name_snapshot, amount_paise, ride_id, idempotency_key
      ) VALUES (
        'ride_charge:${ids.ride}', '${ids.group}', 'RIDE_CHARGE',
        '${ids.payerMember}', 'P57 Payer',
        '${ids.recipientMember}', 'P57 Recipient',
        ${rideDebtPaise}, '${ids.ride}', 'ride_charge:${ids.ride}:${ids.payerMember}'
      );
      COMMIT;
    `;
    const result = await this.psql.query(sql);
    if (result.exitCode !== 0) throw new Error(`Fixture creation failed: ${result.error ?? result.stderr}`);
    return ids;
  }

  async reportPayment({ ids, amountPaise, key, applicationName = 'fixture-report' }) {
    const allocations = JSON.stringify([{
      ride_id: ids.ride,
      debtor_member_id: ids.payerMember,
      creditor_member_id: ids.recipientMember,
      amount_paise: amountPaise,
    }]);
    return this.psql.worker({
      applicationName,
      role: 'authenticated',
      userId: ids.payerUser,
      sql: `SELECT public.rpc_report_payment(
        '${ids.group}'::uuid,
        '${ids.recipientMember}'::uuid,
        ${amountPaise},
        'CASH',
        '${allocations.replaceAll("'", "''")}'::jsonb,
        'P57 report',
        '${String(key).replaceAll("'", "''")}'
      );`,
    });
  }

  async confirmPayment({ ids, settlementId, key, applicationName = 'fixture-confirm', userId = null }) {
    return this.psql.worker({
      applicationName,
      role: 'authenticated',
      userId: userId ?? ids.recipientUser,
      sql: `SELECT public.rpc_confirm_payment('${settlementId}'::uuid, '${String(key).replaceAll("'", "''")}');`,
    });
  }

  async rejectPayment({ ids, settlementId, key, applicationName = 'fixture-reject', note = 'P57 reject', userId = null }) {
    return this.psql.worker({
      applicationName,
      role: 'authenticated',
      userId: userId ?? ids.recipientUser,
      sql: `SELECT public.rpc_reject_payment('${settlementId}'::uuid, '${String(note).replaceAll("'", "''")}', '${String(key).replaceAll("'", "''")}');`,
    });
  }

  async reportRefund({ ids, settlementId, amountPaise, key, applicationName = 'fixture-refund' }) {
    const allocations = JSON.stringify([{
      ride_id: ids.ride,
      debtor_member_id: ids.payerMember,
      creditor_member_id: ids.recipientMember,
      amount_paise: amountPaise,
    }]);
    return this.psql.worker({
      applicationName,
      role: 'authenticated',
      userId: ids.recipientUser,
      sql: `SELECT public.rpc_report_refund(
        '${settlementId}'::uuid,
        ${amountPaise},
        '${allocations.replaceAll("'", "''")}'::jsonb,
        'P57 refund',
        '${String(key).replaceAll("'", "''")}'
      );`,
    });
  }

  async cancelRide({ ids, key, applicationName = 'fixture-cancel', userId = null }) {
    return this.psql.worker({
      applicationName,
      role: 'authenticated',
      userId: userId ?? ids.recipientUser,
      sql: `SELECT public.rpc_cancel_ride('${ids.ride}'::uuid, '${String(key).replaceAll("'", "''")}');`,
    });
  }

  async getSettlementId(ids) {
    const result = await this.psql.query(
      `SELECT id::text FROM public.settlements WHERE group_id='${ids.group}' ORDER BY created_at DESC LIMIT 1`,
    );
    if (result.exitCode !== 0) throw new Error(`Could not read settlement: ${result.error ?? result.stderr}`);
    return result.stdout.trim();
  }
}
