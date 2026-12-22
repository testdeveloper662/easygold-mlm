const db = require("../../models");
const { fetchMetaByUserId, formatPartner } = require("../../utils/kontorPartnerFormatter");
const { getUplineLevelsAndRate } = require("../../utils/kontorUplineRate");
const { kontorError } = require("../../utils/kontorErrorCodes");

const userInclude = () => [{ model: db.Users, as: "user", attributes: ["display_name", "user_email"] }];

const findByIdOrRef = async (Model, value, isNumeric) => {
  if (!Model) return null;
  let record = null;
  if (isNumeric) {
    record = await Model.findOne({ where: { id: value, source: "kontor" }, include: userInclude() });
  }
  if (!record) {
    record = await Model.findOne({ where: { source: "kontor", external_ref: String(value) }, include: userInclude() });
  }
  return record;
};

// Accepts our own id or Kontor's external_ref (their customer number) in the
// same path segment — external_ref can itself be a numeric-looking string
// (e.g. "70001"), so a numeric id lookup alone isn't enough; fall back to
// external_ref whenever the id lookup misses.
//
// broker_id and affiliate_id are independent counters, so a numeric id is
// only read as an affiliate_id when ?account_type=affiliate is sent:
//   (none)     broker_id or broker external_ref, then affiliate external_ref
//              (external_ref is unique across both tables)
//   broker     broker_id or broker external_ref only
//   affiliate  affiliate_id or affiliate external_ref only
const GetKontorPartnerByCustomerNo = async (req, res) => {
  try {
    const { external_ref } = req.params;
    const accountType = req.query.account_type ? String(req.query.account_type).toLowerCase().trim() : null;
    if (accountType && !["broker", "affiliate"].includes(accountType)) {
      return kontorError(res, 400, "VALIDATION_ERROR", "account_type must be 'broker' or 'affiliate'");
    }

    const isNumeric = /^\d+$/.test(external_ref);
    let record = null;
    let foundType = null;

    if (accountType !== "affiliate") {
      record = await findByIdOrRef(db.Brokers, external_ref, isNumeric);
      if (record) foundType = "broker";
    }
    if (!record && accountType === "affiliate") {
      record = await findByIdOrRef(db.Affiliates, external_ref, isNumeric);
      if (record) foundType = "affiliate";
    }
    if (!record && !accountType && db.Affiliates) {
      // No account_type: a numeric value was already tried as a broker_id,
      // so for affiliates only the external_ref is checked.
      record = await db.Affiliates.findOne({
        where: { source: "kontor", external_ref: String(external_ref) },
        include: userInclude(),
      });
      if (record) foundType = "affiliate";
    }

    if (!record) {
      return kontorError(res, 404, "NOT_FOUND", "No Kontor-sourced broker/affiliate found for this id/external_ref");
    }

    const metaByUserId = await fetchMetaByUserId([record.user_id]);
    const uplineInfo = await getUplineLevelsAndRate(record.user_id);

    return res.status(200).json({
      success: true,
      data: formatPartner(record, record.user, metaByUserId[record.user_id] || {}, uplineInfo, foundType),
    });
  } catch (error) {
    console.error("[Kontor] Error in GetKontorPartnerByCustomerNo:", error);
    return kontorError(res, 500, "INTERNAL_ERROR", "Internal server error");
  }
};

module.exports = GetKontorPartnerByCustomerNo;
