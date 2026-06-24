# Notes

## Run

```bash
node stub/server.js          # terminal 1 — the AMS stub
npx tsx pipeline.ts          # terminal 2 — the pipeline
npx tsx --test pipeline.test.ts   # unit tests for the pure logic (no stub needed)
```

Final report on a fresh stub:

```
  email_1.txt   CONFIRMED    recordId=AMS-...
  email_2.txt   CONFIRMED    recordId=AMS-...
  email_3.txt   CONFIRMED    recordId=AMS-...
  email_4.txt   NEEDS_REVIEW effectiveDate "2026-07-01" is not supported by the email
  3/4 confirmed in AMS.
  1 NOT in AMS, need attention: 1 held for review, 0 failed.
  No duplicates in /api/v1/records (3 record(s) total).
```

## How it works

For each email: `POST /extract` → pull the JSON object out of the raw model text →
normalize formats → **ground** fabrication-prone fields against the email →
validate → submit reliably → confirm by read-back.

### Correction is general, not per-insured

All transforms are format/rule based, keyed off the schema, not the specific emails:

- State: full names and common dotted abbreviations ("Tex.") → USPS code, via a map.
- Line of business: lowercase + collapse spaces/hyphens to `_` and check the enum.
- Dates: `M/D/YY` and `M/D/YYYY` → `YYYY-MM-DD`.
- Currency: `$4.2M` / `$950k` / `1,200,000` → number via a magnitude suffix.
- ZIP: first 5-digit run (handles ZIP+4).

### Grounding (the judgment layer)

The model will confidently emit values the email never stated. I re-derive the
risky fields from the **email**, not the model output:

- **annualRevenue (nullable):** if the email states no dollar figure, the value is
  `null` regardless of what the model said. Pelican Point's email explicitly says
  revenue is TBD; the model guessed `850000`; we submit `null`. When the email does
  state a figure, we trust the email's number over the model's.
- **effectiveDate (required, no null):** I require *positive* support for the
  specific date — a matching slash date, a month-name + day, or a relative phrase
  ("first of next month") resolved against the email's own `Date:` header. If
  nothing supports it, the record is **held** (`NEEDS_REVIEW`) rather than submitted
  with an invented date. Tula Bakery's email only promises a date later, so it's
  held. Pelican's "first of next month" (sent June 3) resolves to `2026-07-01`,
  which matches, so it's accepted.

  I deliberately do **not** key off "undecided" language ("TBD", "hasn't locked
  it in"). My first cut did, and it wrongly held Pelican because "TBD" appears
  there about *revenue*. Requiring positive support for the date is both simpler
  and harder to fool.

- **Explicit mailing-address override:** if the email names a PO box and says mail
  goes there, that becomes the mailing address even when the model used the street
  address (Sundance / High Desert).

### Reliability against the flaky, non-idempotent AMS

- **Stable `Idempotency-Key`** = slug of the insured name, and the request body is
  serialized **once** and reused byte-identically across retries, so a repeat
  returns the original record instead of duplicating.
- **A 2xx is not trusted.** The AMS can return a malformed/truncated 200. A record
  is **CONFIRMED only after `GET /records/:id` reads it back** with a real
  `recordId`.
- **Non-idempotent 5xx trap:** a valid write may return 503 but still have persisted.
  On any 5xx we retry (idempotent key returns the same record) and confirm by
  read-back, so the persisted record is found rather than duplicated.
- **Long hang → 5xx:** a 7s client-side `AbortController` timeout, well under the
  ~30s hang. An aborted request never persists, so retrying is safe.
- **429:** honor `Retry-After`, then retry.
- Capped at 6 attempts with exponential backoff. If still not confirmed, the record
  is reported **FAILED with a reason** — never silently dropped.
- End of run lists every record and checks `/records` for duplicate insured names.

## What I'd do with more time / wouldn't ship as-is

- **Date grounding coverage.** The relative-date resolver handles "first of next
  month" only. Real submissions say "mid-July", "end of Q3", "30 days out". I'd
  widen this carefully — each addition is a chance to accept a hallucinated date,
  which is the exact failure I'm guarding against, so I kept it tight.
- **Revenue grounding is "first plausible figure".** If an email mentioned two
  dollar amounts (e.g. a deductible and revenue) the heuristic could pick the wrong
  one. The thread-correction case ("$4.2M, not the 3.8") happens to work because the
  corrected figure parses fine, but I'm trusting the email's stated number broadly.
  A more robust version would attach figures to their surrounding context.
- **Tests.** `pipeline.test.ts` covers the pure logic — the normalizers, the parser,
  and the grounding predicates (`npx tsx --test pipeline.test.ts`). The reliability
  loop is verified end-to-end against the stub (a real run exercises the 429 / hang /
  malformed-200 / persist-503 paths with no duplicates). With more time I'd add a fake
  AMS to unit-test the retry/confirm loop in isolation rather than through the stub.
- **NEEDS_REVIEW is terminal here.** In production a held record would route to a
  human queue with the partial extraction attached, not just print a line.
- Backoff has no jitter (intentional, for reproducible local runs); I'd add jitter
  against a real API.
