/* Offline selling for the till: window.KOffline.  Load after app.js, before pos.js.

   What it does
   - Registers the service worker (sw.js) so the till page opens with no internet.
   - Keeps a copy of each branch's catalogue, offers, tax settings and shop details in IndexedDB,
     so the till can search, price and print while offline.
   - Keeps a queue ("outbox") of sales made offline. Each one has its own client_uuid, so sending it twice
     can never create two sales (the server's POST /sync/sales is idempotent).
   - Knows whether the server can be reached (navigator.onLine is not enough, so it also pings /health),
     and sends the queue by itself as soon as the connection is back.

   Main calls
     KOffline.isOffline()                       true when the server cannot be reached
     KOffline.onChange(fn)                      fn() runs when online/offline or the queue changes
     KOffline.saveCatalog(branch, data)         store GET /sync/catalog (replaces that branch's copy)
     KOffline.loadCatalog(branch)               -> { items, meta } or null when nothing is saved
     KOffline.applyPending(branch, items)       takes unsynced offline sales off the stock shown
     KOffline.adjustStock(branch, lines)        lowers the saved stock after an offline sale
     KOffline.setMeta(key, value) / getMeta(key) small saved values (branches, categories, till)
     KOffline.queueSale(entry)                  add an offline sale to the outbox
     KOffline.list() / count()                  what is waiting
     KOffline.retry(id) / discard(id) / claim(id)
     KOffline.sync({ all })                     send the queue now -> { saved, failed, waiting, offline }  */
(function () {
  'use strict';
  var K = window.KApp; if (!K) return;
  var API = (window.KAUNTA_CONFIG && window.KAUNTA_CONFIG.API) || '/api';
  var DB_NAME = 'kaunta-offline', DB_VER = 1, BATCH = 100;

  /* ---------- service worker ---------- */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () { /* the till still works online */ }); });
  }

  /* ---------- IndexedDB ---------- */
  var dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      if (!window.indexedDB) return reject(new Error('This browser cannot save data for offline use.'));
      var r;
      try { r = indexedDB.open(DB_NAME, DB_VER); } catch (e) { return reject(e); }
      r.onupgradeneeded = function () {
        var db = r.result;
        if (!db.objectStoreNames.contains('catalog')) db.createObjectStore('catalog', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'client_uuid' });
      };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error || new Error('Could not open offline storage.')); };
      r.onblocked = function () { reject(new Error('Offline storage is busy. Close other Kaunta tabs and reload.')); };
    });
    dbp.catch(function () { dbp = null; });
    return dbp;
  }
  /* run(stores, mode, fn): fn(tx) may return a value or a promise; resolves after the transaction commits. */
  function run(stores, mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(stores, mode), out;
        t.oncomplete = function () { resolve(out); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error || new Error('Offline storage stopped.')); };
        try { Promise.resolve(fn(t)).then(function (v) { out = v; }, function (e) { try { t.abort(); } catch (x) { /* done */ } reject(e); }); } catch (e) { try { t.abort(); } catch (x) { /* done */ } reject(e); }
      });
    });
  }
  function rq(request) { return new Promise(function (res, rej) { request.onsuccess = function () { res(request.result); }; request.onerror = function () { rej(request.error); }; }); }
  function range(branch) { return IDBKeyRange.bound(branch + '|', branch + '|￿'); }
  function isTracked(it) { return it.track_stock !== false && it.product_type !== 'service'; }

  /* ---------- meta (small saved values) ---------- */
  function setMeta(key, value) { return run(['meta'], 'readwrite', function (t) { t.objectStore('meta').put({ key: key, value: value }); }).catch(function () { /* optional */ }); }
  function getMeta(key) { return run(['meta'], 'readonly', function (t) { return rq(t.objectStore('meta').get(key)); }).then(function (r) { return r ? r.value : null; }).catch(function () { return null; }); }

  /* ---------- catalogue copy ---------- */
  function saveCatalog(branch, d) {
    var items = ((d && d.items) || []).filter(function (i) { return !i.removed; });
    var meta = {
      server_time: d && d.server_time, saved_at: new Date().toISOString(), count: items.length, truncated: Boolean(d && d.truncated),
      promotions: (d && d.promotions) || [], scale_barcode: (d && d.scale_barcode) || null,
      pricing: (d && d.pricing) || null, business: (d && d.business) || null
    };
    return run(['catalog', 'meta'], 'readwrite', function (t) {
      var s = t.objectStore('catalog');
      s.delete(range(branch));
      items.forEach(function (it) { it.key = branch + '|' + it.variant_id; it.branch_id = branch; s.put(it); });
      t.objectStore('meta').put({ key: 'catalog:' + branch, value: meta });
    }).catch(function () { /* a full disk or private mode must not stop selling */ });
  }
  function loadCatalog(branch) {
    return run(['catalog', 'meta'], 'readonly', function (t) {
      return Promise.all([rq(t.objectStore('meta').get('catalog:' + branch)), rq(t.objectStore('catalog').getAll(range(branch)))]);
    }).then(function (r) {
      var meta = r[0] && r[0].value; if (!meta) return null;
      return { meta: meta, items: (r[1] || []).map(function (i) { delete i.key; return i; }) };
    }).catch(function () { return null; });
  }
  /* After an offline sale the saved stock goes down too, so a reload while still offline does not "restore" it. */
  function adjustStock(branch, lines) {
    return run(['catalog'], 'readwrite', function (t) {
      var s = t.objectStore('catalog');
      lines.forEach(function (l) {
        rq(s.get(branch + '|' + l.variant_id)).then(function (it) {
          if (it && isTracked(it)) { it.quantity_on_hand = (Number(it.quantity_on_hand) || 0) - l.qty; s.put(it); }
        });
      });
    }).catch(function () { /* optional */ });
  }
  /* The server's stock does not include sales still waiting in the outbox, so take them off what the till shows. */
  function applyPending(branch, items) {
    return list().then(function (rows) {
      var used = {};
      rows.forEach(function (r) {
        if (String(r.branch_id) !== String(branch)) return;
        (r.payload.items || []).forEach(function (l) { used[l.variant_id] = (used[l.variant_id] || 0) + (Number(l.quantity) || 0); });
      });
      items.forEach(function (it) { if (used[it.variant_id] && isTracked(it)) it.quantity_on_hand = (Number(it.quantity_on_hand) || 0) - used[it.variant_id]; });
      return items;
    });
  }

  /* ---------- connection state ---------- */
  var offline = typeof navigator.onLine === 'boolean' ? !navigator.onLine : false;
  var listeners = [], waiting = 0, syncing = false, lastSync = null;
  function emit() { listeners.forEach(function (fn) { try { fn(); } catch (e) { /* a listener must not break the others */ } }); }
  function onChange(fn) { listeners.push(fn); }
  function setOffline(v) { v = Boolean(v); if (v === offline) return; offline = v; emit(); if (!offline) sync(); }
  function isOffline() { return offline; }

  /* navigator.onLine only says there is a network card. Ask the server itself. */
  function probe() {
    if (document.hidden) return Promise.resolve();
    var ctl = window.AbortController ? new AbortController() : null, timer = ctl ? setTimeout(function () { ctl.abort(); }, 6000) : null;
    return fetch(API + '/health', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { setOffline(!(r && (r.ok || r.status < 500))); })
      .catch(function () { setOffline(true); })
      .then(function () { if (timer) clearTimeout(timer); });
  }
  window.addEventListener('offline', function () { setOffline(true); });
  window.addEventListener('online', function () { probe(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) probe(); });
  setInterval(function () { probe().then(function () { if (!offline && waiting) sync(); }); }, 20000);

  /* ---------- outbox ---------- */
  /* entry: { client_uuid, branch_id, payload, receipt, total, sold_at } */
  function queueSale(entry) {
    var u = K.session && K.session.user || {};
    var row = {
      client_uuid: entry.client_uuid, branch_id: entry.branch_id, payload: entry.payload, receipt: entry.receipt || null,
      total: Number(entry.total) || 0, method: entry.method || '', lines: (entry.payload.items || []).length,
      sold_at: entry.sold_at || new Date().toISOString(), created_at: Date.now(),
      user_id: u.id || null, user_name: u.full_name || u.name || '', status: 'pending', error: '', attempts: 0
    };
    return run(['outbox'], 'readwrite', function (t) { t.objectStore('outbox').put(row); }).then(function () { return refreshCount(); }).then(function () { return row; });
  }
  function list() {
    return run(['outbox'], 'readonly', function (t) { return rq(t.objectStore('outbox').getAll()); })
      .then(function (rows) { return (rows || []).sort(function (a, b) { return a.created_at - b.created_at; }); })
      .catch(function () { return []; });
  }
  function put(row) { return run(['outbox'], 'readwrite', function (t) { t.objectStore('outbox').put(row); }); }
  function remove(id) { return run(['outbox'], 'readwrite', function (t) { t.objectStore('outbox').delete(id); }); }
  function refreshCount() { return list().then(function (rows) { var n = rows.length; if (n !== waiting) { waiting = n; } emit(); return n; }); }
  function count() { return waiting; }
  function find(id) { return list().then(function (rows) { return rows.filter(function (r) { return r.client_uuid === id; })[0]; }); }

  function retry(id) { return find(id).then(function (r) { if (!r) return; r.status = 'pending'; r.error = ''; return put(r); }).then(refreshCount).then(function () { return sync({ all: true }); }); }
  function discard(id) { return remove(id).then(refreshCount); }
  /* a sale made under another cashier's sign-in: send it under mine */
  function claim(id) {
    var u = K.session && K.session.user || {};
    return find(id).then(function (r) { if (!r) return; r.user_id = u.id || null; r.user_name = u.full_name || u.name || ''; return put(r); }).then(refreshCount).then(function () { return sync(); });
  }

  /* Sends waiting sales, a branch at a time, up to 100 per request. Sales made under another sign-in are left for that
     person (their name stays on the sale) unless opts.all is set. */
  async function sync(opts) {
    opts = opts || {};
    if (syncing) return { saved: 0, failed: 0, waiting: waiting, offline: offline, busy: true };
    syncing = true; emit();
    var saved = 0, failed = 0, me = K.session && K.session.user && K.session.user.id;
    try {
      var rows = (await list()).filter(function (r) { return r.status === 'pending' && (opts.all || !r.user_id || !me || r.user_id === me); });
      var byBranch = {};
      rows.forEach(function (r) { (byBranch[r.branch_id] = byBranch[r.branch_id] || []).push(r); });
      var branches = Object.keys(byBranch);
      for (var b = 0; b < branches.length; b++) {
        var queue = byBranch[branches[b]];
        for (var i = 0; i < queue.length; i += BATCH) {
          var chunk = queue.slice(i, i + BATCH), d;
          try {
            d = await K.api('POST', '/sync/sales', { sales: chunk.map(function (r) { return Object.assign({}, r.payload, { client_uuid: r.client_uuid, branch_id: r.branch_id, sold_at: r.sold_at }); }) }, { 'X-Branch-Id': branches[b] }, { timeout: 60000 });
          } catch (ex) {
            if (ex.offline) { setOffline(true); b = branches.length; break; }
            /* the server answered but refused the whole batch (no permission, a bug, maintenance): keep everything and say why */
            for (var k = 0; k < chunk.length; k++) { chunk[k].error = window.KSafe(ex.message) || 'The server did not accept this sale yet.'; chunk[k].attempts++; if (ex.status && ex.status < 500 && ex.status !== 429) chunk[k].status = 'failed'; await put(chunk[k]); }
            if (!ex.status || ex.status >= 500 || ex.status === 429) { b = branches.length; break; }
            failed += chunk.length; continue;
          }
          var byId = {}; ((d && d.results) || []).forEach(function (x) { if (x.client_uuid) byId[x.client_uuid] = x; });
          for (var j = 0; j < chunk.length; j++) {
            var r = chunk[j], res = byId[r.client_uuid];
            if (res && res.ok) { await remove(r.client_uuid); saved++; continue; }
            r.attempts++;
            r.error = (res && res.error) || 'The server did not confirm this sale.';
            /* 5xx and 429 are the server's trouble, not the sale's: try again later. Anything else needs a person to look. */
            if (res && res.code && res.code < 500 && res.code !== 429) { r.status = 'failed'; failed++; }
            await put(r);
          }
        }
      }
      if (saved || failed) lastSync = { at: Date.now(), saved: saved, failed: failed };
    } finally { syncing = false; await refreshCount(); }
    return { saved: saved, failed: failed, waiting: waiting, offline: offline };
  }

  refreshCount().then(function () { if (!offline && waiting) sync(); });
  probe();

  window.KOffline = {
    isOffline: isOffline, onChange: onChange, probe: probe, setOffline: setOffline,
    saveCatalog: saveCatalog, loadCatalog: loadCatalog, applyPending: applyPending, adjustStock: adjustStock,
    setMeta: setMeta, getMeta: getMeta,
    queueSale: queueSale, list: list, count: count, retry: retry, discard: discard, claim: claim, sync: sync,
    isSyncing: function () { return syncing; }, lastSync: function () { return lastSync; }
  };
})();
