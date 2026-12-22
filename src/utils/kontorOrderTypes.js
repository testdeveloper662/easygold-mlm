// Kontor order types where Kontor itself bills and collects the money:
// package subscriptions and paid storage bills (storage = one record per line
// of a paid storage bill or storage service fee, base already computed by
// Kontor: 50% of a fee line's net, 100% of a markup line's net).
//
// The selling broker never holds any of that money, so every level of the
// booking, the seller included, is paid out by the company. That means these
// rows:
//   - count in the B2B_DASHBOARD wallet (seller row included), and
//   - never count as "direct commission" the seller already kept.
// Same treatment the gold-like order types already get.
const COMPANY_BILLED_KONTOR_TYPES = ["subscription", "storage"];

module.exports = { COMPANY_BILLED_KONTOR_TYPES };
