const { getOurDailyTotals } = require("../../utils/kontorReconciliationHelper");
const { kontorError } = require("../../utils/kontorErrorCodes");

const AMOUNT_TOLERANCE = 0.01;

// Kontor pushes their own computed daily totals here so we can compare them
// against ours. Nothing is persisted (no agreed storage shape yet) — this
// computes a live diff and returns it; the raw submission is logged for an
// audit trail in the meantime.
const PostKontorDailyReconciliation = async (req, res) => {
  try {
    const { date, brokers } = req.body;

    if (!date || !Array.isArray(brokers)) {
      return kontorError(res, 400, "VALIDATION_ERROR", "Missing required fields: date, brokers (array)");
    }

    const targetDate = new Date(date);
    if (isNaN(targetDate.getTime())) {
      return kontorError(res, 400, "VALIDATION_ERROR", "Invalid date. Use format YYYY-MM-DD.");
    }

    console.log(`[Kontor] Received daily reconciliation submission for ${date}:`, JSON.stringify(req.body));

    const ours = await getOurDailyTotals(targetDate);

    // broker_id and affiliate_id are independent counters (both can be 5),
    // so every lookup key is namespaced by what it is.
    const entryKey = (b) => (b.broker_id ? `broker:${b.broker_id}` : `user:${b.user_id}`);
    const ourByKey = {};
    ours.brokers.forEach((b) => {
      if (b.broker_id) ourByKey[`broker:${b.broker_id}`] = b;
      if (b.affiliate_id) ourByKey[`affiliate:${b.affiliate_id}`] = b;
      if (b.external_ref) ourByKey[`ref:${b.external_ref}`] = b;
      if (b.mlm_customer_number) ourByKey[`cust:${b.mlm_customer_number}`] = b;
    });

    // affiliate_id only ever matches an affiliate. Every other identifier
    // keeps the old lenient matching (one value tried as broker id,
    // external_ref and customer number), starting with the field it came in.
    const findOurs = (theirs) => {
      if (theirs.affiliate_id) return ourByKey[`affiliate:${theirs.affiliate_id}`] || null;
      const value = theirs.broker_id || theirs.external_ref || theirs.mlm_customer_number || theirs.partner;
      if (!value) return null;
      const order = theirs.broker_id
        ? ["broker", "ref", "cust"]
        : theirs.mlm_customer_number && !theirs.external_ref
          ? ["cust", "ref", "broker"]
          : ["ref", "cust", "broker"];
      for (const ns of order) {
        const hit = ourByKey[`${ns}:${value}`];
        if (hit) return hit;
      }
      return null;
    };

    const matchedKeys = new Set();
    const comparison = brokers.map((theirs) => {
      const key = theirs.affiliate_id || theirs.broker_id || theirs.external_ref || theirs.mlm_customer_number || theirs.partner;
      const ourEntry = findOurs(theirs);
      if (ourEntry) matchedKeys.add(entryKey(ourEntry));

      const theirAmount = Number(theirs.total_commission_amount) || 0;
      const ourAmount = ourEntry?.total_commission_amount || 0;
      const amountMatches = Math.abs(theirAmount - ourAmount) < AMOUNT_TOLERANCE;
      const countMatches = ourEntry
        ? Number(theirs.order_count) === ourEntry.order_count
        : Number(theirs.order_count) === 0;

      return {
        partner: key || null,
        match: Boolean(ourEntry) && amountMatches && countMatches,
        theirs: {
          order_count: theirs.order_count ?? null,
          total_commission_amount: theirs.total_commission_amount ?? null,
        },
        ours: ourEntry
          ? { order_count: ourEntry.order_count, total_commission_amount: ourEntry.total_commission_amount }
          : { order_count: 0, total_commission_amount: 0 },
      };
    });

    // Brokers we have totals for that weren't present in their submission at all.
    const missingFromTheirSubmission = ours.brokers
      .filter((b) => !matchedKeys.has(entryKey(b)))
      .map((b) => ({
        partner: b.broker_id || b.affiliate_id || null,
        account_type: b.account_type,
        broker_id: b.broker_id,
        affiliate_id: b.affiliate_id,
        external_ref: b.external_ref,
        ours: { order_count: b.order_count, total_commission_amount: b.total_commission_amount },
      }));

    const allMatch = comparison.every((c) => c.match) && missingFromTheirSubmission.length === 0;

    return res.status(200).json({
      success: true,
      date: ours.date,
      all_match: allMatch,
      comparison,
      missing_from_submission: missingFromTheirSubmission,
      our_totals: ours.totals,
    });
  } catch (error) {
    console.error("[Kontor] Error in PostKontorDailyReconciliation:", error);
    return kontorError(res, 500, "INTERNAL_ERROR", "Internal server error");
  }
};

module.exports = PostKontorDailyReconciliation;
