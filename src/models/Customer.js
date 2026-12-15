'use strict';

const BaseModel = require('./BaseModel');

class Customer extends BaseModel {
  static table = 'customers';
  static softDelete = true;
  // balance is NOT writable: it is maintained by customer_ledger entries (database trigger)
  static nonNegative = ['credit_limit'];
  static columns = [
    'name', 'phone', 'email', 'kra_pin', 'address', 'price_list_id',
    'credit_limit', 'notes', 'is_active',
  ];
  // loyalty_points is NOT writable: it is maintained by LoyaltyService (every change is a loyalty_transactions row)
  static defaultOrder = 'name ASC';

  /** Finds a customer by phone, whether it was saved as 0712..., +254712... or 254712... */
  static async findByPhone(db, phone) {
    const exact = await this.findOne(db, { phone });
    if (exact) return exact;
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 9) return null;
    const { rows } = await db.query(
      `SELECT * FROM customers
        WHERE deleted_at IS NULL AND phone IS NOT NULL
          AND right(regexp_replace(phone, '\\D', '', 'g'), 9) = $1
        ORDER BY created_at LIMIT 1`,
      [digits.slice(-9)]
    );
    return rows[0] || null;
  }

  /** Kenyan mobile number as 07XXXXXXXX or 01XXXXXXXX, or null if it is not one. */
  static normalizePhone(phone) {
    const m = String(phone || '').replace(/[\s()+-]/g, '').match(/^(?:254|0)?([17]\d{8})$/);
    return m ? `0${m[1]}` : null;
  }

  /**
   * The customer with this phone, created if there is none. Returns null for a number that is not valid.
   * The lock stops two tills creating the same person at once (it lasts until the transaction ends).
   */
  static async findOrCreateByPhone(db, phone, name) {
    const clean = this.normalizePhone(phone);
    if (!clean) return null;
    await db.query(`SELECT pg_advisory_xact_lock(hashtext(current_tenant_id()::text || ':' || $1))`, [clean]);
    const existing = await this.findByPhone(db, clean);
    if (existing) return existing;
    return this.create(db, { name: String(name || '').trim() || clean, phone: clean });
  }

  static async search(db, { q, only_owing = false, page = 1, limit = 25 } = {}) {
    const where = ['deleted_at IS NULL'];
    const values = [];
    if (q) {
      values.push(this.like(q));
      where.push(`(name ILIKE $${values.length} OR phone ILIKE $${values.length})`);
    }
    if (only_owing) where.push('balance > 0');
    return this.runPaged(db, {
      select: '*',
      from: 'customers',
      where,
      values,
      order: 'name ASC',
      page,
      limit,
    });
  }

  /** Can this customer take `amount` more on credit? */
  static canExtendCredit(customer, amount) {
    if (!customer) return false;
    return Number(customer.balance) + Number(amount) <= Number(customer.credit_limit);
  }

  static async totalOwed(db) {
    const { rows } = await db.query(
      'SELECT COALESCE(SUM(balance), 0) AS total FROM customers WHERE balance > 0 AND deleted_at IS NULL'
    );
    return rows[0].total;
  }
}

module.exports = Customer;
