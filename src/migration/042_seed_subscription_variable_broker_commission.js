const db = require("../models");

// Kontor sends package subscriptions as orderType "subscription". Until now
// admin_variable_broker_commission had no "Subscription" row, so
// capture-order fell back to the hard-coded default split. This seeds a
// dedicated row with that same split (50/20/15/10/5): the booked amounts do
// not change, but subscription now has its own setting that an admin can
// change on the Commission Setup page.
//
// If any Subscription level already exists (an admin saved a split before
// this ran), nothing is inserted, so a saved split is never overwritten or
// mixed with seeded levels.
const SERVICE_TYPE = "Subscription";
const DEFAULT_SPLIT = [50, 20, 15, 10, 5];

async function migrateSeedSubscriptionVariableBrokerCommission() {
  try {
    await db.AdminVariableBrokerCommission.sync();

    const existingCount = await db.AdminVariableBrokerCommission.count({
      where: { service_type: SERVICE_TYPE },
    });
    if (existingCount > 0) {
      console.log(`ℹ️ ${SERVICE_TYPE} variable broker commission already has ${existingCount} level(s), no change needed.`);
      return;
    }

    await db.AdminVariableBrokerCommission.bulkCreate(
      DEFAULT_SPLIT.map((percentage, index) => ({
        level: index + 1,
        service_type: SERVICE_TYPE,
        percentage,
      }))
    );
    console.log(`✅ Seeded ${SERVICE_TYPE} variable broker commission: ${DEFAULT_SPLIT.join("/")}.`);
  } catch (error) {
    console.error(`❌ Error seeding ${SERVICE_TYPE} variable broker commission:`, error);
    throw error;
  }
}

module.exports = migrateSeedSubscriptionVariableBrokerCommission;
