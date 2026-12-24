require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Runs the calls behind our answers to Kontor's four questions (Dec 2026)
// against a live MLM API and writes every request, answer and check to a
// text file that can be attached to the reply mail.
//
//   node scripts/kontor-answers-test.js
//
// Env (all optional except the secret):
//   KONTOR_TEST_BASE_URL     default https://mlmapi-stage.kretoss.in
//   KONTOR_TEST_HMAC_SECRET  the target server's KONTOR_HMAC_SECRET
//                            (falls back to KONTOR_HMAC_SECRET from .env)
//   KONTOR_TEST_DATE         occurred_at day of the test records, default
//                            2026-06-30, so they never mix with Kontor's own
//                            test days in the daily reconciliation
//
// Your IP must be in the target server's KONTOR_ALLOWED_IPS.
//
// What it creates on the target (fresh names every run, no existing record is
// changed or deleted): root broker B, affiliate A under B, broker C under B,
// partner P through our own in-house signup (no external_ref, like every
// partner from before Kontor), Kontor broker D under P, and five test records
// dated KONTOR_TEST_DATE. All mails go to @example.com addresses and are
// never delivered.

const BASE_URL = (process.env.KONTOR_TEST_BASE_URL || "https://mlmapi-stage.kretoss.in").replace(/\/+$/, "");
const SECRET = process.env.KONTOR_TEST_HMAC_SECRET || process.env.KONTOR_HMAC_SECRET;
const TEST_DATE = process.env.KONTOR_TEST_DATE || "2026-06-30";
const RUN = Date.now().toString(36).toUpperCase();

if (!SECRET) {
  console.error("Set KONTOR_TEST_HMAC_SECRET (or KONTOR_HMAC_SECRET in .env).");
  process.exit(1);
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(TEST_DATE)) {
  console.error("KONTOR_TEST_DATE must look like YYYY-MM-DD.");
  process.exit(1);
}

const lines = [];
const out = (text = "") => {
  console.log(text);
  lines.push(text);
};
const json = (value) => JSON.stringify(value, null, 2);

const checks = [];
const check = (label, ok, detail = "") => {
  checks.push({ label, ok });
  out(`  [${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` (${detail})` : ""}`);
};

const call = async (method, apiPath, body) => {
  const rawBody = body ? JSON.stringify(body) : "";
  const timestamp = Date.now().toString();
  const nonce = crypto.randomUUID();
  const signature = crypto.createHmac("sha256", SECRET).update(`${timestamp}.${nonce}.${rawBody}`).digest("hex");
  const headers = {
    "X-Kontor-Timestamp": timestamp,
    "X-Kontor-Nonce": nonce,
    "X-Kontor-Signature": signature,
  };
  if (rawBody) headers["Content-Type"] = "application/json";
  if (body?.idempotency_key) headers["Idempotency-Key"] = body.idempotency_key;

  const res = await fetch(`${BASE_URL}/api/v1/kontor${apiPath}`, { method, headers, body: rawBody || undefined });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
};

// One documented call: prints the request and the full answer.
const step = async (title, method, apiPath, body) => {
  out("");
  out(`--- ${title}`);
  out(`${method} /api/v1/kontor${apiPath}`);
  if (body) out(json(body));
  const res = await call(method, apiPath, body);
  out(`Answer (HTTP ${res.status}):`);
  out(json(res.body));
  return res;
};

// Our own public in-house signup (not a Kontor endpoint, no signature). The
// password is never printed.
const inHouseSignup = async (title, body) => {
  out("");
  out(`--- ${title}`);
  out("POST /api/v1/auth/affiliate-register (our own signup, not a Kontor call)");
  out(json({ ...body, password: "***" }));
  const res = await fetch(`${BASE_URL}/api/v1/auth/affiliate-register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  const shown = parsed?.data ? { ...parsed, data: { user: parsed.data.user } } : parsed;
  out(`Answer (HTTP ${res.status}, token left out):`);
  out(json(shown));
  return { status: res.status, body: parsed };
};

const fail = (message) => {
  out("");
  out(`STOPPED: ${message}`);
  finish();
};

const finish = () => {
  const failed = checks.filter((c) => !c.ok);
  out("");
  out("=== Summary");
  out(`${checks.length - failed.length} of ${checks.length} checks passed.`);
  failed.forEach((c) => out(`  FAIL: ${c.label}`));
  const file = path.resolve(process.cwd(), `kontor-test-results-${RUN}.txt`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  console.log(`\nResults written to ${file}`);
  process.exit(failed.length || !checks.length ? 1 : 0);
};

const cents = (amount) => Math.round(Number(amount || 0) * 100);
const sum = (list, pick) => list.reduce((acc, item) => acc + (Number(pick(item)) || 0), 0);

const register = (suffix, extra) => ({
  source: "kontor",
  external_ref: `QA-${RUN}-${suffix}`,
  status: "activated",
  ...extra,
  contact: {
    name: extra.company.legal_name || `QA Test Affiliate ${RUN}`,
    email: `kontor-qa-${RUN.toLowerCase()}-${suffix.toLowerCase()}@example.com`,
    language: "en",
  },
});

const record = (n, account, orderType, basisCents, netCents, basisKind) => ({
  entry_id: `QA${RUN}E${n}`,
  idempotency_key: `qa:${RUN}:${n}`,
  ...account,
  orderType,
  event: "paid",
  occurred_at: `${TEST_DATE}T10:0${n}:00Z`,
  order: { number: `QA-${RUN}-${n}`, line: 1 },
  product: { name: "QA test line", class: "bullion" },
  amounts: { currency: "EUR", net_cents: netCents },
  commission: { basis_net_cents: basisCents, basis_kind: basisKind },
});

const main = async () => {
  out("Kontor integration: test results for the four questions");
  out(`Server: ${BASE_URL}`);
  out(`Run: ${RUN}, started ${new Date().toISOString()}`);
  out(`Test records dated ${TEST_DATE} (UTC)`);

  const health = await step("Health check", "GET", "/health");
  if (health.status !== 200) return fail("health check failed (IP not whitelisted or wrong HMAC secret?)");

  // Accounts
  const regB = await step(
    "Setup: register root broker B",
    "POST",
    "/broker/register",
    register("B", {
      account_type: "broker",
      root_partner: true,
      company: { legal_name: `QA Test Broker B ${RUN}`, legal_form: "GmbH", street: "Teststrasse 1", postcode: "10115", city: "Berlin", country: "DE" },
    })
  );
  if (!regB.body?.broker_id) return fail("could not register broker B");
  const B = regB.body;

  const regA = await step(
    "Question 2: register affiliate A (private person) under broker B",
    "POST",
    "/broker/register",
    register("A", {
      account_type: "affiliate",
      referralCode: B.referral_code,
      company: { legal_form: "individual", street: "Teststrasse 2", postcode: "10115", city: "Berlin", country: "DE" },
    })
  );
  const A = regA.body || {};
  check("affiliate register: account_type is affiliate", A.account_type === "affiliate");
  check("affiliate register: affiliate_id is filled", Number.isInteger(A.affiliate_id), `affiliate_id ${A.affiliate_id}`);
  check("affiliate register: broker_id is present and null", "broker_id" in A && A.broker_id === null, `broker_id ${"broker_id" in A ? A.broker_id : "missing"}`);
  if (!A.affiliate_id) return fail("could not register affiliate A");

  const regC = await step(
    "Setup: register broker C under broker B",
    "POST",
    "/broker/register",
    register("C", {
      account_type: "broker",
      referralCode: B.referral_code,
      company: { legal_name: `QA Test Broker C ${RUN}`, legal_form: "GmbH", street: "Teststrasse 3", postcode: "10115", city: "Berlin", country: "DE" },
    })
  );
  if (!regC.body?.broker_id) return fail("could not register broker C");
  const C = regC.body;

  // A partner without external_ref: signed up through our own in-house flow
  // (how every partner before Kontor was created), as a new root partner so
  // no existing partner is touched. Kontor broker D is then registered under P.
  const regP = await inHouseSignup("Question 1: partner P via our own signup (no external_ref, like partners from before Kontor)", {
    u_fname: "QA Partner",
    u_lname: `P ${RUN}`,
    email: `kontor-qa-${RUN.toLowerCase()}-p@example.com`,
    password: crypto.randomBytes(18).toString("hex"),
    u_person_type: "company",
    u_country: "DE",
    empfehlercode: "ROOTPARTNER",
    language: "en",
  });
  const P = regP.body?.data?.user || {};
  check("partner P created through our own signup", regP.status === 200 && Number.isInteger(P.ID), `user_id ${P.ID}`);
  if (!P.ID || !P.referral_code) return fail("could not create partner P");

  const regD = await step(
    "Question 1: register Kontor broker D under partner P",
    "POST",
    "/broker/register",
    register("D", {
      account_type: "broker",
      referralCode: P.referral_code,
      company: { legal_name: `QA Test Broker D ${RUN}`, legal_form: "GmbH", street: "Teststrasse 4", postcode: "10115", city: "Berlin", country: "DE" },
    })
  );
  if (!regD.body?.broker_id) return fail("could not register broker D");
  const D = regD.body;
  check("broker D registered under P (not as root partner)", D.root_partner === false);

  // Records
  const sent = [];
  const send = async (title, body) => {
    const res = await step(title, "POST", "/capture-order", body);
    sent.push({ body, res });
    return res;
  };

  const r1 = await send(
    "Question 2: commission record sent under affiliate A (basis 100.00 EUR)",
    record(1, { affiliate_id: A.affiliate_id }, "gold_purchase_sell_orders", 10000, 250000, "commission")
  );
  const d1 = r1.body?.distribution || [];
  const seller1 = d1.find((row) => row.is_seller);
  check("affiliate record booked", r1.status === 200);
  check("affiliate A is the seller and receives the seller share", seller1?.affiliate_id === A.affiliate_id && seller1.commission_amount > 0, seller1 ? `${seller1.commission_percent}% = ${seller1.commission_amount}` : "no seller row");
  check("all shares together equal the basis", sum(d1, (row) => cents(row.commission_amount)) === 10000);

  const r2 = await send(
    "Question 3: commission record with basis_net_cents 0, sent under broker B",
    record(2, { broker_id: B.broker_id }, "my_store", 0, 50000, "commission")
  );
  const d2 = r2.body?.distribution || [];
  check("record with basis 0 booked", r2.status === 200 && d2.length > 0, `${d2.length} row(s)`);
  check("every share of the basis-0 record is 0", d2.every((row) => cents(row.commission_amount) === 0));

  const body3 = record(3, { broker_id: B.broker_id }, "my_store", 5000, 100000, "structure_share");
  const r3 = await send("Question 4: structure_share record under root broker B (nobody above B, so nobody receives a share)", body3);
  const d3 = r3.body?.distribution || [];
  check("distribution is not empty: one row per level", d3.length === 1, `${d3.length} row(s)`);
  check("that row is the seller with amount 0", d3.length === 1 && d3[0].is_seller && cents(d3[0].commission_amount) === 0);

  const replay = await step("Question 4: the same structure_share record sent again (same idempotency_key)", "POST", "/capture-order", body3);
  check("resend returns the same reference", replay.body?.reference === r3.body?.reference, replay.body?.reference);
  check("resend returns the original distribution", JSON.stringify(replay.body?.distribution) === JSON.stringify(d3));
  check("resend is marked replayed: true", replay.body?.replayed === true);

  const r4 = await send(
    "Question 1: structure_share record under broker C (B above C receives 20%)",
    record(4, { broker_id: C.broker_id }, "my_store", 10000, 200000, "structure_share")
  );
  const d4 = r4.body?.distribution || [];
  check("seller C gets 0, B gets 20% = 20.00", d4.length === 2 && cents(d4[0].commission_amount) === 0 && cents(d4[1].commission_amount) === 2000);

  const r5 = await send(
    "Question 1: commission record under broker D (partner P above D has no external_ref)",
    record(5, { broker_id: D.broker_id }, "my_store", 10000, 300000, "commission")
  );
  const d5 = r5.body?.distribution || [];
  const levelP = d5.find((row) => row.user_id === P.ID);
  check("partner P is level 2 and receives a share", Boolean(levelP) && levelP.level === 2 && cents(levelP.commission_amount) > 0, levelP ? `${levelP.commission_percent}% = ${levelP.commission_amount}` : "P not in distribution");

  // Daily reconciliation for the test day, limited to the five test accounts
  // (other data on the same day, if any, is left out of the checks).
  const recon = await step(`Question 1: daily reconciliation for ${TEST_DATE}`, "GET", `/reconciliation/daily?date=${TEST_DATE}`);
  const entries = recon.body?.data?.brokers || [];
  const testUserIds = [A.user_id, B.user_id, C.user_id, D.user_id, P.ID];
  const ours = entries.filter((e) => testUserIds.includes(e.user_id));
  out("");
  out("Entries of the five test accounts:");
  out(json(ours));

  const firstAnswers = sent.map((s) => s.res.body?.distribution || []);
  const allRows = firstAnswers.flat();
  const basisOf = (kind) => sum(sent.filter((s) => s.body.commission.basis_kind === kind), (s) => s.body.commission.basis_net_cents);
  const sharesOf = (kind) => sum(allRows.filter((row) => row.basis_kind === kind), (row) => cents(row.commission_amount));

  out("");
  out("Checks:");
  check("all five accounts have an entry", ours.length === 5, `${ours.length} entries`);
  check("affiliate A is listed as account_type affiliate", ours.some((e) => e.affiliate_id === A.affiliate_id && e.account_type === "affiliate"));
  const entryP = ours.find((e) => e.user_id === P.ID);
  check(
    "partner P (no external_ref) is listed, with external_ref null and its share",
    Boolean(entryP) && entryP.external_ref === null && entryP.commission_cents === cents(levelP?.commission_amount),
    entryP ? `broker_id ${entryP.broker_id}, external_ref ${entryP.external_ref}, commission_cents ${entryP.commission_cents}` : "missing"
  );
  check(
    "seller_order_count = records sent (resend not counted)",
    sum(ours, (e) => e.seller_order_count) === sent.length,
    `${sum(ours, (e) => e.seller_order_count)} vs ${sent.length}`
  );
  check(
    "seller_basis_cents = sum of basis_net_cents sent",
    sum(ours, (e) => e.seller_basis_cents) === sum(sent, (s) => s.body.commission.basis_net_cents),
    `${sum(ours, (e) => e.seller_basis_cents)}`
  );
  check(
    "seller_net_cents = sum of amounts.net_cents sent",
    sum(ours, (e) => e.seller_net_cents) === sum(sent, (s) => s.body.amounts.net_cents),
    `${sum(ours, (e) => e.seller_net_cents)}`
  );
  check(
    "order_count = one row per level of every record",
    sum(ours, (e) => e.order_count) === allRows.length,
    `${sum(ours, (e) => e.order_count)} vs ${allRows.length}`
  );
  check(
    "commission_cents + manual_share_cents = basis of commission and manual_share records",
    sum(ours, (e) => e.commission_cents + e.manual_share_cents) === basisOf("commission") + basisOf("manual_share"),
    `${sum(ours, (e) => e.commission_cents + e.manual_share_cents)} vs ${basisOf("commission") + basisOf("manual_share")}`
  );
  check(
    "structure_share_cents = shares paid above the seller (not the basis)",
    sum(ours, (e) => e.structure_share_cents) === sharesOf("structure_share"),
    `${sum(ours, (e) => e.structure_share_cents)} of basis ${basisOf("structure_share")}`
  );

  finish();
};

main().catch((err) => {
  out("");
  out(`ERROR: ${err.message}`);
  finish();
});
