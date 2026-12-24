const db = require("../../models");
const { kontorError } = require("../../utils/kontorErrorCodes");
const { splitCommissionByPercent } = require("../../utils/kontorCommissionRounding");
const { findKontorBroker } = require("../../utils/kontorBrokerUpdateHelper");
const { toReference, findBookingByEntryId, buildDistributionFromBooking, bookRowsAtomically } = require("../../utils/kontorBookingHelper");

// orderType is now sent directly by Kontor (confirmed) — it already IS our
// internal order_type string, no channel-name translation needed. This just
// maps each one to the commission-percentage table's service_type label;
// anything not listed here (and any listed type with no saved row for its
// service_type) falls back to the default [50,20,15,10,5] split, same as
// every other order type with no DB-configured percentages.
//
// "subscription" has its own seeded row (migration 042), editable on the
// admin Commission Setup page. "landing_page" uses the same "Landing page"
// row as the in-house landing page flow.
//
// "storage": one record per line of a paid storage bill, all lines of one bill
// sharing order.number (the bill number), each with its own entry_id and
// idempotency_key. First bill: one yearly-fee record per metal (base 50% of
// that line's net) plus one markup record (base 100% of its net); renewal
// bill: fee records only. The same orderType also carries the four storage
// service fees (withdrawal, pickup, audit, viewing). Kontor computes every
// base itself, so nothing storage-specific is calculated here. sku, metal and
// fine_weight_mg arrive as null, product.class as "plan". Credits come as
// usual: a partial one through this endpoint (corrects_entry_id, negative
// figures), a full cancellation through capture-order/reverse.
const ORDER_TYPE_TO_SERVICE_TYPE = {
  landing_page: "Landing page",
  my_store: "My Store",
  diamond_gemstone: "Diamond & Gemstone",
  goldprice_fixing: "Gold Price Fixation",
  gold_purchase_sell_orders: "Gold Purchase",
  dealer_purchasing: "Dealer Purchasing",
  subscription: "Subscription",
  storage: "Storage",
};

const BROKER_LEVELS = 5;
const centsToAmount = (cents) => (cents === undefined || cents === null ? null : Math.round(Number(cents)) / 100);

// QK-18: a contract-partner dealer collected the money himself. He keeps no
// sales commission (he already holds his margin) — only the levels above
// him get paid, at their normal percentage. A missing level's share is
// never billed to anyone, including the seller (unlike commission and
// manual_share, where a missing level's percentage rolls up to the seller).
const STRUCTURE_SHARE_PERCENTAGES = [0, 20, 15, 10, 5];

// basis_kind, as Kontor defines it:
//   "commission"      - a regular record (orders, subscriptions, storage).
//                       The default when basis_kind is missing.
//   "manual_share"    - an amount an admin typed by hand on Kontor's side.
//   "structure_share" - QK-18 contract-partner record (see above).
// commission and manual_share are split the same way; they're kept apart
// only so the daily reconciliation can report them separately.
const DEFAULT_BASIS_KIND = "commission";
const VALID_BASIS_KINDS = new Set(["commission", "manual_share", "structure_share"]);

const CaptureKontorOrder = async (req, res) => {
  try {
    const {
      entry_id,
      broker_id,
      affiliate_id,
      external_ref,
      orderType,
      event,
      occurred_at,
      order = {},
      product = {},
      amounts = {},
      commission = {},
      corrects_entry_id,
    } = req.body;

    // Accepted from the body (documented contract) or the Idempotency-Key
    // header (also sent per Christian's convention note) — body wins if
    // both are present and differ, since that's the documented field.
    const idempotency_key = req.body.idempotency_key || req.headers["idempotency-key"];

    const { basis_net_cents, basis_kind: rawBasisKind } = commission;

    if (!idempotency_key || !orderType || (!broker_id && !affiliate_id && !external_ref) || basis_net_cents === undefined || basis_net_cents === null) {
      return kontorError(
        res,
        400,
        "VALIDATION_ERROR",
        "Missing required fields: idempotency_key, orderType, broker_id (or affiliate_id / external_ref), commission.basis_net_cents"
      );
    }

    const base = centsToAmount(basis_net_cents);
    if (!Number.isFinite(base)) {
      return kontorError(res, 400, "VALIDATION_ERROR", "commission.basis_net_cents must be a number");
    }

    // QK-14/QK-18: defaults to a regular "commission" record; "structure_share"
    // is the QK-18 contract-partner record (see STRUCTURE_SHARE_PERCENTAGES).
    let basisKind = rawBasisKind || DEFAULT_BASIS_KIND;
    if (!VALID_BASIS_KINDS.has(basisKind)) {
      return kontorError(res, 400, "VALIDATION_ERROR", "commission.basis_kind must be 'commission', 'manual_share' or 'structure_share'");
    }

    // Idempotency: dedupe against Kontor's idempotency_key before booking
    // any commission — a retried push, or a resend of an already-processed
    // event, returns the existing booking instead of double-booking. No
    // expiry: the same key days later still returns the first reference and
    // the original distribution (replayed: true), so Kontor can still check
    // the amounts if the first answer never reached them.
    const existing = await db.BrokerCommissionHistory.findOne({
      where: { kontor_idempotency_key: String(idempotency_key), is_seller: true },
    });
    if (existing) {
      return res.status(200).json({
        success: true,
        reference: toReference(existing.id),
        replayed: true,
        distribution: await buildDistributionFromBooking(idempotency_key),
      });
    }

    // Same entry_id under a different idempotency_key: rejected before
    // anything is booked (an entry_id identifies exactly one booking).
    const entryTaken = await findBookingByEntryId(entry_id);
    if (entryTaken) {
      return kontorError(
        res,
        409,
        "ALREADY_EXISTS",
        `entry_id ${entry_id} is already booked under a different idempotency_key (reference ${toReference(entryTaken.id)}). Nothing was booked.`
      );
    }

    // broker_id / affiliate_id are what we return from /broker/register and
    // Kontor's primary way of referencing a record going forward; external_ref
    // is a fallback. broker_id and affiliate_id are separate counters, so each
    // is only ever looked up in its own table. Scoped to source='kontor' as a
    // safety net so a typo'd id can't book commission against an unrelated record.
    const seller = await findKontorBroker({ broker_id, affiliate_id, external_ref });
    if (!seller) {
      return kontorError(res, 404, "NOT_FOUND", "No Kontor-sourced broker/affiliate found for this broker_id/affiliate_id/external_ref");
    }
    const isAffiliateSeller = Boolean(db.Affiliates) && seller instanceof db.Affiliates;

    // A partial credit (corrects_entry_id set, negative figures) is split
    // over the ORIGINAL booking's levels and percentages, exactly like the
    // reverse call, not over today's upline: it must claw back from the same
    // people, in the same proportions, even if the chain changed since. It
    // also inherits the original's basis_kind. The original must exist and
    // belong to the same seller, otherwise nothing is booked.
    let originalRows = null;
    if (corrects_entry_id) {
      const originalSellerRow = await db.BrokerCommissionHistory.findOne({
        where: { kontor_entry_id: String(corrects_entry_id), is_seller: true },
      });
      if (!originalSellerRow) {
        return kontorError(res, 404, "NOT_FOUND", `No booking found for corrects_entry_id ${corrects_entry_id}. Nothing was booked.`);
      }
      if (String(originalSellerRow.user_id) !== String(seller.user_id)) {
        return kontorError(
          res,
          400,
          "VALIDATION_ERROR",
          `corrects_entry_id ${corrects_entry_id} belongs to a different broker/affiliate than this record. Nothing was booked.`
        );
      }
      originalRows = await db.BrokerCommissionHistory.findAll({
        where: { kontor_idempotency_key: originalSellerRow.kontor_idempotency_key },
        order: [["id", "ASC"]],
      });
      basisKind = originalSellerRow.basis_kind || basisKind;
    }
    const isStructureShare = basisKind === "structure_share";

    // Walk the chain upward, same traversal the existing commission engine
    // uses: seller first, then each UserReferrals parent, up to 5 levels.
    // The seller level is the exact record Kontor referenced. Every level
    // above is booked against its broker record when it has one, otherwise
    // against its affiliate record. Rows for an affiliate level keep
    // broker_id null, same as the in-house landing_page flow, and the
    // response names it by affiliate_id instead.
    const activeLevels = [];
    let currentUserId = originalRows ? null : seller.user_id;
    if (originalRows) {
      // originalRows is ordered by id ASC and a booking always inserts its
      // seller row first, so index 0 is the seller (same as the reverse call).
      for (const row of originalRows) {
        let levelAffiliateId = null;
        if (!row.broker_id && db.Affiliates) {
          const levelAffiliate = await db.Affiliates.findOne({ where: { user_id: row.user_id } });
          levelAffiliateId = levelAffiliate ? levelAffiliate.id : null;
        }
        activeLevels.push({ id: row.broker_id, affiliate_id: levelAffiliateId, user_id: row.user_id });
      }
    }
    while (currentUserId && activeLevels.length < BROKER_LEVELS) {
      let levelBrokerId = null;
      let levelAffiliateId = null;
      if (activeLevels.length === 0) {
        if (isAffiliateSeller) levelAffiliateId = seller.id;
        else levelBrokerId = seller.id;
      } else {
        const levelBroker = await db.Brokers.findOne({ where: { user_id: currentUserId } });
        if (levelBroker) {
          levelBrokerId = levelBroker.id;
        } else if (db.Affiliates) {
          const levelAffiliate = await db.Affiliates.findOne({ where: { user_id: currentUserId } });
          levelAffiliateId = levelAffiliate ? levelAffiliate.id : null;
        }
      }
      activeLevels.push({ id: levelBrokerId, affiliate_id: levelAffiliateId, user_id: currentUserId });

      const ref = await db.UserReferrals.findOne({ where: { user_id: currentUserId } });
      currentUserId = ref?.parent_user_id || null;
    }

    let activeBase;
    if (originalRows) {
      activeBase = originalRows.map((row) => Number(row.commission_percent) || 0);
    } else if (isStructureShare) {
      // Fixed table, not the admin-configured one — the seller is always 0%
      // here regardless of order type, and a missing level's percentage is
      // simply dropped rather than rolled up to the seller.
      activeBase = STRUCTURE_SHARE_PERCENTAGES.slice(0, activeLevels.length);
    } else {
      const serviceType = ORDER_TYPE_TO_SERVICE_TYPE[orderType];
      // Same table choice as the in-house capture-order: an affiliate's own
      // order is split with the affiliate commission table, every other
      // order with the broker one.
      const CommissionTable = isAffiliateSeller ? db.AdminVariableAffiliateCommission : db.AdminVariableBrokerCommission;
      let basePercentages = [50, 20, 15, 10, 5];
      if (serviceType) {
        await CommissionTable.sync();
        const commissionRecords = await CommissionTable.findAll({
          where: { service_type: serviceType },
          order: [["level", "ASC"]],
        });
        if (commissionRecords.length) {
          basePercentages = commissionRecords.map((r) => r.percentage || 0);
        }
      }
      while (basePercentages.length < BROKER_LEVELS) basePercentages.push(0);

      activeBase = basePercentages.slice(0, activeLevels.length);
      const totalBase = activeBase.reduce((a, b) => a + b, 0);
      const remaining = 100 - totalBase;
      activeBase[0] += remaining; // remainder goes to the seller, same as the existing engine
    }

    const tree = activeLevels.map((b) => b.id).join("->");
    const noteData = {
      entry_id: entry_id ?? null,
      // Kept so the commission history labels a partial credit as a
      // reversal of its original order (kontorReversalLabel.js).
      corrects_entry_id: corrects_entry_id ?? null,
      orderType,
      order,
      product,
      amounts,
      commission,
      event: event ?? null,
    };
    const notes = JSON.stringify(noteData);
    const occurredAtDate = occurred_at ? new Date(occurred_at) : new Date();

    const rowsToInsert = [];
    const distribution = [];

    // QK-16: non-seller levels are floored to the cent, the seller absorbs
    // the remainder, so the booked total always reconciles to base exactly
    // (never overpays by a stray cent the way independently-rounded levels
    // can). structure_share pins the seller to 0 instead of a remainder.
    const commissionAmounts = splitCommissionByPercent(base, activeBase, {
      sellerFixedAmount: isStructureShare ? 0 : null,
    });

    for (let i = 0; i < activeLevels.length; i++) {
      const currentBroker = activeLevels[i];
      const commissionPercent = parseFloat(activeBase[i].toFixed(2));
      // base can legitimately be 0 (a deal with no profit) or negative (a
      // correction/refund, sent as a new entry with corrects_entry_id set)
      // — the same math applies either way, no special-casing needed.
      const commissionAmount = commissionAmounts[i];
      const isSeller = i === 0;

      distribution.push({
        level: i + 1,
        broker_id: currentBroker.id,
        affiliate_id: currentBroker.affiliate_id,
        user_id: currentBroker.user_id,
        commission_percent: commissionPercent,
        commission_amount: commissionAmount,
        is_seller: isSeller,
        basis_kind: basisKind,
      });

      rowsToInsert.push({
        broker_id: currentBroker.id,
        user_id: currentBroker.user_id,
        // order_id is a legacy NOT NULL int(11) from the pre-existing order
        // flow, unrelated to Kontor's own identifiers — 0 is a deliberate
        // "not applicable" sentinel; kontor_idempotency_key is the real key.
        order_id: 0,
        order_type: orderType,
        // A storage record is a paid storage bill, not a product line.
        product_type: orderType === "storage" ? "storage" : "product",
        source: "kontor",
        basis_kind: basisKind,
        kontor_idempotency_key: String(idempotency_key),
        kontor_entry_id: isSeller ? (entry_id ? String(entry_id) : null) : null, // unique index — only the seller row carries it
        occurred_at: isNaN(occurredAtDate.getTime()) ? new Date() : occurredAtDate,
        order_amount: centsToAmount(amounts.net_cents) ?? base,
        profit_amount: base,
        commission_percent: commissionPercent,
        commission_amount: commissionAmount,
        tree,
        is_seller: isSeller,
        // Hartmann & Benz only releases a transaction to us after shipment
        // and the 14-day statutory withdrawal period, so by the time Kontor
        // pushes it here it's already final — true for corrections too.
        is_payment_done: true,
        selected_payment_method: 1,
        choose_payment_option: 1,
        notes,
      });
    }

    // All level rows and the seller's running total in one transaction: a
    // concurrent duplicate entry_id (which slips past the pre-check above)
    // rolls the whole booking back instead of leaving upline rows behind.
    const sellerRowData = rowsToInsert[0];
    const SellerTable = isAffiliateSeller ? db.Affiliates : db.Brokers;
    const referenceRow = await bookRowsAtomically(rowsToInsert, idempotency_key, async (transaction) => {
      if (!sellerRowData) return;
      await SellerTable.increment(
        { total_commission_amount: sellerRowData.commission_amount },
        { where: { id: seller.id }, transaction }
      );
    });

    if (!referenceRow) {
      console.error(`[Kontor] capture-order rolled back for idempotency_key=${idempotency_key}, entry_id=${entry_id}: entry_id already booked.`);
      return kontorError(res, 409, "ALREADY_EXISTS", `entry_id ${entry_id} is already booked under a different idempotency_key. Nothing was booked.`);
    }

    return res.status(200).json({
      success: true,
      reference: toReference(referenceRow.id),
      distribution,
    });
  } catch (error) {
    console.error("[Kontor] Error in CaptureKontorOrder:", error);
    return kontorError(res, 500, "INTERNAL_ERROR", "Internal server error");
  }
};

module.exports = CaptureKontorOrder;
