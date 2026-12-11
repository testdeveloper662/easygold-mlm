const db = require("../../models");
const { Op } = db.Sequelize;
const { roundToTwoDecimalPlaces } = require("../../utils/Helper");
const { parseNotes, getKontorStatus, resolveKontorOrderNumber } = require("../../utils/kontorReversalLabel");
const { COMPANY_BILLED_KONTOR_TYPES } = require("../../utils/kontorOrderTypes");

const MAX_LEVEL = 5;
const RECENT_ORDERS_LIMIT = 5;

/** Calculate broker level based on parent hierarchy */
const calculateBrokerLevel = (broker, allBrokers) => {
  if (!broker.parent_id) return 1;

  let level = 1;
  let currentParentId = broker.parent_id;
  const visited = new Set([broker.id]);

  while (currentParentId && level < MAX_LEVEL) {
    if (visited.has(currentParentId)) break;
    visited.add(currentParentId);

    const parent = allBrokers.find(b => b.id === currentParentId);
    if (!parent) break;

    level++;
    currentParentId = parent.parent_id;
  }

  return level;
};

const GetDashboardData = async (req, res) => {
  try {
    const { user } = req.user;
    const { filterType, from, to, viewUserId, type } = req.query;

    const page = parseInt(req.query.page || 1);
    const limit = 5;
    const offset = (page - 1) * limit;

    if (!user || !user.ID) {
      return res.status(400).json({
        success: false,
        message: "User information is missing from request",
      });
    }

    const targetUserId = (user.role === "SUPER_ADMIN" && viewUserId)
      ? parseInt(viewUserId)
      : user.ID;

    let startDate, endDate;
    const now = new Date();

    switch (filterType) {
      case "today":
        startDate = new Date(now);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;

      case "last_7_days":
        startDate = new Date();
        startDate.setDate(now.getDate() - 6); // including today
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;

      case "last_30_days":
        startDate = new Date();
        startDate.setDate(now.getDate() - 29);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;

      case "this_month":
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
        endDate.setHours(23, 59, 59, 999);
        break;

      case "last_month":
        startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now.getFullYear(), now.getMonth(), 0);
        endDate.setHours(23, 59, 59, 999);
        break;

      case "this_year":
        startDate = new Date(now.getFullYear(), 0, 1);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now.getFullYear(), 11, 31);
        endDate.setHours(23, 59, 59, 999);
        break;

      case "last_year":
        startDate = new Date(now.getFullYear() - 1, 0, 1);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now.getFullYear() - 1, 11, 31);
        endDate.setHours(23, 59, 59, 999);
        break;

      case "custom":
        if (!from || !to) {
          return res.status(400).json({ success: false, message: "Please provide from and to dates for custom filter" });
        }
        startDate = new Date(from);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(to);
        endDate.setHours(23, 59, 59, 999);
        break;

      default:
        // default: last 7 days
        startDate = new Date();
        startDate.setDate(now.getDate() - 6);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;
    }


    // Find current broker or affiliate node according to mode/type
    let currentBroker = null;
    if (type === "affiliate" && db.Affiliates) {
      currentBroker = await db.Affiliates.findOne({
        where: { user_id: targetUserId },
      });
    }

    if (!currentBroker) {
      currentBroker = await db.Brokers.findOne({
        where: { user_id: targetUserId },
      });
    }

    if (!currentBroker && db.Affiliates) {
      currentBroker = await db.Affiliates.findOne({
        where: { user_id: targetUserId },
      });
    }

    if (!currentBroker) {
      return res.status(404).json({
        success: false,
        message: "Broker or Affiliate record not found",
      });
    }

    // Fetch brokers and affiliates separately for network calculations
    const rawBrokers = await db.Brokers.findAll({
      include: [
        {
          model: db.Users,
          as: "user",
          attributes: ["ID", "user_email", "display_name"],
          where: {
            [Op.or]: [{ role_id: { [Op.notIn]: [4, 5] } }, { role_id: null }]
          },
          required: true,
        },
      ],
    });

    let rawAffiliates = [];
    if (db.Affiliates) {
      rawAffiliates = await db.Affiliates.findAll({
        where: {
          parent_id: { [Op.ne]: null },
        },
        include: [
          {
            model: db.Users,
            as: "user",
            attributes: ["ID", "user_email", "display_name", "user_status", "role_id"],
            where: {
              [Op.or]: [
                { role_id: { [Op.or]: [{ [Op.ne]: 2 }, { [Op.is]: null }] } },
                { role_id: 2, user_status: 0 }
              ]
            }
          },
        ],
      });
    }

    const allBrokers = [...rawBrokers, ...rawAffiliates];

    const GOLD_ORDER_TYPES = ["goldflex", "easygoldtoken", "primeinvest"];

    const findSubNodesWithLevel = (parentNode, list, isAffiliate = false) => {
      const result = [];
      if (!parentNode) return result;

      const parentId = parentNode.id || parentNode.dataValues?.id;
      const parentRefCode = (parentNode.referral_code || parentNode.dataValues?.referral_code || "").trim().toUpperCase();
      const parentUserId = parentNode.user_id || parentNode.dataValues?.user_id;

      const assignedUserIds = new Set();
      if (parentUserId) assignedUserIds.add(Number(parentUserId));

      let currentLevelNodes = list.filter((b) => {
        const bUserId = b.user_id || b.user?.ID;
        if (!bUserId || Number(bUserId) === Number(parentUserId)) return false;
        if (assignedUserIds.has(Number(bUserId))) return false;

        if (isAffiliate && (b.parent_id === null || b.parent_id === undefined || b.parent_id === "")) return false;

        const bRefCode = (b.referred_by_code || "").trim().toUpperCase();
        if (parentRefCode && bRefCode) {
          return bRefCode === parentRefCode;
        }

        if (b.parent_user_id && parentUserId && Number(b.parent_user_id) === Number(parentUserId)) {
          return true;
        }

        if (parentId && b.parent_id && Number(b.parent_id) === Number(parentId)) {
          return true;
        }

        return false;
      });

      for (let level = 1; level <= MAX_LEVEL; level++) {
        if (currentLevelNodes.length === 0) break;

        const nextLevelNodes = [];
        currentLevelNodes.forEach(child => {
          const bUserId = child.user_id || child.user?.ID;
          if (bUserId && assignedUserIds.has(Number(bUserId))) return;
          if (bUserId) assignedUserIds.add(Number(bUserId));
          
          result.push({ broker: child, level });

          const childRefCode = (child.referral_code || "").trim().toUpperCase();
          const childUserId = child.user_id || child.user?.ID;
          const childId = child.id;

          const childChildren = list.filter(item => {
            const itemUserId = item.user_id || item.user?.ID;
            if (!itemUserId || Number(itemUserId) === Number(childUserId)) return false;
            if (assignedUserIds.has(Number(itemUserId))) return false;

            if (isAffiliate && (item.parent_id === null || item.parent_id === undefined || item.parent_id === "")) return false;

            const itemRefCode = (item.referred_by_code || "").trim().toUpperCase();
            if (childRefCode && itemRefCode) {
              return itemRefCode === childRefCode;
            }

            if (item.parent_user_id && childUserId && Number(item.parent_user_id) === Number(childUserId)) {
              return true;
            }

            if (childId && item.parent_id && Number(item.parent_id) === Number(childId)) {
              return true;
            }

            return false;
          });
          
          nextLevelNodes.push(...childChildren);
        });

        currentLevelNodes = nextLevelNodes;
      }

      return result;
    };

    let currentBrokerRecord = await db.Brokers.findOne({ where: { user_id: targetUserId } });
    let currentAffiliateRecord = db.Affiliates ? await db.Affiliates.findOne({ where: { user_id: targetUserId } }) : null;
    let userReferralRecord = await db.UserReferrals.findOne({ where: { user_id: targetUserId } });

    const primaryReferralCode = userReferralRecord?.referral_code || currentBrokerRecord?.referral_code || currentAffiliateRecord?.referral_code || currentBroker?.referral_code;

    const subBrokersWithLevel = findSubNodesWithLevel(
      currentBrokerRecord || currentBroker,
      rawBrokers,
      false
    );
    const subAffiliatesWithLevel = findSubNodesWithLevel(
      currentAffiliateRecord || currentBroker,
      rawAffiliates,
      true
    );

    const isAffiliateMode = type === "affiliate";
    const activeSubNodes = isAffiliateMode ? subAffiliatesWithLevel : subBrokersWithLevel;
    const activeRawList = isAffiliateMode ? rawAffiliates : rawBrokers;
    const totalSubBrokers = subBrokersWithLevel.length;
    const totalSubAffiliates = subAffiliatesWithLevel.length;
    const hasAffiliateData = totalSubAffiliates > 0;

    let targetUserIds = [targetUserId];
    let targetBrokerIds = [currentBroker.id];

    if (isAffiliateMode) {
      if (user.role !== "AFFILIATE") {
        if (subAffiliatesWithLevel.length > 0) {
          targetUserIds = subAffiliatesWithLevel.map(item => item.broker.user_id);
          targetBrokerIds = subAffiliatesWithLevel.map(item => item.broker.id);
        } else {
          targetUserIds = [-1];
          targetBrokerIds = [-1];
        }
      } else {
        targetUserIds = [targetUserId, ...subAffiliatesWithLevel.map(item => item.broker.user_id)];
        targetBrokerIds = [currentBroker.id, ...subAffiliatesWithLevel.map(item => item.broker.id)];
      }
    }

    const whereClause = {
      user_id: { [Op.in]: targetUserIds },
      is_deleted: false,
      [Op.or]: [
        // 👉 Seller Logic
        {
          is_seller: true,
          [Op.or]: [
            {
              selected_payment_method: [1, 3, 4, 5],
              choose_payment_option: [1, 2],
              is_payment_declined: false,
              order_type: {
                [Op.notIn]: [
                  ...GOLD_ORDER_TYPES,
                  "gold_purchase_sell_orders",
                  "gold_purchase",
                  "goldprice_fixing",
                  "dealer_purchasing",
                  "dealer_purchasing_diamond",
                  ...COMPANY_BILLED_KONTOR_TYPES
                ]
              },
            },
          ],
        },
      ],
    };

    // Get current month for filtering
    const currentDate = new Date();
    const currentYear = currentDate.getFullYear();
    const currentMonth = String(currentDate.getMonth() + 1).padStart(2, '0');
    const currentMonthStr = `${currentYear}-${currentMonth}`;

    // Start and end of current month for filtering
    const startOfMonth = new Date(currentYear, currentDate.getMonth(), 1);
    startOfMonth.setHours(0, 0, 0, 0);
    const endOfMonth = new Date(currentYear, currentDate.getMonth() + 1, 0);
    endOfMonth.setHours(23, 59, 59, 999);

    const allCommissionWhereClause = {
      user_id: { [Op.in]: targetUserIds },
      is_deleted: false,
      [Op.or]: [
        // 👉 Seller Logic
        {
          is_seller: true,
          [Op.or]: [
            {
              selected_payment_method: [1, 2, 3, 4, 5],
              choose_payment_option: [1, 2, 3, 4],
              is_payment_declined: false,
              order_type: {
                [Op.notIn]: [
                  "gold_purchase_sell_orders",
                  "gold_purchase",
                  "goldprice_fixing",
                  "dealer_purchasing",
                  "dealer_purchasing_diamond",
                  "goldflex",
                  "easygoldtoken",
                  "primeinvest",
                  ...COMPANY_BILLED_KONTOR_TYPES,
                ],
              },
            },
            {
              order_type: {
                [Op.in]: [
                  "gold_purchase_sell_orders",
                  "gold_purchase",
                  "goldprice_fixing",
                  "dealer_purchasing",
                  "dealer_purchasing_diamond",
                  "goldflex",
                  "easygoldtoken",
                  "primeinvest",
                  ...COMPANY_BILLED_KONTOR_TYPES,
                ],
              },
              is_payment_done: true,
            }
          ],
        },

        // 👉 Non-Seller Logic
        {
          is_seller: false,
          [Op.or]: [
            {
              is_payment_done: true,
            },
          ],
        },
      ],
    };

    // captureOrder.js computes is_payment_done correctly at capture time
    // (EU/non-EU + payment method/option for seller rows, always-true for the
    // admin-exempt order types, admin-confirmed for everything else) — so it's
    // the single source of truth here: only show records that are paid out.
    // (Existing historical rows were backfilled via
    // src/migration/backfill_is_payment_done.js before this filter went live.)
    const recentOrdersWhereClause = {
      user_id: { [Op.in]: targetUserIds },
      is_deleted: false,
      is_payment_done: true,
      createdAt: {
        [Op.between]: [startDate, endDate],
      },
    };

    const recentOrdersResult =
      await db.BrokerCommissionHistory.findAndCountAll({
        where: recentOrdersWhereClause,
        attributes: [
          "id",
          "order_id",
          "order_type",
          "order_amount",
          "commission_type",
          "commission_amount",
          "is_seller",
          "is_payment_done",
          "choose_payment_option",
          "selected_payment_method",
          "createdAt",
          "order_type",
          "notes",
          "source",
        ],
        order: [["createdAt", "DESC"]],
        limit,
        offset,
        raw: true,
      });

    const totalRecentOrders = recentOrdersResult.count;


    const currentMonthWhereClause = {
      ...allCommissionWhereClause,
      createdAt: {
        [db.Sequelize.Op.between]: [startOfMonth, endOfMonth],
      },
    };

    const directCommissionWhere = {
      user_id: { [Op.in]: targetUserIds },
      is_deleted: false,
      createdAt: {
        [Op.between]: [startOfMonth, endOfMonth],
      },
      [Op.or]: [
        // 🔹 Seller + payment method 1 (always count)
        {
          is_seller: true,
          selected_payment_method: [1, 3, 4, 5],
          choose_payment_option: [1, 2],
          is_payment_declined: false,
          order_type: {
            [Op.notIn]: [
              ...GOLD_ORDER_TYPES,
              "gold_purchase_sell_orders",
              "gold_purchase",
              "goldprice_fixing",
              "dealer_purchasing",
              "dealer_purchasing_diamond",
              ...COMPANY_BILLED_KONTOR_TYPES
            ]
          }
        },
      ],
    };

    const payoutWhere = {
      broker_id: { [Op.in]: targetBrokerIds },
      status: "APPROVED",
      createdAt: {
        [db.Sequelize.Op.between]: [startOfMonth, endOfMonth],
      },
    };

    // 1. Total Order Sale Amount (Current Monthly basis)
    const orderSaleByMonth = await db.BrokerCommissionHistory.findAll({
      where: currentMonthWhereClause,
      attributes: [
        [db.sequelize.literal(`'${currentMonthStr}'`), "month"],
        [db.sequelize.fn("SUM", db.sequelize.col("order_amount")), "total_amount"],
      ],
      raw: true,
    });

    // 2. Total Earnings (Current Monthly basis) - commission_amount
    const earningsByMonth = await db.BrokerCommissionHistory.findAll({
      where: currentMonthWhereClause,
      attributes: [
        [db.sequelize.literal(`'${currentMonthStr}'`), "month"],
        [db.sequelize.fn("SUM", db.sequelize.col("commission_amount")), "total_earnings"],
      ],
      raw: true,
    });

    const directCommissionByMonth = await db.BrokerCommissionHistory.findAll({
      where: directCommissionWhere,
      attributes: [
        [db.sequelize.literal(`'${currentMonthStr}'`), "month"],
        [db.sequelize.fn("SUM", db.sequelize.col("commission_amount")), "total_commission"],
      ],
      raw: true,
    });

    const approvedPayouts = await db.BrokerPayoutRequests.findAll({
      where: payoutWhere,
      attributes: [
        [db.sequelize.literal(`'${currentMonthStr}'`), "month"],
        [db.Sequelize.fn("SUM", db.Sequelize.col("amount")), "total_payout"],
      ],
      raw: true,
    });

    const totalDirectCommission = roundToTwoDecimalPlaces(
      parseFloat(directCommissionByMonth?.[0]?.total_commission || 0)
    );

    const totalApprovedPayout = roundToTwoDecimalPlaces(
      parseFloat(approvedPayouts?.[0]?.total_payout || 0)
    );

    const commissionReceivedTotal = roundToTwoDecimalPlaces(
      totalDirectCommission + totalApprovedPayout
    );


    // Count by level
    const subNodesByLevel = {};
    activeSubNodes.forEach(({ broker, level }) => {
      subNodesByLevel[level] = (subNodesByLevel[level] || 0) + 1;
    });

    // Format level counts
    const subBrokersByLevelFormatted = [];
    for (let level = 1; level <= MAX_LEVEL; level++) {
      subBrokersByLevelFormatted.push({
        level,
        count: subNodesByLevel[level] || 0,
      });
    }


    // Filter orders
    // const filteredRecentOrders = allCommissions
    //   .filter(
    //     c =>
    //       new Date(c.createdAt) >= startDate &&
    //       new Date(c.createdAt) <= endDate
    //   )
    //   .map(commission => ({
    //     id: commission.id,
    //     order_id: commission.order_id,
    //     order_type: commission.order_type,
    //     order_amount: commission.order_amount,
    //     commission_type: commission.commission_type,
    //     commission_amount: commission.commission_amount,
    //     is_seller: commission.is_seller,
    //     createdAt: commission.createdAt,
    //   }));

    // // Total count
    // const totalRecentOrders = filteredRecentOrders.length;

    // // Paginated records
    // const recentOrders = filteredRecentOrders.slice(
    //   offset,
    //   offset + limit
    // );

    const WALLET_EXCLUDED_ORDER_TYPES = [
      "gold_purchase_sell_orders",
      "gold_purchase",
      "goldprice_fixing",
      "dealer_purchasing",
      "dealer_purchasing_diamond",
      "goldflex",
      "easygoldtoken",
      "primeinvest",
      ...COMPANY_BILLED_KONTOR_TYPES,
    ];

    const recentOrders = await Promise.all(recentOrdersResult.rows.map(async commission => {

      let transaction_source = "system";

      console.log("Commission Record:", {
        id: commission.id,
        order_id: commission.order_id,
        order_type: commission.order_type,
        order_amount: commission.order_amount,
        commission_type: commission.commission_type,
        commission_amount: commission.commission_amount,
        is_seller: commission.is_seller,
        is_payment_done: commission.is_payment_done,
        choose_payment_option: commission.choose_payment_option,
        selected_payment_method: commission.selected_payment_method,
        createdAt: commission.createdAt,
      });

      // Wallet Logic
      if (
        (
          commission.is_seller == 0 &&
          commission.is_payment_done == 1
        ) ||

        // Crypto(2)/FLIZPay(5) with option 1 or 2, OR option 4 with any
        // payment method: Admin pays this seller's Level 1 too, so it shows
        // as wallet rather than "already paid out".
        (
          commission.is_seller == 1 &&
          [1, 2].includes(Number(commission.choose_payment_option)) &&
          [2, 5].includes(Number(commission.selected_payment_method))
        ) ||

        (
          commission.is_seller == 1 &&
          Number(commission.choose_payment_option) == 4
        ) ||

        (
          commission.is_seller == 1 &&
          WALLET_EXCLUDED_ORDER_TYPES.includes(commission.order_type)
        )
      ) {
        transaction_source = "wallet";
      } else {
        transaction_source = "payout";
      }

      // Every Kontor-sourced row has no real order_id (hardcoded to 0 in
      // captureOrder.js, any order_type, not just subscription) — the real
      // Kontor order reference lives in notes.order.number instead (a
      // reversal row carries that forward from the original booking).
      let order_number = null;
      let is_reversal = false;
      let status_label = null;
      if (commission.source === "kontor") {
        const noteData = parseNotes(commission.notes);
        order_number = await resolveKontorOrderNumber(noteData);
        ({ is_reversal, status_label } = getKontorStatus(commission, noteData));
      }

      return {
        id: commission.id,
        order_id: commission.order_id,
        order_number,
        order_type: commission.order_type,
        order_amount: commission.order_amount,
        commission_type: commission.commission_type,
        commission_amount: commission.commission_amount,
        is_seller: commission.is_seller,
        createdAt: commission.createdAt,
        transaction_source,
        is_reversal,
        status_label,
      };
    }));

    // 5. Commission Summary by Level
    // Group commissions by their position in the commission tree (distribution level)

    const commissionByLevel = {};

    let brokerAllCommission = await db.BrokerCommissionHistory.findAll({
      where: allCommissionWhereClause,
      order: [["createdAt", "DESC"]],
      raw: true,
    });

    brokerAllCommission.forEach(commission => {
      if (!commission.tree) return;

      let level = 1; // Default to level 1

      if (commission.is_seller) {
        level = 1; // Seller is always level 1
      } else {
        // For non-seller commissions, find position in tree
        const brokerIds = commission.tree.split("->").map(id => parseInt(id));
        // Find the position of current broker in the tree
        const currentBrokerInTree = brokerIds.findIndex(brokerId => {
          const broker = allBrokers.find(b => b.id === brokerId);
          return broker && targetUserIds.includes(broker.user_id);
        });

        // Level is position + 1 (0 = seller/level 1, 1 = first parent/level 2, etc.)
        level = currentBrokerInTree >= 0 ? currentBrokerInTree + 1 : 1;
      }

      if (!commissionByLevel[level]) {
        commissionByLevel[level] = {
          level,
          total_commission: 0,
          count: 0,
        };
      }

      commissionByLevel[level].total_commission += parseFloat(commission.commission_amount || 0);
      commissionByLevel[level].count += 1;
    });

    // Format commission summary
    const commissionSummaryByLevel = [];
    for (let level = 1; level <= MAX_LEVEL; level++) {
      commissionSummaryByLevel.push({
        level,
        total_commission: roundToTwoDecimalPlaces(commissionByLevel[level]?.total_commission || 0),
        count: commissionByLevel[level]?.count || 0,
      });
    }

    // 6. Monthly Growth Chart (network + earnings) - Current Month Only
    // Group network by level (X-axis: levels, Y-axis: user count per level)
    const networkByLevel = {};
    activeSubNodes.forEach(({ broker, level }) => {
      if (!networkByLevel[level]) {
        networkByLevel[level] = {
          level,
          users: [],
          count: 0,
        };
      }
      const brokerUser = activeRawList.find(b => b.id === broker.id)?.user;
      networkByLevel[level].users.push({
        broker_id: broker.id,
        user_id: broker.user_id,
        user_email: brokerUser?.user_email || null,
        display_name: brokerUser?.display_name || null,
        referral_code: broker.referral_code || null,
      });
      networkByLevel[level].count += 1;
    });

    // Format network by level (for graph: X-axis = levels, Y-axis = user count)
    const formattedNetwork = [];
    for (let level = 1; level <= MAX_LEVEL; level++) {
      formattedNetwork.push({
        level,
        users: networkByLevel[level]?.users || [],
        count: networkByLevel[level]?.count || 0,
      });
    }

    // Get all commission records for current month and group by level
    const currentMonthCommissions = await db.BrokerCommissionHistory.findAll({
      where: currentMonthWhereClause,
      order: [["createdAt", "DESC"]],
      raw: true,
    });

    // Group earnings by level (X-axis: levels, Y-axis: commission amounts per level)
    const earningsByLevel = {};
    currentMonthCommissions.forEach(commission => {
      if (!commission.tree) return;

      let level = 1;
      if (commission.is_seller) {
        level = 1;
      } else {
        const brokerIds = commission.tree.split("->").map(id => parseInt(id));
        const currentBrokerInTree = brokerIds.findIndex(brokerId => {
          const broker = allBrokers.find(b => b.id === brokerId);
          return broker && targetUserIds.includes(broker.user_id);
        });
        level = currentBrokerInTree >= 0 ? currentBrokerInTree + 1 : 1;
      }

      if (!earningsByLevel[level]) {
        earningsByLevel[level] = {
          level,
          commissions: [],
          total_amount: 0,
        };
      }

      earningsByLevel[level].commissions.push({
        id: commission.id,
        order_id: commission.order_id,
        order_type: commission.order_type,
        order_amount: roundToTwoDecimalPlaces(parseFloat(commission.order_amount) || 0),
        commission_amount: roundToTwoDecimalPlaces(parseFloat(commission.commission_amount) || 0),
        is_seller: commission.is_seller,
        createdAt: commission.createdAt,
      });

      earningsByLevel[level].total_amount += parseFloat(commission.commission_amount || 0);
    });

    // Format earnings by level (for graph: X-axis = levels, Y-axis = commission amounts)
    const formattedEarnings = [];
    for (let level = 1; level <= MAX_LEVEL; level++) {
      formattedEarnings.push({
        level,
        commissions: earningsByLevel[level]?.commissions || [],
        total_amount: roundToTwoDecimalPlaces(earningsByLevel[level]?.total_amount || 0),
      });
    }

    // Monthly growth chart grouped by level
    const monthlyGrowthChart = [{
      month: currentMonthStr,
      network: formattedNetwork,
      earnings: formattedEarnings,
    }];

    return res.status(200).json({
      success: true,
      message: "Dashboard data fetched successfully",
      data: {
        total_order_sale_by_month: orderSaleByMonth.length > 0 ? [{
          month: orderSaleByMonth[0].month,
          total_amount: roundToTwoDecimalPlaces(parseFloat(orderSaleByMonth[0].total_amount) || 0),
        }] : [{
          month: currentMonthStr,
          total_amount: 0,

        }],
        total_earnings_by_month: earningsByMonth.length > 0 ? [{
          month: earningsByMonth[0].month,
          total_earnings: roundToTwoDecimalPlaces(parseFloat(earningsByMonth[0].total_earnings) || 0),
        }] : [{
          month: currentMonthStr,
          total_earnings: 0,
        }],
        total_commission_received_by_month: [{
          month: currentMonthStr,
          direct_commission: totalDirectCommission,
          payout_amount: totalApprovedPayout,
          total_commission_received: commissionReceivedTotal
        }],
        sub_brokers: {
          total: activeSubNodes.length,
          by_level: subBrokersByLevelFormatted,
        },
        sub_affiliates: {
          total: totalSubAffiliates,
        },
        has_affiliate_data: hasAffiliateData,
        recent_orders: {
          records: recentOrders,
          pagination: {
            total_records: totalRecentOrders,
            current_page: page,
            total_pages: Math.ceil(totalRecentOrders / limit),
            per_page: limit,
          },
        },
        commission_summary_by_level: commissionSummaryByLevel,
        monthly_growth_chart: monthlyGrowthChart,
        untermaklervertrag_doc: currentBroker.untermaklervertrag_doc ? `${process.env.NODE_URL}${currentBroker.untermaklervertrag_doc}` : null,
        maklervertrag_doc: currentBroker.maklervertrag_doc ? `${process.env.NODE_URL}${currentBroker.maklervertrag_doc}` : null,
        option_subscription_doc: currentBroker.option_subscription_doc ? `${process.env.NODE_URL}${currentBroker.option_subscription_doc}` : null,
      },
    });
  } catch (error) {
    console.error("Error fetching dashboard data:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

module.exports = GetDashboardData;