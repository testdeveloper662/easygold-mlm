const db = require("../models");

// brokers.kontor_status / brokers.mlm_customer_number were created at
// VARCHAR(20) by migrations 029/030, which was too tight. Widens both to
// VARCHAR(50) on brokers, and as a safety net on affiliates too in case
// migration 040 already ran against some environment before it was
// widened to VARCHAR(50) there directly.
async function migrateWidenKontorStatusAndMlmCustomerNumber() {
  try {
    await db.sequelize.query("SET SESSION sql_mode = '';");

    const widenColumnIfNeeded = async (table, column, newLength) => {
      const [rows] = await db.sequelize.query(
        `SELECT CHARACTER_MAXIMUM_LENGTH FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND COLUMN_NAME = '${column}';`
      );
      if (rows.length === 0) {
        console.log(`ℹ️ ${table}.${column} does not exist, skipping.`);
        return;
      }
      const currentLength = Number(rows[0].CHARACTER_MAXIMUM_LENGTH);
      if (currentLength >= newLength) {
        console.log(`ℹ️ ${table}.${column} is already VARCHAR(${currentLength}), no change needed.`);
        return;
      }
      console.log(`Widening ${table}.${column} from VARCHAR(${currentLength}) to VARCHAR(${newLength})...`);
      await db.sequelize.query(
        `ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` VARCHAR(${newLength}) NULL DEFAULT NULL;`
      );
      console.log(`✅ ${table}.${column} widened to VARCHAR(${newLength}) successfully.`);
    };

    await widenColumnIfNeeded("brokers", "kontor_status", 50);
    await widenColumnIfNeeded("brokers", "mlm_customer_number", 50);
    await widenColumnIfNeeded("affiliates", "kontor_status", 50);
    await widenColumnIfNeeded("affiliates", "mlm_customer_number", 50);
  } catch (error) {
    console.error("❌ Error running migration to widen kontor_status/mlm_customer_number:", error);
    throw error;
  }
}

module.exports = migrateWidenKontorStatusAndMlmCustomerNumber;
