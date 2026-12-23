const db = require("../../models");
const { kontorError } = require("../../utils/kontorErrorCodes");
const { splitCommissionByPercent } = require("../../utils/kontorCommissionRounding");
const { toReference, findBookingByEntryId, bookRowsAtomically } = require("../../utils/kontorBookingHelper");

const centsToAmount = (cents) => (cents === undefined || cents === null ? null : Math.round(Number(cents)) / 100);

const parseReferenceId = (reference) => {
  const match = String(reference || "").match(/^MLM-TX-(\d+)$/);
  return match ? parseInt(match[1], 10) : null;
};

const ReverseKontorOrder = async (req, res) => {
  try {
    const {
      entry_id,
      corrects_entry_id,
      corrects_reference,
      event,
      occurred_at,
      amounts = {},
      commission = {},
    } = req.body;
    const idempotency_key = req.body.idempotency_key || req.headers["idempotency-key"];

    if (!idempotency_key || (!corrects_entry_id && !corrects_reference)) {
      return kontorError(res, 400, "VALIDATION_ERROR", "Missing required fields: idempotency_key, corrects_entry_id (or corrects_reference)");
    }

    // Dedupe the reversal itself — a retried call with the same
    // idempotency_key returns the existing reversal, doesn't double-book it.
    const existingReversal = await db.BrokerCommissionHistory.findOne({
      where: { kontor_idempotency_key: String(idempotency_key), is_seller: true },
    });
    if (existingReversal) {
      return res.status(200).json({
        success: true,
        reference: toReference(existingReversal.id),
        offset_against_payout: true,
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

    // Find the original seller row via corrects_entry_id (Kontor's ULID)
    // and/or corrects_reference (our own MLM-TX-<id> string), then use its
    // idempotency_key to pull every level of the original booking. When both
    // are sent they must name the same booking; a mismatch (or one of them
    // pointing nowhere) is rejected rather than silently picking one.
    let byEntryId = null;
    let byReference = null;
    if (corrects_entry_id) {
      byEntryId = await db.BrokerCommissionHistory.findOne({
        where: { kontor_entry_id: String(corrects_entry_id), is_seller: true },
      });
    }
    if (corrects_reference) {
      const originalId = parseReferenceId(corrects_reference);
      if (originalId) {
        byReference = await db.BrokerCommissionHistory.findOne({
          where: { id: originalId, is_seller: true },
        });
      }
    }
    if ((corrects_entry_id && !byEntryId) || (corrects_reference && !byReference)) {
      const missing = [corrects_entry_id && !byEntryId ? `corrects_entry_id ${corrects_entry_id}` : null, corrects_reference && !byReference ? `corrects_reference ${corrects_reference}` : null]
        .filter(Boolean)
        .join(" and ");
      return kontorError(res, 404, "NOT_FOUND", `No original booking found for ${missing}. Nothing was booked.`);
    }
    if (byEntryId && byReference && byEntryId.id !== byReference.id) {
      return kontorError(
        res,
        400,
        "VALIDATION_ERROR",
        `corrects_entry_id ${corrects_entry_id} (${toReference(byEntryId.id)}) and corrects_reference ${corrects_reference} point to different bookings. Nothing was booked.`
      );
    }
    const originalSellerRow = byEntryId || byReference;

    const originalRows = await db.BrokerCommissionHistory.findAll({
      where: { kontor_idempotency_key: originalSellerRow.kontor_idempotency_key },
      order: [["id", "ASC"]],
    });

    // The reversal carries its own commission.basis_net_cents (already
    // negative) — distribute that across the original tree using each
    // level's original commission_percent, rather than just negating the
    // original amounts. This also handles a partial reversal correctly.
    const reversalBase = commission.basis_net_cents !== undefined ? centsToAmount(commission.basis_net_cents) : null;
    const occurredAtDate = occurred_at ? new Date(occurred_at) : new Date();

    // The reversal itself carries no order/product payload — copy it
    // forward from the original booking so the commission history list and
    // order-detail page can show the real order reference and product
    // directly off this row, without a lookup at read time.
    let originalNoteData = {};
    try {
      originalNoteData = originalSellerRow.notes ? JSON.parse(originalSellerRow.notes) : {};
    } catch {
      originalNoteData = {};
    }

    const notes = JSON.stringify({
      source: "kontor",
      type: "reversal",
      corrects_entry_id: corrects_entry_id ?? null,
      corrects_reference: corrects_reference ?? null,
      event: event ?? null,
      amounts,
      commission,
      order: originalNoteData.order || null,
      product: originalNoteData.product || null,
    });

    // originalRows is ordered by id ASC, and captureOrder.js always inserts
    // the seller row first within a booking, so originalRows[0] is the
    // seller — same assumption splitCommissionByPercent makes (index 0).
    const originalIsStructureShare = originalSellerRow.basis_kind === "structure_share";
    const originalPercentages = originalRows.map((row) => row.commission_percent);
    // QK-16: same floor-the-non-seller-levels, seller-absorbs-the-remainder
    // rule as a normal booking, just mirrored for a negative base — a
    // reversal never claws back more than reversalBase itself.
    const reversalAmounts =
      reversalBase !== null
        ? splitCommissionByPercent(reversalBase, originalPercentages, {
            sellerFixedAmount: originalIsStructureShare ? 0 : null,
          })
        : null;

    const reversalRows = originalRows.map((row, index) => {
      const commissionAmount = reversalAmounts !== null ? reversalAmounts[index] : -row.commission_amount;

      return {
        broker_id: row.broker_id,
        user_id: row.user_id,
        order_id: 0,
        basis_kind: row.basis_kind,
        kontor_idempotency_key: String(idempotency_key),
        kontor_entry_id: row.is_seller ? (entry_id ? String(entry_id) : null) : null,
        occurred_at: isNaN(occurredAtDate.getTime()) ? new Date() : occurredAtDate,
        order_type: row.order_type,
        product_type: row.product_type,
        source: "kontor",
        order_amount: centsToAmount(amounts.net_cents) ?? -row.order_amount,
        profit_amount: reversalBase !== null ? reversalBase : -row.profit_amount,
        commission_percent: row.commission_percent,
        commission_amount: commissionAmount,
        tree: row.tree,
        is_seller: row.is_seller,
        is_payment_done: row.is_payment_done,
        selected_payment_method: row.selected_payment_method,
        choose_payment_option: row.choose_payment_option,
        notes,
      };
    });

    // All reversal rows and the seller's running total in one transaction: a
    // concurrent duplicate entry_id (which slips past the pre-check above)
    // rolls the whole reversal back instead of leaving upline rows behind.
    const sellerReversal = reversalRows.find((r) => r.is_seller);
    const referenceRow = await bookRowsAtomically(reversalRows, idempotency_key, async (transaction) => {
      if (sellerReversal?.broker_id) {
        await db.Brokers.increment(
          { total_commission_amount: sellerReversal.commission_amount },
          { where: { id: sellerReversal.broker_id }, transaction }
        );
      } else if (sellerReversal?.user_id && db.Affiliates) {
        // A Kontor seller row without broker_id is an affiliate's own booking
        // (see captureOrder.js), so the reversal comes off the affiliate's total.
        await db.Affiliates.increment(
          { total_commission_amount: sellerReversal.commission_amount },
          { where: { user_id: sellerReversal.user_id, source: "kontor" }, transaction }
        );
      }
    });

    if (!referenceRow) {
      console.error(`[Kontor] capture-order/reverse rolled back for idempotency_key=${idempotency_key}, entry_id=${entry_id}: entry_id already booked.`);
      return kontorError(res, 409, "ALREADY_EXISTS", `entry_id ${entry_id} is already booked under a different idempotency_key. Nothing was booked.`);
    }

    return res.status(200).json({
      success: true,
      reference: toReference(referenceRow.id),
      // Hartmann & Benz only releases a transaction to us after shipment and
      // the 14-day withdrawal period, so by the time a reversal reaches us
      // the original is always already payable/paid — this always offsets
      // a future payout rather than cancelling an unpaid booking outright.
      offset_against_payout: true,
    });
  } catch (error) {
    console.error("[Kontor] Error in ReverseKontorOrder:", error);
    return kontorError(res, 500, "INTERNAL_ERROR", "Internal server error");
  }
};

module.exports = ReverseKontorOrder;
