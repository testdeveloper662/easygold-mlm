const { Sequelize, sequelize } = require("../config/database");
const Users = require("./users");

const Affiliates = sequelize.define(
  "affiliates",
  {
    id: {
      type: Sequelize.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    logo: {
      type: Sequelize.STRING(255),
      allowNull: true,
    },
    profile_image: {
      type: Sequelize.STRING(255),
      allowNull: true,
    },
    user_id: {
      type: Sequelize.BIGINT.UNSIGNED,
      allowNull: false,
      references: {
        model: "6LWUP_users",
        key: "ID",
      },
      onDelete: "CASCADE",
    },
    parent_id: {
      type: Sequelize.INTEGER.UNSIGNED,
      allowNull: true,
    },
    referral_code: {
      type: Sequelize.STRING(50),
      unique: true,
      allowNull: true,
    },
    referred_by_code: {
      type: Sequelize.STRING(50),
      allowNull: true,
    },
    children_count: {
      type: Sequelize.INTEGER,
      defaultValue: 0,
    },
    total_commission_amount: {
      type: Sequelize.FLOAT,
      allowNull: false,
      defaultValue: 0,
      comment: "Total commission amount accumulated by affiliate",
    },
    veriff_session_id: {
      type: Sequelize.STRING(255),
      allowNull: true,
    },
    source: {
      type: Sequelize.STRING(50),
      allowNull: true,
      comment: "External origin of this affiliate, e.g. 'kontor'. Null for affiliates created via our own signup flow.",
    },
    external_ref: {
      type: Sequelize.STRING(255),
      allowNull: true,
      unique: true,
      comment: "Source system's own affiliate ID, used for idempotent creation/lookup.",
    },
    kontor_status: {
      type: Sequelize.STRING(50),
      allowNull: true,
      comment: "Raw status string as sent by Kontor (e.g. approved/activated/blocked/terminated). Separate from user_status so other account types aren't affected.",
    },
    mlm_customer_number: {
      type: Sequelize.STRING(50),
      allowNull: true,
      unique: true,
      comment: "Our own 'A-XXXXX' identifier, generated on creation and returned to Kontor — they store it and send it with every later call for this affiliate.",
    },
    // untermaklervertrag_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
    // maklervertrag_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
    // inc_partnership_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
    // llc_partnership_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
    // goldflex_partnership_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
    // hartmann_benz_gmbh_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
    // binding_loi_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
    // partner_tax_billing_doc: {
    //   type: Sequelize.TEXT("long"),
    //   allowNull: true,
    // },
  },
  {
    timestamps: true,
    tableName: "affiliates",
  }
);

Affiliates.belongsTo(Users, { foreignKey: "user_id", as: "user" });

module.exports = Affiliates;
