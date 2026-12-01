# BHARDE Phase 5.7 disposable concurrency harness

This directory contains an implementation-only harness. It is not executed by the normal
application build or test scripts. The controller can create an isolated direct-PostgreSQL
container, but running it requires an explicit approved local image ID and digest.

## Safety model

- No Supabase CLI `start` or `db` command is used.
- The only database image accepted is `supabase/postgres:15.20.0.004`.
- The implementation verifies the local image ID and repository digest before resource creation.
- It never pulls, rebuilds, retags or substitutes an image.
- Resources use only:
  - container `bharde-p57-pg15-<128-bit-run-id>`
  - volume `bharde-p57-data-<128-bit-run-id>`
  - network `bharde-p57-net-<128-bit-run-id>`
- The host port is Docker-published on `127.0.0.1:0`; the actual mapping is inspected and
  accepted only after it is unambiguously loopback-only.
- The existing `supabase_db_bharde-local`, `supabase_db_bharde-local` volume and
  `supabase_network_bharde-local` network are snapshotted before creation. Their IDs,
  labels, mount identity and network attachments must remain unchanged.
- Partial startup never triggers broad cleanup. Resources remain preserved for investigation.
- Teardown is disabled unless `--approve-teardown` is supplied separately and exact container,
  volume and network IDs/names/labels/mounts/attachments match.
- Exact container/network/volume IDs are removed individually; no prune, down, label-wide
  deletion or fallback Docker cleanup is implemented.

## Required approval arguments

The approved image ID and repository digest must be obtained separately from the pre-inspected
local Docker image. They are required on the command line:

```text
npm run phase5:7 -- --approved-image-id sha256:... --approved-image-digest sha256:...
```

To allow teardown after a successful or explicit-abort lifecycle:

```text
npm run phase5:7 -- \
  --approved-image-id sha256:... \
  --approved-image-digest sha256:... \
  --approve-teardown
```

Running without `--approve-teardown` preserves the disposable container, volume and network
and writes NOT_VERIFIED teardown evidence.

## Lifecycle

1. **PREFLIGHT**: capture and validate the existing `bharde-local` baseline and verify there is
   no generated-name or run-label collision.
2. **CREATE**: create the dedicated network and volume, then start the direct image with the
   random password and loopback-only auto-assigned port.
3. **BOOTSTRAP**: let the image's complete initdb/entrypoint runner provision its built-in
   roles, auth objects, schemas and extensions. Verify required bootstrap objects.
4. **MIGRATE**: apply migrations `20261128000001` through `20261128000010` one at a time,
   each in a separate `psql -X`, with `ON_ERROR_STOP=1`. Hash and version are written to
   `phase5_7.migration_ledger` in the same migration transaction.
5. **VERIFY**: hash final RPC and helper definitions and verify ledger/truncate/notification
   protections.
6. **TEST**: create independent fixture sets and run A-G with separate `psql` processes,
   application names, exact advisory-lock observations and test-only barrier triggers.
7. **REPORT**: write machine-readable evidence to
   `artifacts/phase5_7/<run-id>/report.json`.
8. **TEARDOWN**: only with explicit approval, re-inspect exact IDs and attachments, remove
   container/network/volume individually and compare the original environment snapshot.

## Modules

- `controller.mjs`: run-ID generation, stage sequencing, overall PASS/FAIL verdict.
- `lib/docker.mjs`: image, baseline, resource, bootstrap and exact-ID teardown checks.
- `lib/psql.mjs`: `-X` migration and independent worker sessions.
- `lib/migration.mjs`: ordered migration application and source-hash ledger.
- `lib/fixtures.mjs`: independent auth/group/ride/ledger fixtures.
- `lib/barriers.mjs`: test-only settlement, claim and ledger-failure barriers.
- `lib/scenarios.mjs`: A-G fixture execution, concurrency and independent assertions.
- `lib/assertions.mjs`: strict machine assertions and ledger balance zero-sum calculation.
- `lib/evidence.mjs`: structured JSON evidence/reporting.

## Scenario coverage

- **A**: same-key report duplicate; proves the second worker blocks on W1's idempotency
  claim transaction, not merely on a generic lock.
- **B**: separate confirm-first and cancel-first fixtures; exact settlement update barrier.
- **C**: concurrent partial reports; exact group advisory lock and available-debt recheck.
- **D**: distinct-key duplicate confirmations; only one terminal success.
- **E**: separate confirmation-winner and rejection-winner fixtures.
- **F**: controlled `BEFORE INSERT ledger_entries` P7501 failure after the settlement and
  allocation updates, as an independent autocommit RPC statement.
- **G**: database-level RLS/visibility plus independent authenticated `42501` writes and
  privileged `P0001` append-only trigger probes.

## Coverage limitation

The direct image is database-level coverage only. It does not establish PostgREST routing,
real JWT signature validation, GoTrue user creation/session behavior or HTTP RPC behavior.
