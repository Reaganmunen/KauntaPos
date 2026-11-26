'use strict';

const ApiError = require('../utils/ApiError');

const isProd = () => process.env.NODE_ENV === 'production';

// "Key (tenant_id, sku)=(...) already exists." -> ['sku']
function columnsFromDetail(detail) {
  const match = /Key \(([^)]+)\)=/.exec(detail || '');
  if (!match) return [];
  return match[1].split(',').map((c) => c.trim()).filter((c) => c !== 'tenant_id');
}


const humanize = (col) => {
  const t = String(col || '').replace(/_/g, ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
};

// CHECK constraints we know by name -> the exact thing the person should fix.
const FRIENDLY_CHECKS = {
  promotions_name_check: 'The offer name must be between 1 and 80 characters',
  promotions_buy_qty_check: 'The quantity to buy must be at least 1',
  promotions_get_qty_check: 'The free quantity must be at least 1',
  promotions_limit_per_sale_check: 'The limit per sale must be at least 1',
  promotions_bundle_qty_check: 'A bundle needs at least 2 items',
  promotions_bundle_price_check: 'The bundle price cannot be negative',
  promotions_percent_off_check: 'Percent off must be more than 0 and at most 100',
  promotions_amount_off_check: 'Amount off must be more than 0',
  variant_barcodes_barcode_check: 'A barcode must be between 4 and 32 characters',
  variant_barcodes_pack_quantity_check: 'Units in the pack must be more than 0',
  product_variants_scale_plu_digits: 'A scale code is digits only, up to 8 of them',
  chat_messages_body_check: 'A message must be between 1 and 2000 characters',
};
const MONEY_LIKE = /(amount|price|cost|total|fee|balance|limit|discount|tax|rate|float|quantity|qty|stock|points|paid|due|days|minutes)/;

/** A failed CHECK constraint -> a message that names the field when we can tell which one it was. */
function checkMessage(err) {
  const name = err.constraint || '';
  if (FRIENDLY_CHECKS[name]) return FRIENDLY_CHECKS[name];
  // Postgres names an inline CHECK "<table>_<column>_check"
  let col = name.replace(/_check\d*$/, '');
  col = err.table && col.startsWith(`${err.table}_`) ? col.slice(err.table.length + 1) : '';
  if (!col || /(^|_)id$/.test(col)) return 'One of the values is not allowed. Check the amounts and quantities.';
  return MONEY_LIKE.test(col)
    ? `${humanize(col)} has a value that is not allowed. Amounts and quantities cannot be negative.`
    : `${humanize(col)} has a value that is not allowed.`;
}

// Columns the person never types: if one of these is missing it is a bug on our side, not a form mistake.
const INTERNAL_COLUMNS = /^(id|tenant_id|created_by|updated_by|branch_id|.*_at)$/;

/** Turns a PostgreSQL error into a friendly ApiError, or null when it is a genuine bug. */
function fromPostgres(err) {
  switch (err.code) {
    case '23505': {
      const fields = columnsFromDetail(err.detail);
      const label = fields.map((f) => f.replace(/_/g, ' ')).join(' + ');
      const nameable = fields.length > 0 && !fields.some((f) => /(^|_)id$/.test(f));
      return new ApiError(
        409,
        nameable ? `Another record with the same ${label} already exists` : 'This record already exists',
        undefined,
        'duplicate'
      );
    }
    case '23503':
      if (/still referenced/i.test(err.detail || '')) {
        return new ApiError(409, 'This record is in use and cannot be removed. Deactivate it instead.', undefined, 'in_use');
      }
      return new ApiError(422, 'A linked record (such as a product, customer or branch) does not exist', undefined, 'invalid_reference');
    case '23502':
      if (!err.column || INTERNAL_COLUMNS.test(err.column)) return null; // our bug, not the person's mistake
      return new ApiError(422, `${humanize(err.column)} is required`);
    case '23514':
      return new ApiError(422, checkMessage(err), undefined, 'value_not_allowed');
    case '22P02':
    case '22007':
    case '22008':
      return new ApiError(400, 'One of the values has the wrong format', undefined, 'bad_format');
    case '22003':
      return new ApiError(422, 'A number is too large');
    case '22001':
      return new ApiError(422, 'A text value is too long');
    case '42501': // row-level security: touching another shop's data (or none selected)
      return new ApiError(403, 'You do not have access to that record');
    case '40001': // serialization failure
    case '40P01': // deadlock
      return new ApiError(503, 'The system was busy. Please try again.', undefined, 'retry');
    case '55P03': // lock not available
      return new ApiError(409, 'Someone else is changing this record right now. Try again.', undefined, 'locked');
    default:
      return null;
  }
}

const SERVICE_DOWN_MESSAGE = 'The service is temporarily unavailable. Please try again in a few minutes.';
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE']);
// 28xxx = invalid authorization (wrong DB password), 3D000 = database missing, 08xxx = connection failures,
// 53300 = too many connections, 57P0x = server shutting down or starting up
const DB_DOWN_CODES = new Set(['28P01', '28000', '3D000', '53300', '57P01', '57P02', '57P03', '08000', '08001', '08003', '08004', '08006']);

/** The database or network is unreachable or misconfigured. Never a person's mistake, never shown in detail. */
function isInfrastructureError(err) {
  if (DB_DOWN_CODES.has(err.code) || NETWORK_CODES.has(err.code)) return true;
  return /password authentication failed|no pg_hba\.conf entry|connection terminated|timeout exceeded when trying to connect|ECONNREFUSED|self.signed certificate|SSL/i.test(err.message || '');
}

function toApiError(err) {
  if (err instanceof ApiError) return err;

  // body-parser
  if (err.type === 'entity.parse.failed') return new ApiError(400, 'The request body is not valid JSON', undefined, 'bad_json');
  if (err.type === 'entity.too.large') return new ApiError(413, 'The request is too large', undefined, 'payload_too_large');

  // jsonwebtoken
  if (err.name === 'TokenExpiredError') return new ApiError(401, 'Your session has expired', undefined, 'token_expired');
  if (err.name === 'JsonWebTokenError' || err.name === 'NotBeforeError') {
    return new ApiError(401, 'Your session is not valid. Please log in again.', undefined, 'invalid_token');
  }

  // any other 4xx raised by a library (bad charset, aborted request, ...): never pass its text on
  const libStatus = err.status || err.statusCode;
  if (!err.code && Number.isInteger(libStatus) && libStatus >= 400 && libStatus < 500) {
    return new ApiError(libStatus, 'The request could not be processed', undefined, 'bad_request');
  }

  if (isInfrastructureError(err)) return new ApiError(503, SERVICE_DOWN_MESSAGE, undefined, 'service_unavailable');

  // PostgreSQL SQLSTATE codes are 5 characters
  if (typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) return fromPostgres(err);

  return null;
}

function notFound(req, res, next) {
  next(ApiError.notFound('That page or action does not exist', undefined, 'route_not_found'));
}

const GENERIC_MESSAGE = 'Something went wrong on our side. Please try again.';

/** Full detail goes to the server log only, never to the response. */
function logError(err, req, { level = 'error' } = {}) {
  const isPg = typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code);
  console[level === 'warn' ? 'warn' : 'error'](
    JSON.stringify({
      t: new Date().toISOString(),
      level,
      id: req && req.id,
      method: req && req.method,
      path: req && req.originalUrl ? req.originalUrl.split('?')[0] : undefined,
      tenant: (req && req.tenantId) || null,
      user: (req && req.user && req.user.id) || null,
      message: err.message,
      code: err.code,
      // which rule or column the database refused (no row values: they can be personal data)
      constraint: isPg ? err.constraint : undefined,
      table: isPg ? err.table : undefined,
      column: isPg ? err.column : undefined,
      stack: isProd() ? undefined : err.stack,
    })
  );
}

/**
 * For code that reports a failure inside a normal 200 response (a bulk import row, an offline sale):
 * returns { status, code, message } that is safe to show. Anything unexpected becomes the generic message.
 */
function publicError(err, req) {
  const apiError = toApiError(err);
  if (!apiError) {
    logError(err, req);
    return { status: 500, code: 'server_error', message: GENERIC_MESSAGE };
  }
  if (apiError.status >= 500 || (typeof err.code === 'string' && err.code !== apiError.code)) logError(err, req, { level: 'warn' });
  return { status: apiError.status, code: apiError.code, message: apiError.message };
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  let apiError = toApiError(err);
  const unexpected = !apiError;
  if (unexpected) apiError = new ApiError(500, GENERIC_MESSAGE, undefined, 'server_error');

  if (unexpected || apiError.status >= 500) {
    logError(err, req);
  } else if (!(err instanceof ApiError)) {
    logError(err, req, { level: 'warn' }); // a database rule turned into a friendly message: keep the real reason in the log
  }

  if (apiError.status === 429 && apiError.retryAfter) res.setHeader('Retry-After', String(apiError.retryAfter));

  const body = {
    success: false,
    error: {
      message: apiError.message,
      code: apiError.code,
      request_id: req.id,
    },
  };
  if (apiError.details !== undefined) body.error.details = apiError.details;
  // Developer-only: set ERROR_DEBUG=true in .env to see the real message in the API response. Ignored in production.
  if (!isProd() && process.env.ERROR_DEBUG === 'true' && (unexpected || apiError.status >= 500)) body.error.debug = err.message;
  return res.status(apiError.status).json(body);
}

module.exports = { notFound, errorHandler, publicError };
