'use strict';

/**
 * Loyalty points. Runs inside the caller's tenant transaction, like the rest of the sale flow.
 *
 * Settings live in tenants.settings.loyalty (set with PATCH /tenant/settings):
 *   enabled             on/off for the whole shop (default off)
 *   earn_spend          KES the customer spends to earn `earn_points` (default 100)
 *   earn_points         points given for every `earn_spend` spent (default 1)
 *   redeem_value        KES taken off the sale for each point used (default 1)
 *   min_redeem          fewest points that can be used in one sale (default 50)
 *   max_redeem_percent  most of a sale's value that points may pay for (default 50)
 *
 * Rules
 *  - Points are earned on a completed sale: its total, minus whatever was put on credit ("deni"),
 *    in whole `earn_spend` steps. A sale paid for later (M-Pesa prompt, open tab) earns when it completes.
 *  - Points are used as a discount on the sale. They are taken off the customer when the sale is saved.
 *  - Voiding a sale gives back the points used and takes back the points earned.
 *    A refund does the same for the share of the sale that was refunded.
 *  - Every change is a loyalty_transactions row. customers.loyalty_points is only ever changed here.
 */
const ApiError = require('../utils/ApiError');
const { round2 } = require('../utils/money');
const { LoyaltyTransaction } = require('../models');

const EPS = 0.005;

const DEFAULTS = {
  enabled: false,
  earn_spend: 100,
  earn_points: 1,
  redeem_value: 1,
  min_redeem: 50,
  max_redeem_percent: 50,
};

const num = (v, fallback) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : fallback);

/** The shop's loyalty settings with defaults filled in. Never throws. */
function configFrom(settings) {
  const raw = (settings && settings.loyalty) || {};
  const earnSpend = num(raw.earn_spend, DEFAULTS.earn_spend);
  const earnPoints = num(raw.earn_points, DEFAULTS.earn_points);
  const redeemValue = num(raw.redeem_value, DEFAULTS.redeem_value);
  return {
    enabled: raw.enabled === true,
    earn_spend: earnSpend > 0 ? earnSpend : DEFAULTS.earn_spend,
    earn_points: earnPoints >= 0 ? Math.floor(earnPoints) : DEFAULTS.earn_points,
    redeem_value: redeemValue > 0 ? redeemValue : DEFAULTS.redeem_value,
    min_redeem: Math.max(Math.floor(num(raw.min_redeem, DEFAULTS.min_redeem)), 0),
    max_redeem_percent: Math.min(Math.max(num(raw.max_redeem_percent, DEFAULTS.max_redeem_percent), 0), 100),
  };
}

/** Checks a settings change from the shop owner and returns the clean object to store. */
function validateConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw ApiError.unprocessable('Loyalty settings must be an object');
  }
  const merged = { ...DEFAULTS, ...input };
  const bad = (msg) => { throw ApiError.unprocessable(msg, undefined, 'invalid_loyalty_settings'); };
  if (typeof merged.enabled !== 'boolean') bad('Loyalty "enabled" must be true or false');
  for (const key of ['earn_spend', 'earn_points', 'redeem_value', 'min_redeem', 'max_redeem_percent']) {
    if (!Number.isFinite(Number(merged[key])) || merged[key] === '' || merged[key] === null) bad(`Loyalty ${key.replace(/_/g, ' ')} must be a number`);
  }
  const out = {
    enabled: merged.enabled,
    earn_spend: Number(merged.earn_spend),
    earn_points: Number(merged.earn_points),
    redeem_value: Number(merged.redeem_value),
    min_redeem: Number(merged.min_redeem),
    max_redeem_percent: Number(merged.max_redeem_percent),
  };
  if (out.earn_spend <= 0) bad('Spend needed per earning step must be more than 0');
  if (!Number.isInteger(out.earn_points) || out.earn_points < 1) bad('Points earned per step must be a whole number, 1 or more');
  if (out.redeem_value <= 0) bad('Value of one point must be more than 0');
  if (!Number.isInteger(out.min_redeem) || out.min_redeem < 0) bad('Minimum points to use must be a whole number, 0 or more');
  if (out.max_redeem_percent <= 0 || out.max_redeem_percent > 100) bad('Most of a sale that points can pay must be between 1 and 100 percent');
  return out;
}

async function getConfig(db) {
  const { rows } = await db.query('SELECT settings FROM tenants WHERE id = current_tenant_id()');
  return configFrom(rows[0] && rows[0].settings);
}

// ---------- the numbers ----------

/** Points earned for an amount spent. Whole spend steps only: 250 with 1 point per 100 is 2 points. */
function pointsFor(amount, cfg) {
  const spent = Number(amount);
  if (!Number.isFinite(spent) || spent <= 0) return 0;
  return Math.floor(round2(spent) / cfg.earn_spend + 1e-9) * cfg.earn_points;
}

function valueOf(points, cfg) {
  return round2(Number(points) * cfg.redeem_value);
}

/** Most points this customer may use on a sale worth `net` (before tax on tax-exclusive shops). */
function maxRedeemable(net, balance, cfg) {
  const byValue = Math.floor(round2((Number(net) * cfg.max_redeem_percent) / 100) / cfg.redeem_value + 1e-9);
  return Math.max(Math.min(Math.floor(Number(balance) || 0), byValue), 0);
}

// ---------- the ledger ----------

async function lockCustomer(db, customerId) {
  const { rows } = await db.query(
    'SELECT id, name, loyalty_points FROM customers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
    [customerId]
  );
  return rows[0] || null;
}

/**
 * Adds one ledger row and moves the customer's balance. `points` is signed.
 * allowShort: when true a take-away larger than the balance only takes what is there (reversals);
 * when false it is refused. Returns the row, or null when nothing changed.
 */
async function post(db, { customer_id, sale_id, entry_type, points, note, created_by, allowShort = false }) {
  const customer = await lockCustomer(db, customer_id);
  if (!customer) throw ApiError.unprocessable('That customer no longer exists');
  const balance = Number(customer.loyalty_points) || 0;

  let delta = Math.round(Number(points));
  if (balance + delta < 0) {
    if (!allowShort) {
      throw ApiError.unprocessable(`${customer.name} only has ${balance} points`, { balance }, 'insufficient_points');
    }
    delta = -balance;
  }
  if (delta === 0) return null;

  const { rows } = await db.query(
    'UPDATE customers SET loyalty_points = loyalty_points + $2 WHERE id = $1 RETURNING loyalty_points',
    [customer_id, delta]
  );
  return LoyaltyTransaction.create(db, {
    customer_id,
    sale_id: sale_id || null,
    entry_type,
    points: delta,
    balance_after: Number(rows[0].loyalty_points),
    note: note || null,
    created_by: created_by || null,
  });
}

// ---------- using points on a sale ----------

/**
 * Checks a request to use points on a sale worth `net` and returns { points, value } (or null for none).
 * Locks the customer row so two tills cannot spend the same points.
 */
async function prepareRedeem(db, { customer_id, points, net, cfg }) {
  const asked = Number(points);
  if (!(asked > 0)) return null;
  if (!Number.isInteger(asked)) throw ApiError.unprocessable('Points to use must be a whole number');
  if (!cfg.enabled) throw ApiError.unprocessable('Loyalty points are not switched on for this shop', undefined, 'loyalty_disabled');
  if (!customer_id) throw ApiError.unprocessable('Choose a customer to use loyalty points', undefined, 'customer_required');

  const customer = await lockCustomer(db, customer_id);
  if (!customer) throw ApiError.unprocessable('That customer does not exist');
  const balance = Number(customer.loyalty_points) || 0;

  if (asked > balance) {
    throw ApiError.unprocessable(`${customer.name} only has ${balance} points`, { balance }, 'insufficient_points');
  }
  if (asked < cfg.min_redeem) {
    throw ApiError.unprocessable(`The fewest points that can be used on a sale is ${cfg.min_redeem}`, { min_redeem: cfg.min_redeem }, 'below_min_redeem');
  }
  const most = maxRedeemable(net, balance, cfg);
  if (asked > most) {
    throw ApiError.unprocessable(
      `Points can pay for at most ${cfg.max_redeem_percent}% of a sale. The most that can be used here is ${most} points`,
      { max_points: most },
      'above_max_redeem'
    );
  }
  return { points: asked, value: valueOf(asked, cfg) };
}

/** Takes the points off the customer once the sale exists. */
async function recordRedeem(db, user, { customer_id, sale, points, value }) {
  return post(db, {
    customer_id,
    sale_id: sale.id,
    entry_type: 'redeem',
    points: -points,
    note: `${sale.sale_number} (KES ${value.toFixed(2)} off)`,
    created_by: user ? user.id : null,
  });
}

// ---------- earning ----------

/**
 * Gives the points for a completed sale. Safe to call more than once: a sale earns only once.
 * Returns the points earned (0 when the shop has loyalty off, there is no customer, or nothing was spent).
 */
async function earnForSale(db, user, saleId, cfg) {
  const { rows } = await db.query(
    'SELECT id, sale_number, sale_type, status, customer_id, total FROM sales WHERE id = $1',
    [saleId]
  );
  const sale = rows[0];
  if (!sale || !sale.customer_id || sale.sale_type !== 'sale' || sale.status !== 'completed') return 0;

  const config = cfg || (await getConfig(db));
  if (!config.enabled) return 0;

  const { rows: done } = await db.query(
    `SELECT 1 FROM loyalty_transactions WHERE sale_id = $1 AND entry_type = 'earn' LIMIT 1`,
    [sale.id]
  );
  if (done.length) return 0;

  // what went on credit has not been paid yet, so it does not earn
  const { rows: credit } = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS amount FROM payments
      WHERE sale_id = $1 AND method = 'credit' AND status = 'completed'`,
    [sale.id]
  );
  const paid = round2(Number(sale.total) - Number(credit[0].amount));
  const points = pointsFor(paid, config);
  if (points <= 0) return 0;

  // a customer deleted since the sale was rung up simply earns nothing: never fail a payment callback over points
  if (!(await lockCustomer(db, sale.customer_id))) return 0;

  const entry = await post(db, {
    customer_id: sale.customer_id,
    sale_id: sale.id,
    entry_type: 'earn',
    points,
    note: sale.sale_number,
    created_by: user ? user.id : null,
  });
  return entry ? Number(entry.points) : 0;
}

// ---------- void and refund ----------

/**
 * Undoes `share` (0 to 1) of what a sale did to the customer's points: takes back points earned and
 * gives back points used. Call with share 1 for a void, or the cumulative refunded share for a refund.
 * Works from the ledger, so calling it twice with the same share changes nothing the second time.
 */
async function reverseSale(db, user, { sale_id, customer_id, share = 1, note }) {
  if (!customer_id || !(await lockCustomer(db, customer_id))) return;
  const { rows } = await db.query(
    `SELECT entry_type, COALESCE(SUM(points), 0) AS points FROM loyalty_transactions
      WHERE sale_id = $1 AND entry_type IN ('earn', 'redeem', 'reverse_earn', 'reverse_redeem')
      GROUP BY entry_type`,
    [sale_id]
  );
  const sum = Object.fromEntries(rows.map((r) => [r.entry_type, Number(r.points)]));
  const earned = sum.earn || 0;
  const reversedEarn = -(sum.reverse_earn || 0);
  const used = -(sum.redeem || 0);
  const restored = sum.reverse_redeem || 0;
  const fraction = Math.min(Math.max(Number(share) || 0, 0), 1);

  const takeBack = Math.min(Math.max(Math.round(earned * fraction) - reversedEarn, 0), earned - reversedEarn);
  if (takeBack > 0) {
    await post(db, {
      customer_id, sale_id, entry_type: 'reverse_earn', points: -takeBack, note, created_by: user ? user.id : null, allowShort: true,
    });
  }
  const giveBack = Math.min(Math.max(Math.round(used * fraction) - restored, 0), used - restored);
  if (giveBack > 0) {
    await post(db, {
      customer_id, sale_id, entry_type: 'reverse_redeem', points: giveBack, note, created_by: user ? user.id : null,
    });
  }
}

// ---------- manual changes, history, receipts ----------

/** Owner or manager adds or removes points by hand. `points` is signed and non-zero. */
async function adjust(db, user, { customer_id, points, note }) {
  const delta = Number(points);
  if (!Number.isInteger(delta) || delta === 0) throw ApiError.unprocessable('Points must be a whole number, not 0');
  if (!note || !String(note).trim()) throw ApiError.unprocessable('A reason is required');
  return post(db, {
    customer_id, entry_type: 'adjustment', points: delta, note: String(note).trim(), created_by: user ? user.id : null,
  });
}

/** What a sale did for the customer, for the receipt and the till: { earned, redeemed, balance } or null. */
async function saleSummary(db, saleId) {
  const { rows } = await db.query(
    `SELECT s.customer_id, c.loyalty_points,
            COALESCE(SUM(t.points) FILTER (WHERE t.entry_type = 'earn'), 0) AS earned,
            COALESCE(-SUM(t.points) FILTER (WHERE t.entry_type = 'redeem'), 0) AS redeemed
       FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       LEFT JOIN loyalty_transactions t ON t.sale_id = s.id
      WHERE s.id = $1
      GROUP BY s.customer_id, c.loyalty_points`,
    [saleId]
  );
  const r = rows[0];
  if (!r || !r.customer_id) return null;
  const earned = Number(r.earned);
  const redeemed = Number(r.redeemed);
  if (!earned && !redeemed) return null;
  return { earned, redeemed, balance: Number(r.loyalty_points) || 0 };
}

module.exports = {
  DEFAULTS,
  configFrom,
  validateConfig,
  getConfig,
  pointsFor,
  valueOf,
  maxRedeemable,
  prepareRedeem,
  recordRedeem,
  earnForSale,
  reverseSale,
  adjust,
  saleSummary,
  EPS,
};
