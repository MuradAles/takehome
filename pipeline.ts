/**
 * Email -> AMS submission pipeline.
 *
 * For each email in inbox/:
 *   1. POST the raw text to the extraction service and take the model's RAW text output.
 *   2. Parse a record out of that text, normalize formats, and ground every
 *      fabrication-prone field against the source email. Hold the record back if
 *      it can't be made valid without guessing.
 *   3. Submit reliably to the flaky, non-idempotent AMS and confirm by reading it back.
 *   4. Print a per-email report and a duplicate check.
 *
 * Example: the Pelican email says revenue is "TBD", but the model invents 850000.
 *   in  -> the email text
 *   out -> a saved record with annualRevenue = null
 *
 * Run:  npx tsx pipeline.ts
 */

import { readFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BASE_URL = "http://localhost:8472";
const INBOX_DIR = join(dirname(fileURLToPath(import.meta.url)), "inbox");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const LINES_OF_BUSINESS = [
  "general_liability",
  "commercial_property",
  "workers_compensation",
  "commercial_auto",
  "bop",
] as const;
type LineOfBusiness = (typeof LINES_OF_BUSINESS)[number];

interface Record {
  insuredName: string;
  dba: string | null;
  mailingAddress: { street: string; city: string; state: string; zip: string };
  lineOfBusiness: LineOfBusiness;
  effectiveDate: string; // YYYY-MM-DD
  annualRevenue: number | null;
  contactEmail: string;
}

type Outcome =
  | { kind: "CONFIRMED"; recordId: string }
  | { kind: "NEEDS_REVIEW"; reason: string }
  | { kind: "FAILED"; reason: string };

// ---------------------------------------------------------------------------
// Extraction service
// ---------------------------------------------------------------------------

async function extract(emailText: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/v1/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: emailText }),
  });
  if (!res.ok) throw new Error(`extract failed: HTTP ${res.status}`);
  const body = (await res.json()) as { model: string; output: string };
  return body.output;
}

// ---------------------------------------------------------------------------
// Parsing: pull a JSON object out of raw model text
// ---------------------------------------------------------------------------

// Pull the JSON object out of the model's text (it may be fenced or wrapped in prose).
//   in:  'Here you go: {"insuredName":"X"}'
//   out: { insuredName: "X" }
function parseJsonObject(raw: string): Record {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : raw;

  const start = candidate.indexOf("{");
  if (start === -1) throw new Error("no JSON object found in model output");

  // Walk the string tracking brace depth (ignoring braces inside strings) to
  // find the matching close brace for the first object.
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  if (end === -1) throw new Error("unbalanced JSON object in model output");
  return JSON.parse(candidate.slice(start, end)) as Record;
}

// ---------------------------------------------------------------------------
// Normalization helpers (general, format-only transforms)
// ---------------------------------------------------------------------------

const STATE_TO_USPS: { [state: string]: string } = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS",
  missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK",
  oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC",
  "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
  virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI",
  wyoming: "WY", "district of columbia": "DC",
  // Common abbreviated/dotted spellings seen in correspondence.
  tex: "TX", calif: "CA", cal: "CA", fla: "FL", mass: "MA", penn: "PA",
  conn: "CT", ariz: "AZ", colo: "CO", ore: "OR", oreg: "OR", wash: "WA",
  wis: "WI", wisc: "WI", mich: "MI", minn: "MN", tenn: "TN",
};
const USPS_CODES = new Set(Object.values(STATE_TO_USPS).concat("DC"));

// "Tex." -> "TX",  "California" -> "CA",  unknown -> null
function normalizeState(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/\./g, ""); // strip dots: "Tex." -> "Tex"
  if (cleaned.length === 2 && USPS_CODES.has(cleaned.toUpperCase())) {
    return cleaned.toUpperCase();
  }
  return STATE_TO_USPS[cleaned.toLowerCase()] ?? null;
}

// "general liability" -> "general_liability",  "BOP" -> "bop",  unknown -> null
function normalizeLineOfBusiness(value: unknown): LineOfBusiness | null {
  if (typeof value !== "string") return null;
  const slug = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (LINES_OF_BUSINESS as readonly string[]).includes(slug)
    ? (slug as LineOfBusiness)
    : null;
}

// "97701" -> "97701",  "94109-1234" -> "94109",  bad -> null
function normalizeZip(value: unknown): string | null {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return null;
  const digits = value.match(/\d{5}/); // first 5-digit run (handles ZIP+4)
  return digits ? digits[0] : null;
}

// "07/01/2026" -> "2026-07-01",  "8/15/26" -> "2026-08-15",  bad -> null
function normalizeDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) return null;
  const month = m[1].padStart(2, "0");
  const day = m[2].padStart(2, "0");
  const year = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${year}-${month}-${day}`;
}

// "$4.2M" -> 4200000,  "$950k" -> 950000,  bad -> null
function normalizeRevenue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const m = value.trim().match(/\$?\s*([\d,]+(?:\.\d+)?)\s*([kKmMbB])?/);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1;
  return n * mult;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// Grounding: is a value actually supported by the source email?
// ---------------------------------------------------------------------------

/**
 * The model can confidently emit values the email never stated. For
 * fabrication-prone fields (revenue, effectiveDate) we re-derive the value
 * directly from the email text and only trust the model if it agrees.
 *
 * These helpers scan the email, not the model output, so a hallucinated value
 * with no support in the email simply isn't found.
 */

// Find a $ figure the email actually states (else null).
//   in:  "revenue is around $950k/yr"   out: 950000
//   in:  "revenue is TBD"               out: null
function groundedRevenue(email: string): number | null {
  // A money figure must look like a dollar amount or carry a k/m/b magnitude
  // suffix; a bare year like "2026" or address number must not be mistaken for revenue.
  const matches = email.match(/\$\s?[\d,]+(?:\.\d+)?\s*[kKmMbB]?|\b[\d,]+(?:\.\d+)?\s*[kKmMbB]\b/g);
  if (!matches) return null;
  for (const raw of matches) {
    const n = normalizeRevenue(raw);
    if (n !== null && n > 0) return n;
  }
  return null;
}

// Does the email actually back up this date? (if not, we won't trust the model's date)
// Supported if the email contains a matching date ("8/15/26"), a "Month day"
// ("July 1"), or "first of next month" (resolved with the email's send date).
//   in:  email + "2026-08-15"        out: true   (email says "8/15/26")
//   in:  Tula's email + any date     out: false  (it only promises a date later)
function effectiveDateIsGrounded(email: string, normalizedDate: string): boolean {
  const lower = email.toLowerCase();

  // A slash date that normalizes to the same value.
  const slash = email.match(/\b\d{1,2}\/\d{1,2}\/(?:\d{2}|\d{4})\b/g) ?? [];
  for (const s of slash) if (normalizeDate(s) === normalizedDate) return true;

  // A month-name + day that matches both the month and the day of the target.
  const monthNames = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const month = monthNames[parseInt(normalizedDate.slice(5, 7), 10) - 1];
  const day = String(parseInt(normalizedDate.slice(8, 10), 10));
  if (month) {
    // "july 1", "july 1st" — require the day so "July 1" can't ground July 15.
    const re = new RegExp(`${month}\\s+${day}(?:st|nd|rd|th)?\\b`);
    if (re.test(lower)) return true;
  }

  // "first of next month" resolved against the email's send date. We read the
  // civil date as written in the Date header (day/month/year tokens) instead of
  // converting to a UTC instant, so a late-evening, month-end email in a negative
  // tz offset can't roll forward into the wrong month.
  if (/\b(first|1st) of next month\b/.test(lower)) {
    const sent = emailSentCivilDate(email);
    if (sent) {
      const year = sent.month === 12 ? sent.year + 1 : sent.year;
      const month = sent.month === 12 ? 1 : sent.month + 1;
      const iso = `${year}-${String(month).padStart(2, "0")}-01`;
      if (iso === normalizedDate) return true;
    }
  }

  return false;
}

const MONTH_ABBR = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];

// Read the date the email was sent, straight from the "Date:" header.
//   in:  "Date: Wed, 3 Jun 2026 09:14:51 -0400"
//   out: { day: 3, month: 6, year: 2026 }
function emailSentCivilDate(email: string): { year: number; month: number; day: number } | null {
  const m = email.match(/^Date:\s*(?:\w{3},\s*)?(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})\b/im);
  if (!m) return null;
  const month = MONTH_ABBR.indexOf(m[2].slice(0, 3).toLowerCase()) + 1; // 1-based; 0 => no match
  if (month === 0) return null;
  return { day: parseInt(m[1], 10), month, year: parseInt(m[3], 10) };
}

// ---------------------------------------------------------------------------
// Correction: turn raw model output + email into a clean record or a hold
// ---------------------------------------------------------------------------

type CorrectResult =
  | { ok: true; record: Record }
  | { ok: false; reason: string };

// Clean + fact-check the model's data against the email.
//   out ok:true  -> a valid record   (Pelican: invented revenue -> null)
//   out ok:false -> a reason to hold  (Tula: date not supported by the email)
function correct(raw: unknown, email: string): CorrectResult {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "model output was not a JSON object" };
  }
  const m = raw as Partial<Record> & { mailingAddress?: Partial<Record["mailingAddress"]> };
  const problems: string[] = [];

  // --- insuredName / dba (strings; trust the model's reading) ---
  const insuredName = typeof m.insuredName === "string" ? m.insuredName.trim() : "";
  if (!insuredName) problems.push("insuredName missing");
  const dba = typeof m.dba === "string" && m.dba.trim() ? m.dba.trim() : null;

  // --- mailing address ---
  const addr: Partial<Record["mailingAddress"]> = m.mailingAddress ?? {};
  let street = typeof addr.street === "string" ? addr.street.trim() : "";
  let city = typeof addr.city === "string" ? addr.city.trim() : "";
  let state = normalizeState(addr.state);
  let zip = normalizeZip(addr.zip);

  // Explicit mailing-address instruction in the email overrides the model.
  // Some emails insist mail go to a PO box even though a street address exists;
  // "what you submit is on you", so honor the stated mailing address.
  const poBox = extractPoBoxAddress(email);
  if (poBox) {
    street = poBox.street;
    city = poBox.city;
    state = normalizeState(poBox.state) ?? state;
    zip = poBox.zip;
  }

  if (!street) problems.push("mailingAddress.street missing");
  if (!city) problems.push("mailingAddress.city missing");
  if (!state) problems.push("mailingAddress.state not a valid USPS code");
  if (!zip) problems.push("mailingAddress.zip not 5 digits");

  // --- lineOfBusiness ---
  const lineOfBusiness = normalizeLineOfBusiness(m.lineOfBusiness);
  if (!lineOfBusiness) problems.push("lineOfBusiness not a recognized enum value");

  // --- effectiveDate (REQUIRED, no null): hold the record if unsupported ---
  const normDate = normalizeDate(m.effectiveDate);
  let effectiveDate: string | null = normDate;
  if (!normDate) {
    problems.push("effectiveDate not a parseable date");
  } else if (!effectiveDateIsGrounded(email, normDate)) {
    // Required field we must not invent -> hold the whole record for review.
    return {
      ok: false,
      reason: `effectiveDate ${JSON.stringify(m.effectiveDate)} is not supported by the email`,
    };
  }

  // --- annualRevenue (nullable): null unless the email actually states a figure ---
  const modelRevenue = normalizeRevenue(m.annualRevenue);
  const emailRevenue = groundedRevenue(email);
  let annualRevenue: number | null;
  if (modelRevenue === null) {
    annualRevenue = null;
  } else if (emailRevenue === null) {
    // Model gave a number but the email states none -> not grounded -> null.
    annualRevenue = null;
  } else {
    // Email states a figure; trust the email's value over the model's.
    annualRevenue = emailRevenue;
  }

  // --- contactEmail ---
  const contactEmail = typeof m.contactEmail === "string" ? m.contactEmail.trim() : "";
  if (!EMAIL_RE.test(contactEmail)) problems.push("contactEmail not a valid email");

  if (problems.length > 0) {
    return { ok: false, reason: problems.join("; ") };
  }

  return {
    ok: true,
    record: {
      insuredName,
      dba,
      mailingAddress: { street, city, state: state!, zip: zip! },
      lineOfBusiness: lineOfBusiness!,
      effectiveDate: effectiveDate!,
      annualRevenue,
      contactEmail,
    },
  };
}

/**
 * Detect an explicit "mail goes to PO Box ..." instruction and pull out the
 * full PO box mailing address. We only override when the email both names a PO
 * box and signals it should be the mailing address.
 */
function extractPoBoxAddress(
  email: string,
): { street: string; city: string; state: string; zip: string } | null {
  if (!/\bp\.?\s?o\.?\s*box\b/i.test(email)) return null;
  // Capture "PO Box 1142, Bend, OR 97709" with flexible separators.
  const m = email.match(
    /\b(P\.?\s?O\.?\s*Box\s*\d+)\s*,?\s*([A-Za-z .]+?)\s*,?\s*([A-Za-z]{2})\s*(\d{5})/i,
  );
  if (!m) return null;
  return {
    street: m[1].replace(/\s+/g, " ").trim(),
    city: m[2].trim(),
    state: m[3].trim(),
    zip: m[4].trim(),
  };
}

// ---------------------------------------------------------------------------
// Reliable AMS submission
// ---------------------------------------------------------------------------

const MAX_ATTEMPTS = 6;
const CLIENT_TIMEOUT_MS = 7_000; // well under the stub's ~30s hang
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A stable id per record so retries can't make duplicates.
//   in:  record for "Blue Oak Industries LLC"
//   out: "rec-blue-oak-industries-llc"
function idempotencyKey(record: Record): string {
  return (
    "rec-" +
    record.insuredName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
  );
}

/** GET a record by id; returns it only if it reads back with a real recordId. */
async function readBack(recordId: string): Promise<{ recordId: string } | null> {
  const res = await fetch(`${BASE_URL}/api/v1/records/${recordId}`);
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { recordId?: unknown } | null;
  return typeof body?.recordId === "string" ? { recordId: body.recordId } : null;
}

// Send the record to the AMS and keep retrying until we CONFIRM it saved.
// The AMS is flaky: it rate-limits, hangs, returns fake 200s, and can save a
// record yet still report an error. So we retry safely (same key + same body so
// retries can't duplicate), never trust a 2xx, and only call it CONFIRMED after
// reading the record back by id.
//   in:  a clean record
//   out: { CONFIRMED, recordId }  or  { FAILED, reason }
async function submitReliably(record: Record): Promise<Outcome> {
  const key = idempotencyKey(record);
  const body = JSON.stringify(record); // frozen across all attempts

  let recordIdFromPost: string | null = null;
  let lastReason = "no attempts made";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // If a prior attempt handed us a recordId (e.g. 201, or a 503-after-persist
    // followed by a repeated key), confirm by read-back before trusting it.
    if (recordIdFromPost) {
      const confirmed = await readBack(recordIdFromPost);
      if (confirmed) return { kind: "CONFIRMED", recordId: confirmed.recordId };
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), CLIENT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}/api/v1/records`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body,
        signal: ac.signal,
      });
    } catch (err: any) {
      // Client-side timeout/abort: the hung request did not persist anything.
      lastReason = err?.name === "AbortError" ? "client timeout (server hang)" : String(err);
      clearTimeout(timer);
      await sleep(backoff(attempt));
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("Retry-After")) || 1;
      lastReason = `rate limited (Retry-After ${retryAfter}s)`;
      await sleep(retryAfter * 1000);
      continue;
    }

    if (res.status === 503 || res.status === 500) {
      // A 5xx may mean the write still persisted (non-idempotent trap). Try to
      // learn a recordId from the body; otherwise the idempotent retry will
      // return it. We confirm via read-back at the top of the next iteration.
      lastReason = `server ${res.status}`;
      const maybeId = await tryReadRecordId(res);
      if (maybeId) recordIdFromPost = maybeId;
      await sleep(backoff(attempt));
      continue;
    }

    if (res.status === 422) {
      // Schema rejection. We validate before sending, so this is terminal:
      // resubmitting the identical body won't help.
      const detail = await tryReadJson(res);
      return {
        kind: "FAILED",
        reason: `validation_failed: ${JSON.stringify(detail?.details ?? detail)}`,
      };
    }

    if (res.status === 201 || res.status === 200) {
      // 2xx is NOT proof. The body may be malformed/truncated. Extract an id if
      // present and confirm via read-back; if no id, retry (idempotent).
      const maybeId = await tryReadRecordId(res);
      if (maybeId) {
        recordIdFromPost = maybeId;
        const confirmed = await readBack(maybeId);
        if (confirmed) return { kind: "CONFIRMED", recordId: confirmed.recordId };
      }
      lastReason = `2xx without confirmable recordId (status ${res.status})`;
      await sleep(backoff(attempt));
      continue;
    }

    lastReason = `unexpected HTTP ${res.status}`;
    await sleep(backoff(attempt));
  }

  // Final confirmation chance: if any attempt yielded an id, read it back once more.
  if (recordIdFromPost) {
    const confirmed = await readBack(recordIdFromPost);
    if (confirmed) return { kind: "CONFIRMED", recordId: confirmed.recordId };
  }
  return { kind: "FAILED", reason: `not confirmed after ${MAX_ATTEMPTS} attempts (${lastReason})` };
}

/** Exponential backoff with a small cap; jitter omitted for reproducible runs. */
function backoff(attempt: number): number {
  return Math.min(200 * 2 ** (attempt - 1), 2_000);
}

async function tryReadJson(res: Response): Promise<any | null> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function tryReadRecordId(res: Response): Promise<string | null> {
  const body = await tryReadJson(res);
  return body && typeof body.recordId === "string" && body.recordId.length > 0
    ? body.recordId
    : null;
}

// ---------------------------------------------------------------------------
// Orchestration + report
// ---------------------------------------------------------------------------

async function processEmail(text: string): Promise<Outcome> {
  const rawOutput = await extract(text);

  let parsed: unknown;
  try {
    parsed = parseJsonObject(rawOutput);
  } catch (err: any) {
    return { kind: "NEEDS_REVIEW", reason: `could not parse model output: ${err.message}` };
  }

  const result = correct(parsed, text);
  if (!result.ok) return { kind: "NEEDS_REVIEW", reason: result.reason };

  return submitReliably(result.record);
}

async function main() {
  // Confirm the stub is up before doing real work.
  try {
    const health = await fetch(`${BASE_URL}/healthz`);
    if (!health.ok) throw new Error(`healthz HTTP ${health.status}`);
  } catch (err: any) {
    console.error(`Cannot reach AMS stub at ${BASE_URL}. Start it with: node stub/server.js`);
    console.error(`(${err.message})`);
    process.exit(1);
  }

  const files = (await readdir(INBOX_DIR)).filter((f) => f.endsWith(".txt")).sort();
  const outcomes: { file: string; outcome: Outcome }[] = [];

  for (const file of files) {
    const text = await readFile(join(INBOX_DIR, file), "utf8");
    let outcome: Outcome;
    try {
      outcome = await processEmail(text);
    } catch (err: any) {
      outcome = { kind: "FAILED", reason: `unexpected error: ${err.message}` };
    }
    outcomes.push({ file, outcome });
    console.log(`[done] ${file}: ${outcome.kind}`);
  }

  // ---- Report ----
  console.log("\n========================= RUN REPORT =========================");
  for (const { file, outcome } of outcomes) {
    if (outcome.kind === "CONFIRMED") {
      console.log(`  ${file.padEnd(13)} CONFIRMED    recordId=${outcome.recordId}`);
    } else if (outcome.kind === "NEEDS_REVIEW") {
      console.log(`  ${file.padEnd(13)} NEEDS_REVIEW ${outcome.reason}`);
    } else {
      console.log(`  ${file.padEnd(13)} FAILED       ${outcome.reason}`);
    }
  }

  const confirmed = outcomes.filter((o) => o.outcome.kind === "CONFIRMED").length;
  const review = outcomes.filter((o) => o.outcome.kind === "NEEDS_REVIEW").length;
  const failed = outcomes.filter((o) => o.outcome.kind === "FAILED").length;
  const notInAms = review + failed;
  console.log("--------------------------------------------------------------");
  console.log(`  ${confirmed}/${outcomes.length} confirmed in AMS.`);
  if (notInAms > 0) {
    // Held + failed records never reached the AMS; surface them as action items
    // so the summary can't be misread as "all done" when something was held.
    console.log(
      `  ${notInAms} NOT in AMS, need attention: ${review} held for review, ${failed} failed.`,
    );
  }

  // ---- Duplicate check ----
  const listRes = await fetch(`${BASE_URL}/api/v1/records`);
  const list = (await listRes.json()) as { count: number; records: any[] };
  const byInsured = new Map<string, number>();
  for (const r of list.records) {
    byInsured.set(r.insuredName, (byInsured.get(r.insuredName) ?? 0) + 1);
  }
  const dupes = [...byInsured.entries()].filter(([, n]) => n > 1);
  if (dupes.length === 0) {
    console.log(`  No duplicates in /api/v1/records (${list.count} record(s) total).`);
  } else {
    console.log(`  WARNING: duplicate records found: ${dupes.map(([n, c]) => `${n} x${c}`).join(", ")}`);
  }
  console.log("==============================================================");
}

// Run only when invoked directly, so the pure functions above can be imported
// by the unit tests without kicking off a live run against the AMS.
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}

export {
  parseJsonObject,
  normalizeState,
  normalizeLineOfBusiness,
  normalizeZip,
  normalizeDate,
  normalizeRevenue,
  groundedRevenue,
  effectiveDateIsGrounded,
  emailSentCivilDate,
  correct,
};
