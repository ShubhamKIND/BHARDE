# BHARDE Phase C7 — True Concurrency Test Harness Guide

## Purpose
This document provides instructions for executing the true concurrency test harness (`v1_group_chat_true_concurrency.sh`) against an isolated, disposable PostgreSQL test database to verify session-level race condition protection, advisory locking, rolling rate limits, and idempotent duplicate nonce handling.

---

## Safety Guarantees
* **Strict Isolation**: Runs exclusively against disposable test user accounts and test groups created and deleted during test execution.
* **Production Protection**: Never executed against production Supabase project (`kofhqrljewzcplsmetdn`).
* **Zero Financial Impact**: Does not touch rides, settlements, refunds, ledgers, or payment RPCs.

---

## Prerequisites
1. **PostgreSQL Client**: `psql` command-line utility installed.
2. **Bash Shell**: Linux, macOS, WSL, or Git Bash.
3. **Disposable Test Database**: A fresh, empty or local Supabase PostgreSQL test instance (e.g. local Supabase or staging DB).

---

## Environment Variables
* `DATABASE_URL`: **(Required)** Connection string for the disposable PostgreSQL instance.
  * Example: `export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres"`

---

## Execution Instructions
1. Set your test connection string:
   ```bash
   export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres"
   ```
2. Run the concurrency test harness:
   ```bash
   bash supabase/tests/v1_group_chat_true_concurrency.sh
   ```

---

## What the Harness Proves
1. **Rate Limit Concurrency Race**: Seeds 19 messages, then races 2 independent simultaneous requests for message #20 and #21. Proves advisory locking serializes transactions correctly, resulting in **exactly 1 success** and **exactly 1 rate limit failure (`P0429`)**.
2. **Duplicate Nonce Idempotency Race**: Races 2 independent simultaneous requests with the exact same `client_nonce`. Proves the unique index and idempotency trigger bypass result in **exactly 1 success** and **exactly 1 unique violation (`23505`)**.
3. **Automatic Cleanup**: Deletes all temporary profiles, groups, memberships, and test messages created during the test run.
