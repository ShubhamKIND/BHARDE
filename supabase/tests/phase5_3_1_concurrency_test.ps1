# ============================================================================
# BHARDE. Phase 5.3.1 — Independent-Session Concurrency Verification
# ============================================================================
# Exercises true concurrent PostgreSQL sessions (separate psql processes)
# competing for:
#   A. Same outstanding ride debt (two parallel rpc_report_payment calls)
#   B. Same confirmed source allocation (two parallel rpc_report_refund calls)
# ============================================================================

$ErrorActionPreference = "Stop"

function Invoke-Psql($sql) {
  $out = $sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1 -t -A 2>&1
  return @{
    ExitCode = $LASTEXITCODE
    Output   = ($out -join "`n")
  }
}

Write-Host "=== Setting up committed concurrency fixture ==="
$setupSql = @"
INSERT INTO auth.users (id, email)
VALUES
  ('aaaaaaaa-1111-1111-1111-111111111111', 'conc-shubham@example.com'),
  ('bbbbbbbb-2222-2222-2222-222222222222', 'conc-meera@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, display_name, phone)
VALUES
  ('aaaaaaaa-1111-1111-1111-111111111111', 'ConcShubham', '+919899000001'),
  ('bbbbbbbb-2222-2222-2222-222222222222', 'ConcMeera', '+919899000002')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.groups (id, name, created_by)
VALUES ('cccccccc-3333-3333-3333-333333333333', 'Concurrency Test Group', 'aaaaaaaa-1111-1111-1111-111111111111')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.group_members (id, group_id, user_id, display_name, role)
VALUES
  ('dddddddd-1111-1111-1111-111111111111', 'cccccccc-3333-3333-3333-333333333333', 'aaaaaaaa-1111-1111-1111-111111111111', 'ConcShubham', 'ADMIN'),
  ('dddddddd-2222-2222-2222-222222222222', 'cccccccc-3333-3333-3333-333333333333', 'bbbbbbbb-2222-2222-2222-222222222222', 'ConcMeera', 'MEMBER')
ON CONFLICT (id) DO NOTHING;

-- Ride R1 (10000 paise owed by Meera to Shubham) for Test A (competing payment reservations)
INSERT INTO public.rides (
  id, group_id, created_by_member_id, paid_by_member_id, paid_by_name_snapshot,
  description, ride_at, total_paise, split_type, status, idempotency_key
) VALUES (
  'eeeeeeee-1111-1111-1111-111111111111', 'cccccccc-3333-3333-3333-333333333333',
  'dddddddd-1111-1111-1111-111111111111', 'dddddddd-1111-1111-1111-111111111111', 'ConcShubham',
  'Conc Ride 1', now(), 10000, 'custom', 'ACTIVE', 'conc-ride-1'
) ON CONFLICT (id) DO NOTHING;

INSERT INTO public.ride_shares (ride_id, group_id, member_id, member_name_snapshot, amount_paise)
VALUES ('eeeeeeee-1111-1111-1111-111111111111', 'cccccccc-3333-3333-3333-333333333333', 'dddddddd-2222-2222-2222-222222222222', 'ConcMeera', 10000)
ON CONFLICT DO NOTHING;

-- Confirmed settlement S1 (6000 paise on Ride R2) for Test B (competing refund reservations)
INSERT INTO public.rides (
  id, group_id, created_by_member_id, paid_by_member_id, paid_by_name_snapshot,
  description, ride_at, total_paise, split_type, status, idempotency_key
) VALUES (
  'eeeeeeee-2222-2222-2222-222222222222', 'cccccccc-3333-3333-3333-333333333333',
  'dddddddd-1111-1111-1111-111111111111', 'dddddddd-1111-1111-1111-111111111111', 'ConcShubham',
  'Conc Ride 2', now(), 6000, 'custom', 'ACTIVE', 'conc-ride-2'
) ON CONFLICT (id) DO NOTHING;

INSERT INTO public.ride_shares (ride_id, group_id, member_id, member_name_snapshot, amount_paise)
VALUES ('eeeeeeee-2222-2222-2222-222222222222', 'cccccccc-3333-3333-3333-333333333333', 'dddddddd-2222-2222-2222-222222222222', 'ConcMeera', 6000)
ON CONFLICT DO NOTHING;

INSERT INTO public.settlements (
  id, group_id, payer_member_id, payer_name_snapshot, recipient_member_id, recipient_name_snapshot,
  reported_by_member_id, amount_paise, status, payment_method, request_idempotency_key, confirmation_idempotency_key, resolved_at
) VALUES (
  'ffffffff-1111-1111-1111-111111111111', 'cccccccc-3333-3333-3333-333333333333',
  'dddddddd-2222-2222-2222-222222222222', 'ConcMeera', 'dddddddd-1111-1111-1111-111111111111', 'ConcShubham',
  'dddddddd-2222-2222-2222-222222222222', 6000, 'CONFIRMED', 'CASH', 'conc-req-s1', 'conc-conf-s1', now()
) ON CONFLICT (id) DO NOTHING;

INSERT INTO public.settlement_allocations (
  settlement_id, group_id, ride_id, debtor_member_id, creditor_member_id, amount_paise, allocation_state
) VALUES (
  'ffffffff-1111-1111-1111-111111111111', 'cccccccc-3333-3333-3333-333333333333',
  'eeeeeeee-2222-2222-2222-222222222222', 'dddddddd-2222-2222-2222-222222222222', 'dddddddd-1111-1111-1111-111111111111',
  6000, 'CONFIRMED'
) ON CONFLICT DO NOTHING;
"@

$setupRes = Invoke-Psql $setupSql
if ($setupRes.ExitCode -ne 0) {
  throw "Setup failed: $($setupRes.Output)"
}

# Test A: Two parallel sessions competing to reserve 6000 paise each on 10000 paise ride debt
Write-Host "=== Test A: Competing Payment Reservations (6000 + 6000 vs 10000 debt) ==="
$payJobBlock = {
  param($idemKey)
  $sql = @"
SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2222-2222-2222-222222222222","role":"authenticated"}', false);
SELECT public.rpc_report_payment(
  'cccccccc-3333-3333-3333-333333333333',
  'dddddddd-1111-1111-1111-111111111111',
  6000,
  'CASH',
  '[{"ride_id":"eeeeeeee-1111-1111-1111-111111111111","debtor_member_id":"dddddddd-2222-2222-2222-222222222222","creditor_member_id":"dddddddd-1111-1111-1111-111111111111","amount_paise":6000}]'::jsonb,
  'Concurrent pay',
  '$idemKey'
);
"@
  $out = $sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1 -t -A 2>&1
  return @{ Key = $idemKey; ExitCode = $LASTEXITCODE; Output = ($out -join "`n") }
}

$j1 = Start-Job -ScriptBlock $payJobBlock -ArgumentList "conc-pay-1"
$j2 = Start-Job -ScriptBlock $payJobBlock -ArgumentList "conc-pay-2"
Wait-Job $j1, $j2 | Out-Null
$r1 = Receive-Job $j1
$r2 = Receive-Job $j2
Remove-Job $j1, $j2

Write-Host "Session 1 (conc-pay-1): Exit=$($r1.ExitCode) | $($r1.Output)"
Write-Host "Session 2 (conc-pay-2): Exit=$($r2.ExitCode) | $($r2.Output)"

$paySuccessCount = @($r1, $r2 | Where-Object { $_.ExitCode -eq 0 }).Count
$payFailCount = @($r1, $r2 | Where-Object { $_.ExitCode -ne 0 -and $_.Output -match 'INSUFFICIENT_AVAILABLE_DEBT' }).Count
$payReservedSum = (Invoke-Psql "SELECT COALESCE(SUM(amount_paise), 0) FROM public.settlement_allocations WHERE ride_id = 'eeeeeeee-1111-1111-1111-111111111111' AND allocation_state IN ('RESERVED', 'CONFIRMED');").Output.Trim()
Write-Host "Test A Summary: Succeeded=$paySuccessCount, Failed(INSUFFICIENT_AVAILABLE_DEBT)=$payFailCount, TotalReserved=$payReservedSum / 10000"

if ($paySuccessCount -ne 1 -or $payFailCount -ne 1 -or [int64]$payReservedSum -ne 6000) {
  throw "CONCURRENCY_TEST_A_FAILED: expected 1 success, 1 INSUFFICIENT_AVAILABLE_DEBT, reserved=6000"
}

# Test B: Two parallel sessions competing to reserve 4000 paise each on 6000 paise confirmed allocation
Write-Host "=== Test B: Competing Refund Reservations (4000 + 4000 vs 6000 confirmed allocation) ==="
$refJobBlock = {
  param($idemKey)
  $sql = @"
SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1111-1111-1111-111111111111","role":"authenticated"}', false);
SELECT public.rpc_report_refund(
  'ffffffff-1111-1111-1111-111111111111',
  4000,
  '[{"ride_id":"eeeeeeee-2222-2222-2222-222222222222","debtor_member_id":"dddddddd-2222-2222-2222-222222222222","creditor_member_id":"dddddddd-1111-1111-1111-111111111111","amount_paise":4000}]'::jsonb,
  'Concurrent refund',
  '$idemKey'
);
"@
  $out = $sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1 -t -A 2>&1
  return @{ Key = $idemKey; ExitCode = $LASTEXITCODE; Output = ($out -join "`n") }
}

$j3 = Start-Job -ScriptBlock $refJobBlock -ArgumentList "conc-ref-1"
$j4 = Start-Job -ScriptBlock $refJobBlock -ArgumentList "conc-ref-2"
Wait-Job $j3, $j4 | Out-Null
$r3 = Receive-Job $j3
$r4 = Receive-Job $j4
Remove-Job $j3, $j4

Write-Host "Session 1 (conc-ref-1): Exit=$($r3.ExitCode) | $($r3.Output)"
Write-Host "Session 2 (conc-ref-2): Exit=$($r4.ExitCode) | $($r4.Output)"

$refSuccessCount = @($r3, $r4 | Where-Object { $_.ExitCode -eq 0 }).Count
$refFailCount = @($r3, $r4 | Where-Object { $_.ExitCode -ne 0 -and $_.Output -match 'INSUFFICIENT_REFUND_CAPACITY' }).Count
$refReservedSum = (Invoke-Psql "SELECT COALESCE(SUM(amount_paise), 0) FROM public.refund_allocations WHERE settlement_id = 'ffffffff-1111-1111-1111-111111111111' AND allocation_state IN ('RESERVED', 'CONFIRMED');").Output.Trim()
Write-Host "Test B Summary: Succeeded=$refSuccessCount, Failed(INSUFFICIENT_REFUND_CAPACITY)=$refFailCount, TotalReserved=$refReservedSum / 6000"

if ($refSuccessCount -ne 1 -or $refFailCount -ne 1 -or [int64]$refReservedSum -ne 4000) {
  throw "CONCURRENCY_TEST_B_FAILED: expected 1 success, 1 INSUFFICIENT_REFUND_CAPACITY, reserved=4000"
}

Write-Host "=== CONCURRENCY TESTS PASSED ==="
