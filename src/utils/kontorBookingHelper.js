const db = require("../models");

const toReference = (id) => `MLM-TX-${String(id).padStart(6, "0")}`;

// The booking (any level row) that already carries this Kontor entry_id, if
// any. Only seller rows carry kontor_entry_id (unique index).
const findBookingByEntryId = async (entryId) => {
  if (!entryId) return null;
  return db.BrokerCommissionHistory.findOne({ where: { kontor_entry_id: String(entryId) } });
};

const toCents2 = (value) => Math.round(Number(value || 0) * 100) / 100;

// The per-level distribution of an already-booked capture-order, rebuilt from
// its stored rows, so a resent record answers with the same figures as the
// first call (Kontor may never have received that first answer). Same shape
// as the distribution captureOrder.js builds; a level without a broker record
// is named by its affiliate_id, looked up by user_id.
const buildDistributionFromBooking = async (idempotencyKey) => {
  const rows = await db.BrokerCommissionHistory.findAll({
    where: { kontor_idempotency_key: String(idempotencyKey) },
    order: [["id", "ASC"]],
  });
  const distribution = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    let affiliateId = null;
    if (!row.broker_id && row.user_id && db.Affiliates) {
      const affiliate = await db.Affiliates.findOne({ where: { user_id: row.user_id } });
      affiliateId = affiliate ? affiliate.id : null;
    }
    distribution.push({
      level: i + 1,
      broker_id: row.broker_id || null,
      affiliate_id: affiliateId,
      user_id: row.user_id,
      commission_percent: toCents2(row.commission_percent),
      commission_amount: toCents2(row.commission_amount),
      is_seller: Boolean(row.is_seller),
      basis_kind: row.basis_kind,
    });
  }
  return distribution;
};

class EntryIdConflictError extends Error {}

// Books every level row of one Kontor booking (capture-order or reverse) as
// one unit. If the seller row is skipped by the kontor_entry_id unique index
// (an entry_id that's already booked, e.g. a concurrent duplicate), the whole
// transaction rolls back, so no upline row and no seller total is ever left
// behind without its seller row. Returns the seller row, or null on conflict.
//
// applySellerTotal(transaction) updates the seller's running total inside the
// same transaction.
const bookRowsAtomically = async (rows, idempotencyKey, applySellerTotal) => {
  try {
    return await db.sequelize.transaction(async (transaction) => {
      await db.BrokerCommissionHistory.bulkCreate(rows, { ignoreDuplicates: true, transaction });
      // Re-fetch rather than trust bulkCreate's returned instances: MySQL's
      // auto-increment counter still advances for a row ignoreDuplicates
      // skips, so ids can't be back-filled reliably across the batch.
      const sellerRow = await db.BrokerCommissionHistory.findOne({
        where: { kontor_idempotency_key: String(idempotencyKey), is_seller: true },
        transaction,
      });
      if (!sellerRow) throw new EntryIdConflictError();
      if (applySellerTotal) await applySellerTotal(transaction);
      return sellerRow;
    });
  } catch (error) {
    if (error instanceof EntryIdConflictError) return null;
    throw error;
  }
};

module.exports = { toReference, findBookingByEntryId, buildDistributionFromBooking, bookRowsAtomically };
