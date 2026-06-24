# Build plan & checklist

PRD: see [`README.md`](./README.md) — it's the spec, we don't keep a separate PRD.

## What we're building (one line)
A TypeScript pipeline that pulls structured data out of 4 messy insurance emails via a local
extraction endpoint, programmatically corrects/flags the model's mistakes, and submits each
record reliably to a deliberately-unreliable AMS API — every record ends CONFIRMED or clearly
flagged, never silently lost.

## The agent team (see `.claude/agents/`)
| Agent | Role |
|---|---|
| orchestrator | Holds the spec + decisions, hands off, integrates. Doesn't write feature code. |
| builder | Implements the pipeline to spec; self-verifies against the live stub. |
| unit-tester | Independently tests pure logic + end-to-end outcome (3 confirmed, 1 review, no dupes). |
| code-reviewer | Independent read of reliability + grounding logic; high-signal findings only. |

Why a team: a single agent that builds and checks its own work shares its own blind spots.
Independent test + review means a mistake must survive agents that didn't share the first one's
assumptions. That's the error reduction.

## Locked decisions
- **Judgment policy:** value the email doesn't support → `null` where the schema allows it
  (e.g. `annualRevenue`); **HOLD + flag `NEEDS_REVIEW`** where the field is required with no null
  (e.g. `effectiveDate`).
- **Reliability bar:** a record is CONFIRMED only after read-back via `GET /api/v1/records/:id`.
  Stable `Idempotency-Key` per record; request body byte-identical across retries; never drop a record.

## Checklist
- [x] **#1 Setup** — minimal TS project, `npx tsx pipeline.ts` runs.
- [x] **#2 Happy path** — read → extract → parse → submit → read-back, all 4 emails.
- [x] **#3 Reliability** — retries (429+Retry-After / timeout / 503), idempotency key, confirm-by-read, no dupes, no silent loss.
- [x] **#4 Judgment layer** — general format correction + grounding check; null-or-hold per policy.
- [x] **#5 Report** — per-email CONFIRMED / NEEDS_REVIEW / FAILED + duplicate check.
- [~] **#6 Deliverables** — `NOTES.md` ✓; `pipeline.test.ts` ✓; Loom talking points ready (human records it).
- [x] **Verify** — Reviewer (#8): no high-sev bugs. Tester (#7): 12/12 pass. Findings integrated below.

## Review/test findings → resolution
- MED-1 (summary could read "all done" while a record was held) → **fixed**: report now says "N NOT in AMS, need attention".
- MED-3 (tz bug in "first of next month") → **fixed**: parse civil date from the Date header, no UTC bounce.
- LOW-1 (`readBack` loose `as any`) → **fixed**: typed return.
- Testability (no exports) → **fixed**: run-guard + exports, added `pipeline.test.ts` (11 tests).
- MED-2 (revenue = first $-figure; right on email_1 by quote ordering) → **kept, disclosed in NOTES** (Loom material).

## Expected end state (self-check, not hardcoded)
- Blue Oak → CONFIRMED (Tex.→TX, general liability→general_liability, 07/01/2026→2026-07-01, $4.2M→4200000)
- Pelican Point → CONFIRMED (revenue unsupported → `null`)
- Sundance → CONFIRMED (mailing = PO Box 1142 Bend OR 97709; 8/15/26→2026-08-15)
- Tula Bakery → NEEDS_REVIEW (effectiveDate not supported by email, and required → held)
- `GET /api/v1/records` → no duplicates

## How it works (flow)
```
inbox/email_N.txt
   → POST /api/v1/extract        (reliable; returns RAW model text)
   → parse JSON out of raw text  (strip prose/markdown fences)
   → correct formats + GROUND-CHECK against the email
        ├─ submittable → POST /api/v1/records (Idempotency-Key, retries, byte-identical body)
        │                 → GET /api/v1/records/:id  → CONFIRMED
        └─ unsupported required field → HOLD → NEEDS_REVIEW
   → end-of-run report + duplicate check
```
