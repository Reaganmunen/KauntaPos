'use strict';

const ApiError = require('./ApiError');

function requireFields(obj, fields) {
  const missing = fields.filter(
    (f) => !obj || obj[f] === undefined || obj[f] === null || obj[f] === ''
  );
  if (missing.length) {
    throw ApiError.unprocessable(`Missing required field(s): ${missing.join(', ')}`, { missing });
  }
}

function oneOf(value, allowed, name) {
  if (!allowed.includes(value)) {
    throw ApiError.unprocessable(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

/** 'cost_price' -> 'Cost price' */
function humanize(name) {
  const t = String(name || '').replace(/_/g, ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Value';
}

function toNumber(value, name) {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '') || typeof value === 'boolean' || Array.isArray(value) || typeof value === 'object') {
    throw ApiError.unprocessable(`${humanize(name)} must be a number`, undefined, 'invalid_number');
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw ApiError.unprocessable(`${humanize(name)} must be a number`, undefined, 'invalid_number');
  return n;
}

function positive(value, name) {
  const n = toNumber(value, name);
  if (n <= 0) throw ApiError.unprocessable(`${humanize(name)} must be greater than 0`, undefined, 'invalid_number');
  return n;
}

/** A number that may be 0 but never negative (prices, costs, fees, quantities, limits). */
function nonNegative(value, name) {
  const n = toNumber(value, name);
  if (n < 0) throw ApiError.unprocessable(`${humanize(name)} cannot be negative`, undefined, 'negative_value');
  return n;
}

/** A percentage from 0 to 100. */
function percent(value, name) {
  const n = toNumber(value, name);
  if (n < 0 || n > 100) throw ApiError.unprocessable(`${humanize(name)} must be between 0 and 100`, undefined, 'invalid_number');
  return n;
}

function nonEmptyArray(value, name) {
  if (!Array.isArray(value) || value.length === 0) {
    throw ApiError.unprocessable(`${name} must be a non-empty array`);
  }
  return value;
}

function pick(obj, keys) {
  const out = {};
  for (const key of keys) {
    if (obj && obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}

module.exports = { requireFields, oneOf, positive, nonNegative, percent, humanize, nonEmptyArray, pick };
