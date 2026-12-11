const db = require("../../models");
const { Op } = require("sequelize");
const { parseNotes, getKontorStatus, resolveKontorOrderNumber } = require("../../utils/kontorReversalLabel");
const { COMPANY_BILLED_KONTOR_TYPES } = require("../../utils/kontorOrderTypes");

const isNumericOrderId = (value) => {
  return !isNaN(Number(value));
};

const GetBrokerDirectCommissionHistory = async (req, res) => {
  try {
    const { user } = req.user || {};
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "user id is required",
      });
    }

    // Get pagination parameters from query
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    const isSellerFilter = req.query.is_seller !== undefined
      ? req.query.is_seller === "true"
      : null;

    const type = req.query.type || req.query.user_type;
    
    if (type && user && user.role !== "SUPER_ADMIN") {
        const normalizedRole = (user.role || "").toLowerCase();
        if (normalizedRole !== type.toLowerCase()) {
            return res.status(200).json({
                success: true,
                message: "Direct commission history fetched successfully.",
                data: [],
                pagination: {
                    currentPage: page,
                    totalPages: 0,
                    totalItems: 0,
                    itemsPerPage: limit,
                },
            });
        }
    }

    const HistoryModel = db.BrokerCommissionHistory;

    const userMatch = { user_id: id };

    let whereClause;

    const GOLD_ORDER_TYPES = ["goldflex", "easygoldtoken", "primeinvest"];

    if (isSellerFilter === true) {
      whereClause = {
        ...userMatch,
        is_seller: true,
        is_deleted: false,
        [Op.or]: [
          // Method 1 → seller, not declined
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
            }
          },
          // {
          //   is_payment_done: true,
          // },
          // {
          //   selected_payment_method: 1,
          //   is_payment_done: true,
          //   order_type: {
          //     [Op.in]: [
          //       "gold_purchase_sell_orders",
          //       "gold_purchase",
          //       "goldprice_fixing",
          //       "dealer_purchasing",
          //       "dealer_purchasing_diamond"
          //     ]
          //   },
          // },
          // {
          //   order_type: { [Op.in]: GOLD_ORDER_TYPES },
          //   is_payment_done: true,
          // },
          // Method 3 & 4 → seller, payment must be done
          // {
          //   selected_payment_method: { [Op.in]: [3, 4] },
          //   is_payment_declined: false,
          // },
        ],
      };
    } else {
      whereClause = {
        ...userMatch,
        is_deleted: false,
        [Op.or]: [
          // Seller logic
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
              }, // seller + method 1 (always show)
              // {
              //   selected_payment_method: 1,
              //   is_payment_done: true,
              //   order_type: {
              //     [Op.in]: [
              //       "gold_purchase_sell_orders",
              //       "gold_purchase",
              //       "goldprice_fixing",
              //       "dealer_purchasing",
              //       "dealer_purchasing_diamond"
              //     ]
              //   },
              // },
              {
                is_payment_done: true,
              },
              // {
              //   [Op.and]: [
              //     { selected_payment_method: 2 },
              //     { is_payment_done: true }, // seller + method 2 only if payment done
              //   ],
              // },
              // {
              //   [Op.and]: [
              //     { selected_payment_method: { [Op.in]: [3, 4] } },
              //     { is_payment_declined: false },
              //   ],
              // },
            ],
          },

          // Non Seller logic
          // {
          //   is_seller: false,
          //   [Op.or]: [
          //     // {
          //     //   order_type: { [Op.in]: GOLD_ORDER_TYPES },
          //     //   is_payment_done: true,
          //     // },
          //     {
          //       selected_payment_method: { [Op.in]: [1, 3, 4, 5] },
          //       choose_payment_option: [1, 2],
          //       is_payment_done: true
          //     },
          //   ],
          // },
        ],
      };
    }
    
    // Get total count
    const totalCount = await HistoryModel.count({
      where: whereClause,
    });

    // Fetch paginated commission history ordered from latest to oldest
    const history = await HistoryModel.findAll({
      where: whereClause,
      order: [["createdAt", "DESC"]],
      limit: limit,
      offset: offset,
    });

    // Enrich with seller info and order details
    // 1) Seller info (user_nicename and user_login) from Users table
    const userIds = [...new Set(history.map((h) => h.user_id))];

    let usersMap = {};
    if (userIds.length) {
      const users = await db.Users.findAll({
        where: { ID: { [Op.in]: userIds } },
        attributes: ["ID", "user_nicename", "user_login"],
        raw: true,
      });

      usersMap = users.reduce((acc, u) => {
        acc[u.ID] = {
          user_nicename: u.user_nicename || null,
          user_login: u.user_login || null,
        };
        return acc;
      }, {});
    }

    // 2) Order details by order_type → fetch from respective tables
    const myStoreOrderIds = history
      .filter(
        (h) =>
          h.order_type === "my_store" &&
          isNumericOrderId(h.order_id)
      )
      .map((h) => Number(h.order_id));
    const apiOrderIds = history
      .filter(
        (h) =>
          h.order_type === "api" &&
          isNumericOrderId(h.order_id)
      )
      .map((h) => Number(h.order_id));
    const lpOrderIds = history
      .filter(
        (h) =>
          (h.order_type === "landing_page" ||
            h.order_type === "lp_order") &&
          isNumericOrderId(h.order_id)
      )
      .map((h) => Number(h.order_id));

    const goldPuracheIds = history
      .filter(
        (h) =>
          (h.order_type || "").toLowerCase() ===
          "gold_purchase" &&
          isNumericOrderId(h.order_id)
      )
      .map((h) => Number(h.order_id));

    const goldPuracheSellOrdersIds = history
      .filter(
        (h) =>
          h.order_type ===
          "gold_purchase_sell_orders" &&
          isNumericOrderId(h.order_id)
      )
      .map((h) => Number(h.order_id));

    let myStoreOrderMap = {};
    if (myStoreOrderIds.length) {
      const myStoreOrders = await db.MyStoreOrder.findAll({
        where: { id: { [Op.in]: myStoreOrderIds } },
        raw: true,
      });
      myStoreOrderMap = myStoreOrders.reduce((acc, o) => {
        acc[o.id] = o;
        return acc;
      }, {});
    }

    // Note: API orders are stored in MyStoreOrder in this schema
    let apiOrderMap = {};
    if (apiOrderIds.length) {
      const apiOrders = await db.MyStoreOrder.findAll({
        where: { id: { [Op.in]: apiOrderIds } },
        raw: true,
      });
      apiOrderMap = apiOrders.reduce((acc, o) => {
        acc[o.id] = o;
        return acc;
      }, {});
    }

    let lpOrderMap = {};
    if (lpOrderIds.length) {
      const lpOrders = await db.LpOrders.findAll({
        where: { id: { [Op.in]: lpOrderIds } },
        raw: true,
      });
      lpOrderMap = lpOrders.reduce((acc, o) => {
        acc[o.id] = o;
        return acc;
      }, {});
    }

    let goldPurchaseOrderMap = {};
    if (goldPuracheIds.length) {
      const goldPurchaseOrders = await db.GoldPurchaseOrder.findAll({
        where: { id: { [Op.in]: goldPuracheIds } },
        raw: true,
      });
      goldPurchaseOrderMap = goldPurchaseOrders.reduce((acc, o) => {
        acc[o.id] = o;
        return acc;
      }, {});
    }

    let goldPurchaseSellOrderMap = {};
    if (goldPuracheSellOrdersIds.length) {
      const goldPurchaseSellOrders = await db.GoldPurchaseSellOrders.findAll({
        where: { id: { [Op.in]: goldPuracheSellOrdersIds } },
        raw: true,
      });
      goldPurchaseSellOrderMap = goldPurchaseSellOrders.reduce((acc, o) => {
        acc[o.id] = o;
        return acc;
      }, {});
    }

    // Diamond gemstone page source lookup
    const diamondGemstoneOrderIds = history
      .filter((h) => h.order_type === "diamond_gemstone" && isNumericOrderId(h.order_id))
      .map((h) => Number(h.order_id));

    let diamondOrderPageMap = {};
    if (diamondGemstoneOrderIds.length) {
      const diamondOrders = await db.DiamondOrder.findAll({
        where: { id: { [Op.in]: diamondGemstoneOrderIds } },
        attributes: ["id", "order_type"],
        raw: true,
      });
      diamondOrderPageMap = diamondOrders.reduce((acc, o) => {
        acc[o.id] = o.order_type; // 0=landing page, 1=mystore, 2=self service
        return acc;
      }, {});
    }

    // Collect user_ids from fetched orders to resolve user_login
    const orderUserIds = new Set();
    Object.values(myStoreOrderMap).forEach((o) => o?.user_id && orderUserIds.add(o.user_id));
    Object.values(apiOrderMap).forEach((o) => o?.user_id && orderUserIds.add(o.user_id));
    Object.values(lpOrderMap).forEach((o) => o?.user_id && orderUserIds.add(o.user_id));
    Object.values(goldPurchaseOrderMap).forEach((o) => o?.user_id && orderUserIds.add(o.user_id));
    Object.values(goldPurchaseSellOrderMap).forEach((o) => o?.user_id && orderUserIds.add(o.user_id));

    let orderUsersMap = {};
    if (orderUserIds.size) {
      const users = await db.Users.findAll({
        where: { ID: { [Op.in]: Array.from(orderUserIds) } },
        attributes: ["ID", "user_login"],
        raw: true,
      });
      orderUsersMap = users.reduce((acc, u) => {
        acc[u.ID] = u.user_login || "Unknown";
        return acc;
      }, {});
    }

    const enrichedHistory = await Promise.all(history.map(async (item) => {
      const json = item.toJSON();
      const sellerInfo = usersMap[item.user_id] || {};

      let order_details = null;
      if (json.order_type === "my_store" || json.order_type === "api") {
        // differentiate maps for lookup, both fallback to respective map
        order_details =
          (json.order_type === "my_store"
            ? myStoreOrderMap[json.order_id]
            : apiOrderMap[json.order_id]) || null;
      } else if (json.order_type === "landing_page" || json.order_type === "lp_order") {
        order_details = lpOrderMap[json.order_id] || null;
      } else if (json.order_type === "gold_purchase") {
        order_details = goldPurchaseOrderMap[json.order_id] || null;
      } else if (json.order_type === "gold_purchase_sell_orders") {
        order_details = goldPurchaseSellOrderMap[json.order_id] || null;
      }

      const relatedUserLogin = order_details?.user_id
        ? orderUsersMap[order_details.user_id] || "Unknown"
        : "Unknown";

      // Every Kontor-sourced row has no real order_id (hardcoded to 0 in
      // captureOrder.js, any order_type) — the actual Kontor order
      // reference lives in notes.order.number instead (a reversal row
      // carries that forward from the original booking).
      let order_number = null;
      let is_reversal = false;
      let status_label = null;
      if (json.source === "kontor") {
        const noteData = parseNotes(json.notes);
        order_number = await resolveKontorOrderNumber(noteData);
        ({ is_reversal, status_label } = getKontorStatus(json, noteData));
      }

      // order_details is only used internally above to resolve relatedUserLogin —
      // confirmed unused anywhere in the frontend, so not included in the response.
      // Same for seller_username (duplicate of user_login), is_send_bonus,
      // target_customer_log_id, and is_deleted (raw columns via the ...json spread).
      const {
        is_send_bonus: __u1, target_customer_log_id: __u2, is_deleted: __u3,
        ...jsonTrimmed
      } = json;

      return {
        ...jsonTrimmed,
        order_number,
        is_reversal,
        status_label,
        seller_name: sellerInfo.user_nicename || null,
        user_login: relatedUserLogin,
        diamond_page_source: json.order_type === "diamond_gemstone"
          ? (diamondOrderPageMap[Number(json.order_id)] ?? null)
          : undefined,
        payment_type:
          json.selected_payment_method === 1
            ? "Bank Transfer"
            : json.selected_payment_method === 2
              ? "Crypto Payment"
              : json.selected_payment_method === 3
                ? "Cash"
                : json.selected_payment_method === 4
                  ? "Card"
                  : json.selected_payment_method === 5
                    ? "FLIZPay"
                    : null,
      };
    }));

    return res.status(200).json({
      success: true,
      message: "Direct commission history fetched successfully.",
      data: enrichedHistory || [],
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalCount / limit),
        totalItems: totalCount,
        itemsPerPage: limit,
      },
    });
  } catch (error) {
    console.error("Error fetching broker commission history:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error.",
    });
  }
};

module.exports = GetBrokerDirectCommissionHistory;
