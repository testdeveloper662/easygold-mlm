const db = require("../models");
const { Op } = require("sequelize");

// users.mystorekey is the public landing-page key (/landingpage/<key>), so it
// has to stay unique. It's built from the company name, or for a private
// person from contact.name, and two private persons can share a name. Instead
// of rejecting the second one, they get the next free suffix: "Max_Mustermann",
// "Max_Mustermann_2", "Max_Mustermann_3", ... (never Kontor's external_ref,
// which would leak their customer number into a public URL).
// Same derivation as before (registerBroker / createStoreUser), unchanged.
const toStoreKey = (name) => String(name).replace(/ /g, "_");

const MAX_SUFFIX = 1000;

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// excludeUserId: the user being renamed, so their own current key never
// counts as taken. currentKey: kept as-is when it already belongs to this
// name (plain or suffixed), so an update that resends the same name never
// moves an existing landing-page URL.
const buildUniqueStoreKey = async (name, { excludeUserId = null, currentKey = null } = {}) => {
  const base = toStoreKey(name);
  if (currentKey && new RegExp(`^${escapeRegExp(base)}(_\\d+)?$`).test(currentKey)) {
    return currentKey;
  }

  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const candidate = n === 1 ? base : `${base}_${n}`;
    const where = { mystorekey: candidate };
    if (excludeUserId) where.ID = { [Op.ne]: excludeUserId };
    const taken = await db.Users.findOne({ where, attributes: ["ID"] });
    if (!taken) return candidate;
  }
  throw new Error(`No free store key for "${base}" after ${MAX_SUFFIX} tries`);
};

module.exports = { toStoreKey, buildUniqueStoreKey };
