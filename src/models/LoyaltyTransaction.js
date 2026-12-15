'use strict';

const BaseModel = require('./BaseModel');

/**
 * Every change to customers.loyalty_points. Written only by LoyaltyService, which keeps the
 * customer's balance and this ledger in step inside the same transaction.
 *   points is signed: + adds to the customer, - takes away.
 */
class LoyaltyTransaction extends BaseModel {
  static table = 'loyalty_transactions';
  static columns = ['customer_id', 'sale_id', 'entry_type', 'points', 'balance_after', 'note', 'created_by'];
  static defaultOrder = 'created_at DESC';

  static async history(db, customerId, { limit = 100 } = {}) {
    const { rows } = await db.query(
      `SELECT t.*, s.sale_number
         FROM loyalty_transactions t
         LEFT JOIN sales s ON s.id = t.sale_id
        WHERE t.customer_id = $1
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT $2`,
      [customerId, limit]
    );
    return rows;
  }
}

module.exports = LoyaltyTransaction;
