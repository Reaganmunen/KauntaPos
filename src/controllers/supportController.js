'use strict';

/** Support inbox. Shops ask (tenant side); the super admin answers (platform side, admin connection). */
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { ok, created } = require('../utils/respond');
const { requireFields } = require('../utils/validate');
const { run } = require('../utils/context');
const { withAdmin } = require('../config/database');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (req) => {
  if (!UUID_RE.test(req.params.id)) throw ApiError.notFound('Conversation not found');
  return req.params.id;
};
const text = (v, max, label) => {
  const t = String(v || '').trim();
  if (!t) throw ApiError.unprocessable(`${label} is required`);
  if (t.length > max) throw ApiError.unprocessable(`${label} can be up to ${max} characters`);
  return t;
};

async function addMessage(db, thread, sender, author, body) {
  await db.query('INSERT INTO support_messages (tenant_id, thread_id, sender, author_name, body) VALUES ($1, $2, $3, $4, $5)', [thread.tenant_id, thread.id, sender, author, body]);
  const unread = sender === 'shop' ? 'unread_admin = unread_admin + 1' : 'unread_shop = unread_shop + 1';
  await db.query(`UPDATE support_threads SET ${unread}, status = 'open', last_message_at = now(), last_message_preview = $2 WHERE id = $1`, [thread.id, body.slice(0, 120)]);
}

// ---------- shop side: /tenant/support ----------
exports.shopList = asyncHandler(async (req, res) => {
  const rows = await run(req, async (db) => (await db.query('SELECT * FROM support_threads ORDER BY last_message_at DESC LIMIT 50')).rows);
  return ok(res, rows);
});
exports.shopGet = asyncHandler(async (req, res) => {
  const data = await run(req, async (db) => {
    const t = (await db.query('SELECT * FROM support_threads WHERE id = $1', [idOf(req)])).rows[0];
    if (!t) return null;
    await db.query('UPDATE support_threads SET unread_shop = 0 WHERE id = $1', [t.id]);
    return { thread: { ...t, unread_shop: 0 }, messages: (await db.query('SELECT sender, author_name, body, created_at FROM support_messages WHERE thread_id = $1 ORDER BY seq', [t.id])).rows };
  });
  if (!data) throw ApiError.notFound('Conversation not found');
  return ok(res, data);
});
exports.shopAsk = asyncHandler(async (req, res) => {
  requireFields(req.body, ['subject', 'body']);
  const subject = text(req.body.subject, 120, 'Subject');
  const body = text(req.body.body, 2000, 'Message');
  const out = await run(req, async (db) => {
    const t = (await db.query('INSERT INTO support_threads (subject, asked_by) VALUES ($1, $2) RETURNING *', [subject, req.user.name || req.user.email || null])).rows[0];
    await addMessage(db, t, 'shop', req.user.name || 'Shop', body);
    return t;
  });
  return created(res, { id: out.id });
});
exports.shopReply = asyncHandler(async (req, res) => {
  const body = text(req.body && req.body.body, 2000, 'Message');
  await run(req, async (db) => {
    const t = (await db.query('SELECT * FROM support_threads WHERE id = $1 FOR UPDATE', [idOf(req)])).rows[0];
    if (!t) throw ApiError.notFound('Conversation not found');
    await addMessage(db, t, 'shop', req.user.name || 'Shop', body);
  });
  return ok(res, { sent: true });
});

// ---------- platform side: /platform/support ----------
exports.adminList = asyncHandler(async (req, res) => {
  const status = req.query.status === 'closed' ? 'closed' : 'open';
  const rows = await withAdmin(async (db) => (await db.query(
    `SELECT s.*, t.name AS tenant_name, t.slug AS tenant_slug FROM support_threads s JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status = $1 ORDER BY s.unread_admin DESC, s.last_message_at DESC LIMIT 100`, [status])).rows);
  return ok(res, rows);
});
exports.adminGet = asyncHandler(async (req, res) => {
  const data = await withAdmin(async (db) => {
    const t = (await db.query('SELECT s.*, t.name AS tenant_name FROM support_threads s JOIN tenants t ON t.id = s.tenant_id WHERE s.id = $1', [idOf(req)])).rows[0];
    if (!t) return null;
    await db.query('UPDATE support_threads SET unread_admin = 0 WHERE id = $1', [t.id]);
    return { thread: t, messages: (await db.query('SELECT sender, author_name, body, created_at FROM support_messages WHERE thread_id = $1 ORDER BY seq', [t.id])).rows };
  });
  if (!data) throw ApiError.notFound('Conversation not found');
  return ok(res, data);
});
exports.adminReply = asyncHandler(async (req, res) => {
  const body = text(req.body && req.body.body, 2000, 'Message');
  await withAdmin(async (db) => {
    const t = (await db.query('SELECT * FROM support_threads WHERE id = $1 FOR UPDATE', [idOf(req)])).rows[0];
    if (!t) throw ApiError.notFound('Conversation not found');
    await addMessage(db, t, 'staff', (req.admin && req.admin.full_name) || 'Kaunta support', body);
  });
  return ok(res, { sent: true });
});
exports.adminSetStatus = asyncHandler(async (req, res) => {
  const status = req.body && req.body.status === 'closed' ? 'closed' : 'open';
  const row = await withAdmin(async (db) => (await db.query('UPDATE support_threads SET status = $2 WHERE id = $1 RETURNING id', [idOf(req), status])).rows[0]);
  if (!row) throw ApiError.notFound('Conversation not found');
  return ok(res, { status });
});
