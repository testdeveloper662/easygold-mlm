const db = require("../models");
const { Op } = require("sequelize");

// Shared by the GET (our totals) and POST (compare against Kontor's
// submitted totals) reconciliation endpoints so both read from one place.
const getOurDailyTotals = async (targetDate) => {
  // UTC boundaries, not local server time — an ISO date string like
  // "2026-10-18" parses as UTC midnight, and setHours() (local) would shift
  // that to a different calendar day on any non-UTC server (confirmed: it
  // did, on this IST server). "date" means the UTC calendar day throughout.
  const startOfDay = new Date(targetDate);
  startOfDay.setUTCHours(0, 0, 0, 0);
  const endOfDay = new Date(targetDate);
  endOfDay.setUTCHours(23, 59, 59, 999);

  // Grouped by basis_kind too (QK-14), so commission, manual_share and
  // structure_share can be reported as their own counts/totals instead of
  // one blended number. manual_share only ever holds amounts an admin typed
  // by hand on Kontor's side; regular records (orders, subscriptions,
  // storage) are "commission".
  const rows = await db.BrokerCommissionHistory.findAll({
    where: {
      // occurred_at (when the event happened on Kontor's side) rather than
      // createdAt (when we processed it) — matches how Kontor computes
      // their own daily totals for comparison.
      occurred_at: { [Op.between]: [startOfDay, endOfDay] },
      is_deleted: false,
      source: "kontor",
    },
    // user_id too: an affiliate's rows carry broker_id null (captureOrder.js
    // books affiliate levels against the user only), so without it every
    // affiliate would collapse into one anonymous entry.
    attributes: [
      "broker_id",
      "user_id",
      "basis_kind",
      [db.sequelize.fn("COUNT", db.sequelize.col("broker_commission_histories.id")), "row_count"],
      [db.sequelize.fn("SUM", db.sequelize.col("order_amount")), "total_order_amount"],
      [db.sequelize.fn("SUM", db.sequelize.col("commission_amount")), "total_commission_amount"],
      // Seller-only figures: Kontor stores only the seller of a record, so
      // these count each record once (the seller row) instead of once per
      // level. Each row is rounded to cents before summing because the
      // amount columns are FLOAT; reversals/credits are negative rows and
      // net out the same way as everywhere else.
      [db.sequelize.literal("SUM(CASE WHEN is_seller = 1 THEN 1 ELSE 0 END)"), "seller_row_count"],
      [db.sequelize.literal("SUM(CASE WHEN is_seller = 1 THEN ROUND(order_amount * 100) ELSE 0 END)"), "seller_net_cents"],
      [db.sequelize.literal("SUM(CASE WHEN is_seller = 1 THEN ROUND(profit_amount * 100) ELSE 0 END)"), "seller_basis_cents"],
    ],
    group: ["broker_id", "user_id", "basis_kind"],
    raw: true,
  });

  const brokerIds = [...new Set(rows.map((r) => r.broker_id).filter(Boolean))];
  const brokers = brokerIds.length
    ? await db.Brokers.findAll({
        where: { id: { [Op.in]: brokerIds } },
        attributes: ["id", "external_ref", "mlm_customer_number"],
      })
    : [];
  const brokerMap = {};
  brokers.forEach((b) => { brokerMap[b.id] = b; });

  // Rows without broker_id belong to an affiliate: resolve it by user_id.
  // A Kontor-sourced affiliate record wins if a user somehow has several.
  const affiliateUserIds = [...new Set(rows.filter((r) => !r.broker_id && r.user_id).map((r) => r.user_id))];
  const affiliates = affiliateUserIds.length && db.Affiliates
    ? await db.Affiliates.findAll({
        where: { user_id: { [Op.in]: affiliateUserIds } },
        attributes: ["id", "user_id", "source", "external_ref", "mlm_customer_number"],
      })
    : [];
  const affiliateByUserId = {};
  affiliates.forEach((a) => {
    const current = affiliateByUserId[a.user_id];
    if (!current || (current.source !== "kontor" && a.source === "kontor")) affiliateByUserId[a.user_id] = a;
  });

  const byBroker = {};
  rows.forEach((r) => {
    const key = r.broker_id ? `broker:${r.broker_id}` : `user:${r.user_id}`;
    if (!byBroker[key]) {
      const broker = r.broker_id ? brokerMap[r.broker_id] : null;
      const affiliate = r.broker_id ? null : affiliateByUserId[r.user_id];
      const record = broker || affiliate;
      byBroker[key] = {
        account_type: r.broker_id ? "broker" : affiliate ? "affiliate" : null,
        broker_id: r.broker_id || null,
        affiliate_id: affiliate?.id || null,
        user_id: r.user_id || null,
        external_ref: record?.external_ref || null,
        mlm_customer_number: record?.mlm_customer_number || null,
        order_count: 0,
        total_order_amount: 0,
        total_commission_amount: 0,
        commission_count: 0,
        commission_cents: 0,
        manual_share_count: 0,
        manual_share_cents: 0,
        structure_share_count: 0,
        structure_share_cents: 0,
        seller_order_count: 0,
        seller_net_cents: 0,
        seller_basis_cents: 0,
      };
    }

    const entry = byBroker[key];
    entry.seller_order_count += Number(r.seller_row_count) || 0;
    entry.seller_net_cents += Number(r.seller_net_cents) || 0;
    entry.seller_basis_cents += Number(r.seller_basis_cents) || 0;
    const rowCount = Number(r.row_count) || 0;
    const orderAmount = Number(r.total_order_amount) || 0;
    const commissionAmount = Number(r.total_commission_amount) || 0;
    const commissionCents = Math.round(commissionAmount * 100);

    entry.order_count += rowCount;
    entry.total_order_amount += orderAmount;
    entry.total_commission_amount += commissionAmount;

    if (r.basis_kind === "structure_share") {
      entry.structure_share_count += rowCount;
      entry.structure_share_cents += commissionCents;
    } else if (r.basis_kind === "manual_share") {
      entry.manual_share_count += rowCount;
      entry.manual_share_cents += commissionCents;
    } else {
      entry.commission_count += rowCount;
      entry.commission_cents += commissionCents;
    }
  });

  const brokerTotals = Object.values(byBroker).map((b) => ({
    ...b,
    total_order_amount: Math.round(b.total_order_amount * 100) / 100,
    total_commission_amount: Math.round(b.total_commission_amount * 100) / 100,
  }));

  const totals = brokerTotals.reduce(
    (acc, b) => {
      acc.order_count += b.order_count;
      acc.total_order_amount += b.total_order_amount;
      acc.total_commission_amount += b.total_commission_amount;
      acc.commission_count += b.commission_count;
      acc.commission_cents += b.commission_cents;
      acc.manual_share_count += b.manual_share_count;
      acc.manual_share_cents += b.manual_share_cents;
      acc.structure_share_count += b.structure_share_count;
      acc.structure_share_cents += b.structure_share_cents;
      acc.seller_order_count += b.seller_order_count;
      acc.seller_net_cents += b.seller_net_cents;
      acc.seller_basis_cents += b.seller_basis_cents;
      return acc;
    },
    {
      order_count: 0,
      total_order_amount: 0,
      total_commission_amount: 0,
      commission_count: 0,
      commission_cents: 0,
      manual_share_count: 0,
      manual_share_cents: 0,
      structure_share_count: 0,
      structure_share_cents: 0,
      seller_order_count: 0,
      seller_net_cents: 0,
      seller_basis_cents: 0,
    }
  );
  totals.total_order_amount = Math.round(totals.total_order_amount * 100) / 100;
  totals.total_commission_amount = Math.round(totals.total_commission_amount * 100) / 100;

  return { date: startOfDay.toISOString().slice(0, 10), brokers: brokerTotals, totals };
};

module.exports = { getOurDailyTotals };
