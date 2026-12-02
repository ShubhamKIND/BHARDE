import crypto from 'node:crypto';
import { FixtureManager } from './fixtures.mjs';

export class CloudFixtureManager extends FixtureManager {
  async createBase({ name, rideDebtPaise = 10000, rideStatus = 'ACTIVE', rideDescription = null }) {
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
    const payerPhone = `+1555${ids.payerUser.replaceAll('-', '').slice(0, 10)}`;
    const recipientPhone = `+1555${ids.recipientUser.replaceAll('-', '').slice(0, 10)}`;
    const outsiderPhone = `+1555${ids.outsiderUser.replaceAll('-', '').slice(0, 10)}`;
    const effectiveRideDesc = rideDescription ?? name;

    const sql = `
      BEGIN;
      INSERT INTO auth.users(id, email) VALUES
        ('${ids.payerUser}', '${ids.payerUser}@p57.invalid'),
        ('${ids.recipientUser}', '${ids.recipientUser}@p57.invalid'),
        ('${ids.outsiderUser}', '${ids.outsiderUser}@p57.invalid')
      ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.profiles(id, display_name, phone) VALUES
        ('${ids.payerUser}', 'P57 Payer', '${payerPhone}'),
        ('${ids.recipientUser}', 'P57 Recipient', '${recipientPhone}'),
        ('${ids.outsiderUser}', 'P57 Outsider', '${outsiderPhone}')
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
        '${effectiveRideDesc.replaceAll("'", "''")}', now(), ${rideDebtPaise}, 'custom', '${rideStatus}',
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
    if (result.exitCode !== 0) {
      throw new Error(`Fixture creation failed: ${result.error ?? result.stderr}`);
    }
    return ids;
  }
}
