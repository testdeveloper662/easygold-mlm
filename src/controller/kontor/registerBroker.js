const db = require("../../models");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const SendEmailHelper = require("../../utils/sendEmailHelper");
const { createStoreUser } = require("../../utils/registerStoreUserHelper");
const { mapStatusToUserStatus } = require("../../utils/kontorBrokerUpdateHelper");
const { encryptJson } = require("../../utils/encryptionHelper");
const { kontorError } = require("../../utils/kontorErrorCodes");
const { getRenderedEmail } = require("../../utils/emailTemplateHelper");
const { toStoreKey, buildUniqueStoreKey } = require("../../utils/kontorStoreKey");

const ADMIN_REFERRAL_CODE = process.env.ADMIN_REFERRAL_CODE;
const JWT_ACCESS_TOKEN = process.env.JWT_ACCESS_TOKEN;
const KONTOR_INVITE_EMAIL_TEMPLATE_ID = 163;

// Our own codes stay 6 characters, no prefix — Kontor reserves "GS-" for the
// codes it generates itself (sent as own_referral_code), so the two
// namespaces never collide and own_referral_code is used as-is when present.
const generateReferralCode = () => Math.random().toString(36).substring(2, 8).toUpperCase();

// Kept for our own internal/admin use (not part of the Kontor contract —
// Kontor references brokers/affiliates by our own id going forward).
const generateCustomerNumber = (prefix, id) => `${prefix}${10000 + Number(id)}`;

const sendInvitationEmail = async (user, languageForApi) => {
  const token = jwt.sign(
    { email: user.user_email },
    JWT_ACCESS_TOKEN || "defaultsecret",
    { expiresIn: "7d" }
  );
  const setPasswordLink = `${process.env.FRONTEND_URL || "http://localhost:8080"}/reset-password?token=${token}`;

  const lang = String(languageForApi || "").toLowerCase().startsWith("de") ? "de" : "en";
  const { subject, htmlContent } = await getRenderedEmail(KONTOR_INVITE_EMAIL_TEMPLATE_ID, lang, {
    name: user.display_name || "",
    set_password_link: `<a href="${setPasswordLink}">${setPasswordLink}</a>`,
  });

  await SendEmailHelper(subject, htmlContent, user.user_email);
};

// Both ids are always in the answer, the one that doesn't apply as null
// (affiliate: affiliate_id set, broker_id null), same as the partner lookup.
const accountIds = (isAffiliate, id) => ({
  broker_id: isAffiliate ? null : id,
  affiliate_id: isAffiliate ? id : null,
});

// root_partner arrives as a JSON boolean, but a "true"/"false" string is
// accepted too. Anything else (incl. missing) means "not sent".
const parseRootPartnerFlag = (value) => {
  if (value === true || String(value).toLowerCase().trim() === "true") return true;
  if (value === false || String(value).toLowerCase().trim() === "false") return false;
  return undefined;
};

// A root partner has no sponsor: no parent, no upline, so on capture-order
// the chain walk stops at them and they keep 100% of the base. The admin is
// NOT a parent; ADMIN_REFERRAL_CODE is only stored as a marker in
// referred_by_code so the admin root-partner overview can list them.
const resolveParentByReferralCode = async (referralCode) => {
  if (!referralCode || referralCode === ADMIN_REFERRAL_CODE) {
    return { isAdminParent: true, parentBroker: null };
  }

  let parentBroker = await db.Brokers.findOne({ where: { referral_code: referralCode } });
  if (!parentBroker && db.Affiliates) {
    parentBroker = await db.Affiliates.findOne({ where: { referral_code: referralCode } });
  }
  if (!parentBroker) {
    const parentUserReferral = await db.UserReferrals.findOne({ where: { referral_code: referralCode } });
    if (parentUserReferral) {
      return { isAdminParent: false, parentBroker: { user_id: parentUserReferral.user_id, referral_code: referralCode } };
    }
  }

  if (!parentBroker) {
    return { isAdminParent: false, parentBroker: null, invalid: true };
  }

  return { isAdminParent: false, parentBroker };
};

const RegisterKontorBroker = async (req, res) => {
  try {
    const {
      source,
      external_ref,
      organisation_id,
      status,
      approved_at,
      package: kontorPackage,
      referralCode,
      root_partner,
      own_referral_code,
      account_type,
      company = {},
      contact = {},
      bank,
    } = req.body;

    const { legal_name, legal_form, street, postcode, city, country, vat_id, vat_id_verified_at, tax_number } = company;
    const { name: contactName, email, phone, language } = contact;

    // account_type: "affiliate" branches into the affiliates table instead
    // of brokers — everything else about the Kontor contract is identical.
    const isAffiliate = String(account_type || "broker").toLowerCase().trim() === "affiliate";
    const TargetModel = isAffiliate ? db.Affiliates : db.Brokers;

    // A private individual has no legal_name — contact.name stands in for
    // it (as the company name / mystorekey source) instead.
    const isIndividual = String(legal_form || "").toLowerCase().trim() === "individual";
    const effectiveLegalName = legal_name || (isIndividual ? contactName : null);

    if (!external_ref || !status || !effectiveLegalName || !postcode || !city || !country || !contactName || !email) {
      return kontorError(
        res,
        400,
        "VALIDATION_ERROR",
        "Missing required fields: external_ref, status, company.legal_name (or company.legal_form: \"individual\" with contact.name), company.postcode, company.city, company.country, contact.name, contact.email"
      );
    }

    // Root partner (no sponsor, keeps 100%): either root_partner: true, or
    // referralCode left out (the original contract, still accepted). A
    // contradictory combination is rejected rather than guessed, so nobody
    // ends up as a root partner (or under a sponsor) by accident.
    const rootPartnerFlag = parseRootPartnerFlag(root_partner);
    const hasSponsorCode = Boolean(referralCode) && referralCode !== ADMIN_REFERRAL_CODE;
    if (rootPartnerFlag === true && hasSponsorCode) {
      return kontorError(res, 400, "VALIDATION_ERROR", "root_partner: true cannot be combined with a referralCode. Send one or the other.");
    }
    if (rootPartnerFlag === false && !hasSponsorCode) {
      return kontorError(res, 400, "VALIDATION_ERROR", "A sponsor's referralCode is required when root_partner is false.");
    }

    // Idempotency: a retried call with the same external_ref returns the
    // existing broker/affiliate (created: false) instead of creating a duplicate.
    const existing = await TargetModel.findOne({
      where: { source: "kontor", external_ref: String(external_ref) },
    });
    if (existing) {
      return res.status(200).json({
        success: true,
        account_type: isAffiliate ? "affiliate" : "broker",
        ...accountIds(isAffiliate, existing.id),
        user_id: existing.user_id,
        referral_code: existing.referral_code,
        created: false,
      });
    }

    // external_ref is unique within brokers and within affiliates (DB
    // indexes), and has to be unique across both too, so Kontor can use it
    // alone on every call (findKontorBroker checks both tables).
    const OtherModel = isAffiliate ? db.Brokers : db.Affiliates;
    if (OtherModel) {
      const otherWithRef = await OtherModel.findOne({
        where: { source: "kontor", external_ref: String(external_ref) },
      });
      if (otherWithRef) {
        const otherType = isAffiliate ? "broker" : "affiliate";
        return kontorError(
          res,
          400,
          "ALREADY_EXISTS",
          `external_ref ${external_ref} is already used by ${isAffiliate ? "a broker" : "an affiliate"} (${otherType}_id ${otherWithRef.id}). external_ref must be unique across brokers and affiliates.`
        );
      }
    }

    const existingUserByEmail = await db.Users.findOne({ where: { user_email: email } });
    if (existingUserByEmail) {
      // If that user is already a Kontor-sourced broker/affiliate, hand back
      // its id/user_id instead of erroring, so a repeat registration
      // (different external_ref, same person) is still go-live-safe.
      const existingRecordForEmail = await TargetModel.findOne({
        where: { source: "kontor", user_id: existingUserByEmail.ID },
      });
      if (existingRecordForEmail) {
        return res.status(200).json({
          success: true,
          code: "ALREADY_EXISTS",
          message: `A ${isAffiliate ? "affiliate" : "broker"} with this email already exists. Returning the existing record.`,
          account_type: isAffiliate ? "affiliate" : "broker",
          ...accountIds(isAffiliate, existingRecordForEmail.id),
          user_id: existingRecordForEmail.user_id,
          referral_code: existingRecordForEmail.referral_code,
          created: false,
        });
      }
      return kontorError(res, 400, "ALREADY_EXISTS", "A user with this email already exists. Please use a different email address.");
    }

    // Affiliates are mostly private persons, and two of them can share a
    // name: e-mail and external_ref are their unique values, so a taken name
    // just gets the next free store key (Name_2, ...). Brokers keep the
    // "company name already taken" check.
    let mystorekey;
    if (isAffiliate) {
      mystorekey = await buildUniqueStoreKey(effectiveLegalName);
    } else {
      mystorekey = toStoreKey(effectiveLegalName);
      const existingUserByMyStore = await db.Users.findOne({ where: { mystorekey } });
      if (existingUserByMyStore) {
        return kontorError(res, 400, "ALREADY_EXISTS", "This company name is already taken. Please choose a different company name.");
      }
    }

    const { isAdminParent, parentBroker, invalid } = await resolveParentByReferralCode(
      rootPartnerFlag === true ? null : referralCode
    );
    if (invalid) {
      return kontorError(res, 400, "VALIDATION_ERROR", `No broker/affiliate found for referralCode: ${referralCode}`);
    }

    let languageForApi = "en-US";
    if (language) {
      const languageStr = String(language).toLowerCase().trim();
      if (languageStr === "de" || languageStr === "de-de") languageForApi = "de-DE";
    }

    // Kontor never sends a password — every Kontor broker/affiliate gets a
    // random unguessable password plus an invitation email to set their real one.
    const randomPassword = crypto.randomBytes(24).toString("hex");
    const effectiveUsername = `kontor_${email.split("@")[0]}_${Date.now().toString(36)}`;

    const registrationResult = await createStoreUser({
      u_display_name: contactName,
      u_company: effectiveLegalName,
      mystorekey,
      u_contact_person: contactName,
      u_street: street,
      u_location: city,
      u_postcode: postcode,
      u_country: country,
      u_vat_no: vat_id || "",
      u_email: email,
      u_phone: phone,
      u_username: effectiveUsername,
      u_password: randomPassword,
      u_account_owner: contactName,
      language: languageForApi,
      u_date: new Date().toISOString().split("T")[0],
      legalStatus: legal_form,
      // Same login mechanism either way — only the role differs, matching
      // our own AFFILIATE role (3) used by the in-house affiliate signup.
      role_id: isAffiliate ? 3 : 2,
    });

    if (!registrationResult.success) {
      return kontorError(res, 400, "VALIDATION_ERROR", registrationResult.message || "Registration failed");
    }

    const user_id = registrationResult.data.user_id;

    // "activated" (Kontor's confirmed initial status) grants immediate,
    // active access — Kontor-approved brokers/affiliates skip our normal pending step.
    await db.Users.update({ user_status: mapStatusToUserStatus(status) }, { where: { ID: user_id } });

    // Kontor generates its own code (GS- prefix) for people who register
    // with them and sends it as own_referral_code — we store and use that
    // exact value as-is rather than generating our own when it's present.
    const newReferralCode = (own_referral_code && String(own_referral_code).trim()) || generateReferralCode();

    const record = await TargetModel.create({
      user_id,
      parent_id: isAdminParent ? null : parentBroker?.id || null,
      referral_code: newReferralCode,
      referred_by_code: isAdminParent ? ADMIN_REFERRAL_CODE : parentBroker?.referral_code || referralCode,
      children_count: 0,
      total_commission_amount: 0,
      source: source || "kontor",
      external_ref: String(external_ref),
      kontor_status: String(status).toLowerCase().trim(),
    });

    // Kept for our own internal reference only — not part of the Kontor contract.
    await record.update({ mlm_customer_number: generateCustomerNumber(isAffiliate ? "A-" : "M-", record.id) });

    if (db.UserReferrals) {
      await db.UserReferrals.create({
        user_id,
        referral_code: newReferralCode,
        referred_by_code: isAdminParent ? ADMIN_REFERRAL_CODE : parentBroker?.referral_code || referralCode,
        parent_user_id: isAdminParent ? null : parentBroker?.user_id || null,
        children_count: 0,
      });

      if (!isAdminParent && parentBroker?.user_id) {
        await db.UserReferrals.increment("children_count", {
          by: 1,
          where: { user_id: parentBroker.user_id },
        });
      }
    }

    if (!isAdminParent && parentBroker?.update) {
      await parentBroker.update({ children_count: (parentBroker.children_count || 0) + 1 });
    }

    // Kontor-specific / VAT / tax metadata that doesn't warrant its own
    // broker/affiliate column — vat_id_verified_at tracked per Christian's
    // "so you know whether a broker is EU-based and VAT-registered" requirement.
    const metaToSave = {
      kontor_organisation_id: organisation_id,
      kontor_package: kontorPackage,
      kontor_approved_at: approved_at,
      u_vat_id_verified_at: vat_id_verified_at,
      u_tax_number: tax_number,
    };
    for (const [key, value] of Object.entries(metaToSave)) {
      if (value !== undefined && value !== null) {
        await db.UsersMeta.create({ user_id, meta_key: key, meta_value: String(value) });
      }
    }

    // Bank details are optional at registration and must be stored encrypted.
    if (bank) {
      await db.UsersMeta.create({
        user_id,
        meta_key: "kontor_bank_details_encrypted",
        meta_value: encryptJson(bank),
      });
    }

    try {
      const userRow = await db.Users.findByPk(user_id);
      await sendInvitationEmail(userRow, languageForApi);
    } catch (emailErr) {
      console.error("[Kontor] Error sending broker invitation email:", emailErr.message);
    }

    return res.status(200).json({
      success: true,
      account_type: isAffiliate ? "affiliate" : "broker",
      ...accountIds(isAffiliate, record.id),
      user_id,
      // The exact value to send as referralCode when registering this
      // broker's/affiliate's own referred partners — resolveParentByReferralCode
      // looks up brokers/affiliates by this column, so nothing else will match.
      referral_code: newReferralCode,
      // true = registered without a sponsor (no parent, keeps 100%).
      root_partner: isAdminParent,
      created: true,
    });
  } catch (error) {
    console.error("[Kontor] Error in RegisterKontorBroker:", error);
    return kontorError(res, 500, "INTERNAL_ERROR", "Internal server error");
  }
};

module.exports = RegisterKontorBroker;
