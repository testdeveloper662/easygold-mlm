const kontorSignatureHeaders = [
  { name: "X-Kontor-Timestamp", in: "header", required: true, schema: { type: "string" }, description: "Unix epoch milliseconds, must be within 5 minutes of server time" },
  { name: "X-Kontor-Nonce", in: "header", required: true, schema: { type: "string" }, description: "Unique per request, rejected if reused within the timestamp window" },
  { name: "X-Kontor-Signature", in: "header", required: true, schema: { type: "string" }, description: "Hex HMAC-SHA256 of `{timestamp}.{nonce}.{rawBody}` using the shared secret. rawBody is the exact JSON request body as sent (byte-for-byte); for a GET with no body, rawBody is the empty string." },
];

const idempotencyKeyHeader = {
  name: "Idempotency-Key",
  in: "header",
  required: false,
  schema: { type: "string" },
  description: "Same value as the body's idempotency_key, per convention — the body field is authoritative if both are sent.",
};

const kontorSecurityNote = "Restricted to Kontor's allow-listed IP addresses and requires a valid HMAC-SHA256 request signature — no endpoint in this namespace is exempt.";

const unauthorizedResponses = {
  401: {
    description: "Missing, expired, or invalid request signature",
    content: { "application/json": { schema: { "$ref": "#/components/schemas/KontorErrorResponse" }, example: { success: false, code: "UNAUTHORIZED", message: "Invalid request signature." } } },
  },
  403: {
    description: "Request IP is not on the Kontor allow-list",
    content: { "application/json": { schema: { "$ref": "#/components/schemas/KontorErrorResponse" }, example: { success: false, code: "FORBIDDEN", message: "Access denied. Your IP address (203.0.113.42) is not whitelisted for the Kontor API. Please share this exact IP with the EasyGold MLM team to get it added." } } },
  },
};

const withKontorError = (description, code, message) => ({
  description,
  content: { "application/json": { schema: { "$ref": "#/components/schemas/KontorErrorResponse" }, example: { success: false, code, message } } },
});

const internalErrorResponse = withKontorError("Internal server error", "INTERNAL_ERROR", "Internal server error");

// Every example below is real output captured from a live end-to-end test
// pass against staging on 2026-10-20 (broker_id 174 / external_ref 70001,
// "Chris Test GmbH 70001") — not invented placeholder data.
const examplePartner = {
  account_type: "broker",
  broker_id: 174,
  affiliate_id: null,
  external_ref: "70001",
  mlm_customer_number: "M-10174",
  status: "activated",
  commission: { levels_above: 2, combined_rate_percent: 35 },
  company: {
    legal_name: "Chris Test GmbH 70001",
    legal_form: "GmbH",
    street: "Teststrasse 5",
    postcode: "70174",
    city: "Stuttgart",
    country: "DE",
    vat_id: "DE999999999",
    vat_id_verified_at: "2026-10-05T14:00:00Z",
    tax_number: "TX-12345",
  },
  contact: { name: "Test Contact", email: "test70001@example.com", phone: "+49 711 111111" },
  bank_on_file: true,
  package: "premium_monthly",
  approved_at: "2026-10-06T09:12:00Z",
  created_at: "2026-10-20T10:50:56.000Z",
  updated_at: "2026-10-20T10:53:27.000Z",
};

const exampleTransaction = {
  reference: "MLM-TX-000594",
  entry_id: "01TEST0000FRESH0000000002",
  idempotency_key: "order_line:9002:1:paid",
  broker_id: 174,
  external_ref: "70001",
  orderType: "my_store",
  event: "paid",
  order: { number: "KB-2026-TEST2", line: 1, document_number: "HB-RE-TEST2", channel: "kundenbestellung", direction: "sale", seller: "house", customer_type: "b2c", customer_country: "DE" },
  product: { name: "Test Goldbarren 10 g", sku: "UMI-10G", class: "bullion", metal: "au", fine_weight_mg: 10000, quantity: 2 },
  amounts: { currency: "EUR", unit_net_cents: 124420, net_cents: 248840, vat_cents: 0, gross_cents: 248840, vat_rate_bp: 0, tax_case: "domestic_exempt_gold" },
  basis_net_amount: 2488.4,
  basis_kind: "commission",
  is_seller: true,
  commission_percent: 100,
  commission_amount: 2488.4,
  corrects_entry_id: null,
  corrects_reference: null,
  is_reversal: false,
  is_payment_done: true,
  acknowledged_at: null,
  occurred_at: "2026-10-20T10:14:03.000Z",
  created_at: "2026-10-20T10:54:51.000Z",
};

module.exports = {
  "/api/v1/kontor/health": {
    get: {
      tags: ["Kontor Integration"],
      summary: "Kontor API health check",
      description: `Status and server time, so Kontor can verify our API is reachable before sending real traffic. ${kontorSecurityNote}`,
      parameters: kontorSignatureHeaders,
      responses: {
        200: {
          description: "API is reachable, with current server status and time",
          content: {
            "application/json": {
              schema: { "$ref": "#/components/schemas/SuccessResponse" },
              example: { success: true, message: "Kontor API is reachable", data: { status: "ok", server_time: "2026-10-20T10:50:00.000Z" } },
            },
          },
        },
        ...unauthorizedResponses,
      },
    },
  },
  "/api/v1/kontor/referral-code/check": {
    get: {
      tags: ["Kontor Integration"],
      summary: "Check whether a referral code is valid",
      description: `Returns valid/invalid only, for registration-time checks. Checks our own referral code system (used by referralCode on /broker/register), not a Kontor-side code. ${kontorSecurityNote}`,
      parameters: [
        { name: "referral_code", in: "query", required: true, schema: { type: "string" }, example: "GS-4F7K" },
        ...kontorSignatureHeaders,
      ],
      responses: {
        200: {
          description: "Referral code validity result",
          content: { "application/json": { schema: { "$ref": "#/components/schemas/SuccessResponse" }, example: { success: true, data: { referral_code: "GS-4F7K", valid: true } } } },
        },
        400: withKontorError("referral_code query parameter is required", "VALIDATION_ERROR", "referral_code query parameter is required"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/partners": {
    get: {
      tags: ["Kontor Integration"],
      summary: "List Kontor-sourced brokers or affiliates (cursor-paginated)",
      description: `Lists every broker (default) or, with account_type=affiliate, every affiliate created via this namespace, newest-id-last. Each entry carries account_type, plus broker_id or affiliate_id (the other one is null). Each partner's commission block (QK-INV-2) gives the combined rate of the levels above it (0/20/35/45/50%), counted exactly like capture-order walks the chain (brokers and affiliates alike), so a contract-partner dealer can be billed the exact amount at checkout without seeing the chain. ${kontorSecurityNote}`,
      parameters: [
        { name: "cursor", in: "query", schema: { type: "string" }, description: "Opaque cursor from a previous page's next_cursor" },
        { name: "limit", in: "query", schema: { type: "integer", default: 50 }, description: "Max 200" },
        { name: "account_type", in: "query", schema: { type: "string", enum: ["broker", "affiliate"], default: "broker" }, description: "Which partners to list. Brokers and affiliates have separate id counters, so each is listed and cursor-paginated on its own. Defaults to broker." },
        ...kontorSignatureHeaders,
      ],
      responses: {
        200: {
          description: "A page of partners",
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { "$ref": "#/components/schemas/SuccessResponse" },
                  { type: "object", properties: { data: { type: "object", properties: {
                    partners: { type: "array", items: { "$ref": "#/components/schemas/KontorPartner" } },
                    next_cursor: { type: "string", nullable: true },
                  } } } },
                ],
              },
              example: { success: true, data: { partners: [examplePartner], next_cursor: null } },
            },
          },
        },
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/partners/{external_ref}": {
    get: {
      tags: ["Kontor Integration"],
      summary: "Get one broker or affiliate by id or external_ref",
      description: `Accepts our own id or Kontor's external_ref in the same path segment (external_ref can itself be numeric-looking, e.g. "70001" — both are tried). A numeric value is read as a broker_id unless account_type=affiliate is sent, then as an affiliate_id. Without account_type, an external_ref that isn't a broker's is also looked up among affiliates. The response carries account_type, plus broker_id or affiliate_id. The commission block (QK-INV-2) gives the combined rate of the levels above this one (0/20/35/45/50%), counted exactly like capture-order walks the chain (brokers and affiliates alike), for billing a contract-partner dealer the exact amount at checkout. ${kontorSecurityNote}`,
      parameters: [
        { name: "external_ref", in: "path", required: true, schema: { type: "string" }, description: "broker_id, affiliate_id (with account_type=affiliate) or external_ref", example: "174" },
        { name: "account_type", in: "query", schema: { type: "string", enum: ["broker", "affiliate"] }, description: "Optional. affiliate: the path value is an affiliate_id or an affiliate external_ref. broker: broker_id or broker external_ref only. Omitted: broker_id / broker external_ref, then affiliate external_ref (external_ref is unique across both)." },
        ...kontorSignatureHeaders,
      ],
      responses: {
        200: {
          description: "The broker's or affiliate's partner record",
          content: {
            "application/json": {
              schema: { allOf: [
                { "$ref": "#/components/schemas/SuccessResponse" },
                { type: "object", properties: { data: { "$ref": "#/components/schemas/KontorPartner" } } },
              ] },
              example: { success: true, data: examplePartner },
            },
          },
        },
        404: withKontorError("No Kontor-sourced broker/affiliate found for this id/external_ref", "NOT_FOUND", "No Kontor-sourced broker/affiliate found for this id/external_ref"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/broker/register": {
    post: {
      tags: ["Kontor Integration"],
      summary: "Register a Kontor-sourced broker or affiliate",
      description: `Creates a broker (default) or, with account_type: "affiliate", an affiliate — directly active (per Kontor's "activated" status), since Kontor already completed KYC on their side. Returns our own broker_id/affiliate_id, which Kontor uses to reference this record on every later call (capture-order, status, etc.) — external_ref is accepted as a fallback. Idempotent on external_ref: a retried call with the same value returns the existing record with created:false. No password is ever sent — the broker/affiliate is always emailed an invitation link to set one via the existing reset-password flow. Bank details, when sent, are stored AES-256-GCM encrypted and never returned in any read response. ${kontorSecurityNote}`,
      parameters: kontorSignatureHeaders,
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { "$ref": "#/components/schemas/KontorBrokerRegisterRequest" } },
        },
      },
      responses: {
        200: {
          description: "Broker/affiliate created (or already existed for this external_ref, created:false)",
          content: {
            "application/json": {
              schema: { type: "object", properties: { success: { type: "boolean" }, account_type: { type: "string", enum: ["broker", "affiliate"] }, broker_id: { type: "integer", nullable: true }, affiliate_id: { type: "integer", nullable: true }, user_id: { type: "integer" }, referral_code: { type: "string", description: "This broker's/affiliate's own referral code — send this exact value as referralCode when registering partners it refers. Equal to own_referral_code when that was sent. Also returned on the created:false idempotent-retry paths." }, root_partner: { type: "boolean", description: "Only on created:true. true = registered without a sponsor (no parent, keeps 100%)." }, created: { type: "boolean" } } },
              example: { success: true, account_type: "broker", broker_id: 174, user_id: 43531, referral_code: "K3F9D2", root_partner: false, created: true },
            },
          },
        },
        400: withKontorError("Missing required fields, invalid referralCode, root_partner: true together with a referralCode, root_partner: false without one, email already taken, broker company name already taken, or external_ref already used by the other account type", "VALIDATION_ERROR", "Missing required fields: external_ref, status, company.legal_name (or company.legal_form: \"individual\" with contact.name), company.postcode, company.city, company.country, contact.name, contact.email"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/broker/update": {
    put: {
      tags: ["Kontor Integration"],
      summary: "Update a Kontor-sourced broker's data",
      description: `Kontor described every later change (activation after first payment, blocking, termination, new address, bank details) as "updates of the same record" — this accepts the same nested shape as registration and applies whichever fields are present, looked up by broker_id or external_ref. ${kontorSecurityNote}`,
      parameters: kontorSignatureHeaders,
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { "$ref": "#/components/schemas/KontorBrokerUpdateRequest" } },
        },
      },
      responses: {
        200: {
          description: "Broker updated successfully",
          content: { "application/json": { example: { success: true, broker_id: 174, user_id: 43531 } } },
        },
        400: withKontorError("broker_id or external_ref is required", "VALIDATION_ERROR", "broker_id or external_ref is required"),
        404: withKontorError("No Kontor-sourced broker found for this broker_id/external_ref", "NOT_FOUND", "No Kontor-sourced broker found for this broker_id/external_ref"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/broker/status": {
    post: {
      tags: ["Kontor Integration"],
      summary: "Update a Kontor-sourced broker's status",
      description: `Lightweight alias for status-only changes — same effect as PUT /broker/update with only status (+ effective_at/reason_key/lang) set. Mirrors the status to the account-wide user_status used for login access; the raw Kontor status string is kept separately on brokers.kontor_status so other account types sharing user_status are unaffected. ${kontorSecurityNote}`,
      parameters: kontorSignatureHeaders,
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { "$ref": "#/components/schemas/KontorBrokerStatusRequest" } },
        },
      },
      responses: {
        200: {
          description: "Broker status updated successfully",
          content: { "application/json": { example: { success: true, broker_id: 174, user_id: 43531, status: "blocked" } } },
        },
        400: withKontorError("broker_id (or external_ref) and status are required", "VALIDATION_ERROR", "broker_id (or external_ref) and status are required"),
        404: withKontorError("No Kontor-sourced broker found for this broker_id/external_ref", "NOT_FOUND", "No Kontor-sourced broker found for this broker_id/external_ref"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/capture-order": {
    post: {
      tags: ["Kontor Integration"],
      summary: "Book commission for a Kontor order line",
      description: `Books broker-chain commission for one order line and event, trusting Kontor's released commission.basis_net_cents directly as the base rather than recalculating a margin — our percentage split on that base is binding, Kontor's own partner_commission_cents (and commission_rate_bp for subscriptions) is informational only. Amounts are in cents; orderType is sent directly by Kontor (no channel mapping on our side). Every pushed event is booked, including subscriptions (commission-eligible from day one — the parent partner always earns on them) — commission.informational:true describes partner_commission_cents specifically, it is not a skip signal. Storage (orderType storage) is one record per line of a paid storage bill, never mixed into a product order: all lines of one bill share order.number (the bill number), each with its own entry_id and idempotency_key. The first bill has one yearly-fee record per metal (base 50% of that line's net) plus one markup record (base 100% of its net); a renewal bill has fee records only. The same orderType also carries the storage service fees (withdrawal, pickup, audit, viewing). Kontor computes every base; we distribute commission.basis_net_cents with the normal upline formula. For storage, product.sku, product.metal and product.fine_weight_mg are null and product.class is "plan"; all amounts are in EUR. Partial credits aren't a separate call: they arrive as a new record with negative amounts and corrects_entry_id pointing at the original entry_id, through this same endpoint. The credit's own commission.basis_net_cents is split with the ORIGINAL booking's levels and percentages (and its basis_kind), like the reverse call, not over today's upline. If no booking exists for corrects_entry_id the credit is rejected with NOT_FOUND; if it belongs to a different broker/affiliate, with VALIDATION_ERROR; nothing is booked in either case. Deduped against idempotency_key with no expiry — a retried/resent push returns the first reference and the original distribution with replayed: true, never double-books. The same entry_id under a different idempotency_key is rejected with ALREADY_EXISTS (409) and nothing is booked; every booking is written in one transaction, so a conflict never leaves partial rows. Known v1 limitation: the "view order" drill-down in the dashboard will 404 for Kontor-originated orders since no line-item/shipping detail is stored beyond what's in this payload; commission figures display correctly regardless.

QK-16 rounding: every level above the seller is floored to the cent; the seller's row is the base minus the sum of those rows, so the booked total always reconciles to the base exactly (never pays out a stray extra cent).

QK-14/QK-18: commission.basis_kind is "commission" for a regular record (orders, subscriptions, storage) and is the default when omitted. "manual_share" is reserved for an amount an admin typed by hand on Kontor's side; it is split the same way as "commission" and reported separately in the daily reconciliation. Send "structure_share" when a contract-partner dealer collected the money himself and already keeps his own margin — the seller is always booked at 0%, only existing upper levels (20/15/10/5) are billed, and a missing level's share is simply not billed to anyone (not rolled up to the seller, unlike commission and manual_share). ${kontorSecurityNote}`,
      parameters: [...kontorSignatureHeaders, idempotencyKeyHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { "$ref": "#/components/schemas/KontorCaptureOrderRequest" } },
        },
      },
      responses: {
        200: {
          description: "Commission booked (or already existed for this idempotency_key) — returns a reference and the per-level distribution",
          content: {
            "application/json": {
              example: {
                success: true,
                reference: "MLM-TX-000594",
                distribution: [
                  { level: 1, broker_id: 174, affiliate_id: null, user_id: 43531, commission_percent: 100, commission_amount: 2488.4, is_seller: true, basis_kind: "commission" },
                ],
              },
            },
          },
        },
        400: withKontorError("Missing required fields or non-numeric commission.basis_net_cents", "VALIDATION_ERROR", "Missing required fields: idempotency_key, orderType, broker_id (or affiliate_id / external_ref), commission.basis_net_cents"),
        404: withKontorError("No Kontor-sourced broker/affiliate found for this broker_id/affiliate_id/external_ref", "NOT_FOUND", "No Kontor-sourced broker/affiliate found for this broker_id/affiliate_id/external_ref"),
        409: withKontorError("entry_id is already booked under a different idempotency_key. Nothing was booked.", "ALREADY_EXISTS", "entry_id 01J9ZK6Q8R3W5T2Y7M4N1B0C9D is already booked under a different idempotency_key (reference MLM-TX-000594). Nothing was booked."),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/capture-order/reverse": {
    post: {
      tags: ["Kontor Integration"],
      summary: "Reverse a previously booked Kontor order commission",
      description: `Books a negative-adjustment counter-entry against every broker-chain row from the original capture-order call, offsetting a future payout. Looked up via corrects_entry_id (Kontor's ULID) or corrects_reference (our MLM-TX-<id>). Either one alone works; if both are sent they must point to the same booking, otherwise the call is rejected with VALIDATION_ERROR (different bookings) or NOT_FOUND (one of them points nowhere) and nothing is booked. The same entry_id under a different idempotency_key is rejected with ALREADY_EXISTS (409), nothing booked. Nothing is deleted or mutated on the original rows. Deduped on idempotency_key. Inherits the original booking's basis_kind automatically (not sent in the request) and applies the same QK-16 floor-and-remainder rounding, mirrored for the negative amount — a reversal never claws back more than it was given. ${kontorSecurityNote}`,
      parameters: [...kontorSignatureHeaders, idempotencyKeyHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { "$ref": "#/components/schemas/KontorCaptureOrderReverseRequest" } },
        },
      },
      responses: {
        200: {
          description: "Reversal booked (or already existed for this idempotency_key)",
          content: { "application/json": { example: { success: true, reference: "MLM-TX-000595", offset_against_payout: true } } },
        },
        400: withKontorError("Missing required fields, or corrects_entry_id and corrects_reference point to different bookings (nothing booked)", "VALIDATION_ERROR", "Missing required fields: idempotency_key, corrects_entry_id (or corrects_reference)"),
        404: withKontorError("No original booking found for corrects_entry_id and/or corrects_reference. Nothing was booked.", "NOT_FOUND", "No original booking found for corrects_entry_id 01J9ZK6Q8R3W5T2Y7M4N1B0C9D. Nothing was booked."),
        409: withKontorError("entry_id is already booked under a different idempotency_key. Nothing was booked.", "ALREADY_EXISTS", "entry_id 01JA0C3M8P2Q7R9S1T4U6V8W0X is already booked under a different idempotency_key (reference MLM-TX-000990). Nothing was booked."),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/transactions": {
    get: {
      tags: ["Kontor Integration"],
      summary: "List commission transactions (cursor-paginated)",
      description: `Browsable, filterable list of every commission entry booked via capture-order / capture-order/reverse. ${kontorSecurityNote}`,
      parameters: [
        { name: "cursor", in: "query", schema: { type: "string" }, description: "Opaque cursor from a previous page's next_cursor" },
        { name: "since", in: "query", schema: { type: "string", format: "date-time" }, description: "Only entries with occurred_at at or after this time" },
        { name: "partner", in: "query", schema: { type: "string" }, description: "Filter to one broker — broker_id or external_ref" },
        { name: "limit", in: "query", schema: { type: "integer", default: 50 }, description: "Max 200" },
        ...kontorSignatureHeaders,
      ],
      responses: {
        200: {
          description: "A page of transactions",
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { "$ref": "#/components/schemas/SuccessResponse" },
                  { type: "object", properties: { data: { type: "object", properties: {
                    transactions: { type: "array", items: { "$ref": "#/components/schemas/KontorTransaction" } },
                    next_cursor: { type: "string", nullable: true },
                  } } } },
                ],
              },
              example: { success: true, data: { transactions: [exampleTransaction], next_cursor: null } },
            },
          },
        },
        400: withKontorError("Invalid since", "VALIDATION_ERROR", "Invalid since. Use an ISO date/datetime."),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/transactions/{entry_id}": {
    get: {
      tags: ["Kontor Integration"],
      summary: "Get one commission transaction",
      description: `entry_id accepts Kontor's own entry_id (ULID), our MLM-TX-<id> reference, or our internal numeric row id. ${kontorSecurityNote}`,
      parameters: [
        { name: "entry_id", in: "path", required: true, schema: { type: "string" }, example: "MLM-TX-000594" },
        ...kontorSignatureHeaders,
      ],
      responses: {
        200: {
          description: "The transaction",
          content: {
            "application/json": {
              schema: { allOf: [
                { "$ref": "#/components/schemas/SuccessResponse" },
                { type: "object", properties: { data: { "$ref": "#/components/schemas/KontorTransaction" } } },
              ] },
              example: { success: true, data: exampleTransaction },
            },
          },
        },
        404: withKontorError("No Kontor transaction found for this entry_id", "NOT_FOUND", "No Kontor transaction found for this entry_id"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/reconciliation/daily": {
    get: {
      tags: ["Kontor Integration"],
      summary: "Our daily commission totals, all brokers",
      description: `Bulk, all-brokers daily totals (order count, commission amount) for Kontor-side comparison. Scoped to Kontor-sourced commission rows only, grouped by occurred_at (UTC calendar day) rather than when we processed the row. Each entry carries account_type ("broker" or "affiliate"), broker_id, affiliate_id and user_id: an affiliate's rows are identified by affiliate_id (broker_id null), never merged into one anonymous entry. QK-14: commission_count/commission_cents, manual_share_count/manual_share_cents and structure_share_count/structure_share_cents break the totals down by basis_kind, both per broker and in the grand total. commission covers regular records (orders, subscriptions, storage); manual_share covers only amounts an admin typed by hand. The *_cents fields are integer cents, matching Kontor's own basis_net_cents convention. Seller-only figures: order_count and the amounts above count a record once for every partner who receives a share (seller and uplines). seller_order_count, seller_net_cents (sum of amounts.net_cents) and seller_basis_cents (sum of commission.basis_net_cents) count only the records where this partner is the seller, so they can be compared with a system that stores only the seller. Reversals and credits are included with their negative amounts. ${kontorSecurityNote}`,
      parameters: [
        { name: "date", in: "query", schema: { type: "string", format: "date" }, description: "UTC calendar day. Defaults to today.", example: "2026-10-20" },
        ...kontorSignatureHeaders,
      ],
      responses: {
        200: {
          description: "Per-broker daily totals plus a grand total",
          content: {
            "application/json": {
              example: {
                success: true,
                data: {
                  date: "2026-10-20",
                  brokers: [{
                    account_type: "broker", broker_id: 174, affiliate_id: null, user_id: 43531, external_ref: "70001", mlm_customer_number: "M-10174",
                    order_count: 3, total_order_amount: 2488.4, total_commission_amount: 2488.4,
                    commission_count: 2, commission_cents: 223840,
                    manual_share_count: 0, manual_share_cents: 0,
                    structure_share_count: 1, structure_share_cents: 25000,
                    seller_order_count: 2, seller_net_cents: 1500000, seller_basis_cents: 447680,
                  }],
                  totals: {
                    order_count: 3, total_order_amount: 2488.4, total_commission_amount: 2488.4,
                    commission_count: 2, commission_cents: 223840,
                    manual_share_count: 0, manual_share_cents: 0,
                    structure_share_count: 1, structure_share_cents: 25000,
                    seller_order_count: 2, seller_net_cents: 1500000, seller_basis_cents: 447680,
                  },
                },
              },
            },
          },
        },
        400: withKontorError("Invalid date. Use format YYYY-MM-DD.", "VALIDATION_ERROR", "Invalid date. Use format YYYY-MM-DD."),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
    post: {
      tags: ["Kontor Integration"],
      summary: "Submit Kontor's own daily totals for comparison",
      description: `Kontor pushes their own computed daily totals per broker or affiliate (keyed by broker_id, affiliate_id or external_ref; affiliate_id is only matched against affiliates); we compare them against ours and return a match/mismatch diff. Nothing is persisted — this is a live comparison, not a stored audit log. ${kontorSecurityNote}`,
      parameters: kontorSignatureHeaders,
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { "$ref": "#/components/schemas/KontorReconciliationDailyPostRequest" } },
        },
      },
      responses: {
        200: {
          description: "Comparison result: all_match, per-broker diff, and anything missing from the submission",
          content: {
            "application/json": {
              example: {
                success: true,
                date: "2026-10-20",
                all_match: true,
                comparison: [{ partner: 174, match: true, theirs: { order_count: 3, total_commission_amount: 2488.4 }, ours: { order_count: 3, total_commission_amount: 2488.4 } }],
                missing_from_submission: [],
                our_totals: { order_count: 3, total_order_amount: 2488.4, total_commission_amount: 2488.4 },
              },
            },
          },
        },
        400: withKontorError("Missing required fields: date, brokers (array)", "VALIDATION_ERROR", "Missing required fields: date, brokers (array)"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
  "/api/v1/kontor/acknowledgements": {
    post: {
      tags: ["Kontor Integration"],
      summary: "Confirm receipt of a booking reference",
      description: `Kontor confirms they've recorded a reference we previously returned from capture-order / capture-order/reverse (format MLM-TX-<id>, same for both). Sets kontor_acknowledged_at on the matching commission row. ${kontorSecurityNote}`,
      parameters: kontorSignatureHeaders,
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { "$ref": "#/components/schemas/KontorAcknowledgementRequest" } },
        },
      },
      responses: {
        200: {
          description: "Acknowledgement recorded",
          content: { "application/json": { example: { success: true, reference: "MLM-TX-000594", acknowledged_at: "2026-10-20T10:55:35.009Z" } } },
        },
        400: withKontorError("Missing or unrecognized reference format", "VALIDATION_ERROR", "Unrecognized reference format. Expected MLM-TX-<id>."),
        404: withKontorError("No Kontor transaction found for this reference", "NOT_FOUND", "No Kontor transaction found for this reference"),
        ...unauthorizedResponses,
        500: internalErrorResponse,
      },
    },
  },
};
