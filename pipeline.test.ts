/**
 * Unit tests for the pure logic — the format normalizers, the grounding
 * predicates, and the parser. These need no running stub.
 *
 * Run:  npx tsx --test pipeline.test.ts
 *
 * The reliability/retry loop is exercised end-to-end against the live stub
 * (see NOTES.md); these tests cover the transforms and the judgment layer.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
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
} from "./pipeline.ts";

test("normalizeState: names, dotted abbreviations, codes", () => {
  assert.equal(normalizeState("Tex."), "TX");
  assert.equal(normalizeState("California"), "CA");
  assert.equal(normalizeState("or"), "OR");
  assert.equal(normalizeState("AL"), "AL");
  assert.equal(normalizeState("Freedonia"), null);
});

test("normalizeLineOfBusiness: free text -> enum", () => {
  assert.equal(normalizeLineOfBusiness("general liability"), "general_liability");
  assert.equal(normalizeLineOfBusiness("Workers-Compensation"), "workers_compensation");
  assert.equal(normalizeLineOfBusiness("BOP"), "bop");
  assert.equal(normalizeLineOfBusiness("cyber"), null);
});

test("normalizeDate: slash and ISO -> YYYY-MM-DD", () => {
  assert.equal(normalizeDate("07/01/2026"), "2026-07-01");
  assert.equal(normalizeDate("8/15/26"), "2026-08-15");
  assert.equal(normalizeDate("2026-07-01"), "2026-07-01");
  assert.equal(normalizeDate("sometime soon"), null);
});

test("normalizeRevenue: currency strings and numbers -> number", () => {
  assert.equal(normalizeRevenue("$4.2M"), 4_200_000);
  assert.equal(normalizeRevenue("$950k"), 950_000);
  assert.equal(normalizeRevenue("1,200,000"), 1_200_000);
  assert.equal(normalizeRevenue(850_000), 850_000);
  assert.equal(normalizeRevenue("n/a"), null);
});

test("normalizeZip: 5-digit run, handles ZIP+4", () => {
  assert.equal(normalizeZip("97701"), "97701");
  assert.equal(normalizeZip("94109-1234"), "94109");
  assert.equal(normalizeZip("nope"), null);
});

test("parseJsonObject: fenced, prose-wrapped, and brace-in-string", () => {
  const obj = { insuredName: "X", note: "has a } brace" };
  assert.deepEqual(parseJsonObject("```json\n" + JSON.stringify(obj) + "\n```"), obj);
  assert.deepEqual(parseJsonObject("Here you go:\n" + JSON.stringify(obj) + "\nThanks!"), obj);
});

test("groundedRevenue: only trusts a figure the email actually states", () => {
  assert.equal(groundedRevenue("revenue is around $950k/yr"), 950_000);
  assert.equal(groundedRevenue("annual revenue is $4.2M, not the 3.8 I sent"), 4_200_000);
  // No dollar figure stated -> not grounded.
  assert.equal(groundedRevenue("revenue is TBD, bookkeeper is out until mid-June"), null);
});

test("effectiveDateIsGrounded: requires positive support for the date", () => {
  assert.equal(effectiveDateIsGrounded("owner wants effective 8/15/26", "2026-08-15"), true);
  assert.equal(effectiveDateIsGrounded("target effective date July 1", "2026-07-01"), true);
  // "first of next month" resolved against the Date header (sent June).
  const sentJune = "Date: Wed, 3 Jun 2026 09:14:51 -0400\n\nbind first of next month";
  assert.equal(effectiveDateIsGrounded(sentJune, "2026-07-01"), true);
  // Email only promises a date later -> no support.
  assert.equal(
    effectiveDateIsGrounded("I'll get you the effective date once she confirms", "2026-07-01"),
    false,
  );
});

test("emailSentCivilDate: reads the date as written, ignoring tz offset", () => {
  // Late-evening, month-end, negative offset: must stay in the written month.
  assert.deepEqual(emailSentCivilDate("Date: Mon, 30 Jun 2026 22:00:00 -0400\n"), {
    day: 30,
    month: 6,
    year: 2026,
  });
});

test("correct: Pelican-style invented revenue is grounded to null", () => {
  const email = [
    "Date: Wed, 3 Jun 2026 09:14:51 -0400",
    "Insured: Pelican Point Seafood House Inc",
    "2217 Shoreline Blvd, Mobile, AL 36605",
    "coverage bound first of next month; revenue is TBD",
    "contact curtis@pelicanpointseafood.com",
  ].join("\n");
  const model = {
    insuredName: "Pelican Point Seafood House Inc",
    dba: null,
    mailingAddress: { street: "2217 Shoreline Blvd", city: "Mobile", state: "AL", zip: "36605" },
    lineOfBusiness: "workers_compensation",
    effectiveDate: "2026-07-01",
    annualRevenue: 850_000, // model fabrication
    contactEmail: "curtis@pelicanpointseafood.com",
  };
  const res = correct(model, email);
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.record.annualRevenue, null);
});

test("correct: Tula-style invented date holds the record", () => {
  const email = [
    "Date: Fri, 19 Jun 2026 10:12:04 -0700",
    "Insured: Tula Bakery LLC",
    "614 Larkin St, San Francisco, CA 94109",
    "I'll get you the requested effective date once the owner confirms",
    "contact sofia@tulabakery.com",
  ].join("\n");
  const model = {
    insuredName: "Tula Bakery LLC",
    dba: "Tula's",
    mailingAddress: { street: "614 Larkin St", city: "San Francisco", state: "CA", zip: "94109" },
    lineOfBusiness: "bop",
    effectiveDate: "2026-07-01", // model fabrication
    annualRevenue: "$1.2M",
    contactEmail: "sofia@tulabakery.com",
  };
  const res = correct(model, email);
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.reason, /effectiveDate/);
});
