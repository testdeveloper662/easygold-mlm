const db = require("../models");

// Mirrors 029/030 (brokers) so account_type: "affiliate" registrations from
// Kontor can be branched into the affiliates table instead of brokers.
async function migrateAddKontorFieldsToAffiliates() {
  try {
    await db.sequelize.query("SET SESSION sql_mode = '';");

    const addColumnIfMissing = async (column, ddl) => {
      const [columns] = await db.sequelize.query(
        `SHOW COLUMNS FROM \`affiliates\` LIKE '${column}';`
      );
      if (columns.length === 0) {
        console.log(`Adding ${column} column to affiliates table...`);
        await db.sequelize.query(ddl);
        console.log(`✅ ${column} column added to affiliates table successfully.`);
      } else {
        console.log(`ℹ️ ${column} column already exists in affiliates table.`);
      }
    };

    await addColumnIfMissing(
      "source",
      "ALTER TABLE `affiliates` ADD COLUMN `source` VARCHAR(50) NULL DEFAULT NULL AFTER `veriff_session_id`;"
    );
    await addColumnIfMissing(
      "external_ref",
      "ALTER TABLE `affiliates` ADD COLUMN `external_ref` VARCHAR(255) NULL DEFAULT NULL AFTER `source`;"
    );
    await addColumnIfMissing(
      "kontor_status",
      "ALTER TABLE `affiliates` ADD COLUMN `kontor_status` VARCHAR(50) NULL DEFAULT NULL AFTER `external_ref`;"
    );
    await addColumnIfMissing(
      "mlm_customer_number",
      "ALTER TABLE `affiliates` ADD COLUMN `mlm_customer_number` VARCHAR(50) NULL DEFAULT NULL AFTER `kontor_status`;"
    );

    const addUniqueIndexIfMissing = async (indexName, column) => {
      const [indexRows] = await db.sequelize.query(
        `SHOW INDEX FROM \`affiliates\` WHERE Key_name = '${indexName}';`
      );
      if (indexRows.length === 0) {
        console.log(`Adding unique index on affiliates.${column}...`);
        await db.sequelize.query(
          `ALTER TABLE \`affiliates\` ADD UNIQUE INDEX \`${indexName}\` (\`${column}\`);`
        );
        console.log(`✅ Unique index on ${column} added successfully.`);
      } else {
        console.log(`ℹ️ Unique index on ${column} already exists.`);
      }
    };

    // Both only need to be unique among non-NULL values — MySQL allows
    // unlimited NULLs through a UNIQUE index, so non-Kontor affiliate rows
    // (which leave these NULL) are unaffected.
    await addUniqueIndexIfMissing("affiliates_external_ref_unique", "external_ref");
    await addUniqueIndexIfMissing("affiliates_mlm_customer_number_unique", "mlm_customer_number");
  } catch (error) {
    console.error("❌ Error running migration for Kontor fields on affiliates:", error);
    throw error;
  }
}

module.exports = migrateAddKontorFieldsToAffiliates;
