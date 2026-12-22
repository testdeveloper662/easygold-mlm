const db = require("../models");

// Same default split captureOrder.js falls back to when no admin-configured
// percentages exist for the order's service_type. QK-INV-2 is a pre-order
// estimate (Kontor doesn't know the order type yet at checkout), so the
// default table is the right one to quote against.
const DEFAULT_PERCENTAGES = [50, 20, 15, 10, 5];
const MAX_LEVELS_ABOVE = DEFAULT_PERCENTAGES.length - 1; // 4

// How many levels exist above this user, and the combined commission
// percentage they represent (0 / 20 / 35 / 45 / 50%) — what a contract
// partner (QK-18) needs to bill the customer correctly at checkout, without
// ever seeing the chain itself. Works the same for a broker or an affiliate
// (both are keyed by user_id).
//
// Counted exactly like captureOrder.js walks the chain: every UserReferrals
// parent is a paid level, whether that parent is a broker or an affiliate.
// (This used to stop at the first non-broker parent, so an affiliate in the
// upline made the quote lower than what capture-order actually books.)
const getUplineLevelsAndRate = async (userId) => {
  let currentUserId = userId;
  let levelsAbove = 0;

  while (levelsAbove < MAX_LEVELS_ABOVE) {
    const ref = await db.UserReferrals.findOne({ where: { user_id: currentUserId } });
    const parentUserId = ref?.parent_user_id || null;
    if (!parentUserId) break;

    levelsAbove += 1;
    currentUserId = parentUserId;
  }

  const combinedRatePercent = DEFAULT_PERCENTAGES.slice(1, 1 + levelsAbove).reduce((a, b) => a + b, 0);

  return { levels_above: levelsAbove, combined_rate_percent: combinedRatePercent };
};

module.exports = { getUplineLevelsAndRate };
