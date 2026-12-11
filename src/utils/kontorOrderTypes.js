// Kontor order types where Kontor itself bills and collects the money:
// package subscriptions and paid storage bills (storage = one record per paid
// storage bill, base already 50% of the net fee + 100% of the net markup).
//
// The selling broker never holds any of that money, so every level of the
// booking, the seller included, is paid out by the company. That means these
// rows:
//   - count in the B2B_DASHBOARD wallet (seller row included), and
//   - never count as "direct commission" the seller already kept.
// Same treatment the gold-like order types already get.
const COMPANY_BILLED_KONTOR_TYPES = ["subscription", "storage"];

module.exports = { COMPANY_BILLED_KONTOR_TYPES };
