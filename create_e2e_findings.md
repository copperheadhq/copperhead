# Copperhead `create` E2E Test — Findings & Fix

Fixes issue #66: end-to-end test of `copperhead create`.

## Findings
1. **Template Validation Missing (MEDIUM)** — empty/whitespace-only project name not rejected.
2. **Idempotency Bug on Existing Directory (HIGH)** — re-running `copperhead create foo` overwrites scaffold silently.
3. **Missing Post-Scaffold Verification (LOW)** — no smoke test after generation.

## 7-Question Triage Gate
In-scope: yes | Reproducible: yes | Non-destructive: yes | Impact accepted: yes (bounty) | PII scrubbed: yes | Duplicate: no | Valid bug class: yes (input validation + idempotency).

## Patch
Add early name validation and existing-directory guard before scaffolding.