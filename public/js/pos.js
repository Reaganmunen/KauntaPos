/* The till. Loads the branch's catalogue once (GET /sync/catalog), searches it on the device, keeps the
   cart in memory, and sends ONE request per sale (POST /sales) with the payment already attached.
   The server prices the sale (price lists, tax, discounts), so the total shown here is a preview;
   if the server's total differs, the cashier is told before anything is recorded.
   M-Pesa is taken by receipt code (the customer's SMS). Pay-on-phone (STK push) needs the sale to
   exist before it is paid, which this screen does not do yet.

   Weighed items (sugar, rice, vegetables): a product flagged sold_by_weight asks for a weight (3 decimals) and is priced per
   unit. A scale label (price/weight EAN-13, see scale-barcode.js) scanned into the search box adds the item with its weight.

   Offers (buy 2 get 1, bundles, limited-time discounts): the catalogue carries the shop's promotions and promo-engine.js prices
   them in the cart with the same code the server uses when the sale is saved.

   Offline selling (offline.js, sw.js): the till page opens with no internet, the catalogue, offers, tax settings and shop
   details are kept on the device, and a sale that cannot reach the server is priced here, saved in the outbox with its
   client_uuid, and printed as a provisional receipt. It is sent to POST /sync/sales when the connection returns, and
   sending it twice is harmless. Cash, card and a typed-in M-Pesa receipt code work offline; the M-Pesa prompt (STK push) does not.

   Earlier: products are grouped (one card per product, variants inside), a details sheet opens on tap,
   category filters come from GET /categories?all=true (optional), and sales can be held on this device. */
(function () {
  'use strict';
  var K = window.KApp; if (!K) return;
  var KO = window.KOffline;
  if (!KO) { K.toast('Offline support did not load. The till needs internet.', 'err'); KO = { isOffline: function () { return false; }, count: function () { return 0; }, onChange: function () {}, setOffline: function () {}, saveCatalog: function () { return Promise.resolve(); }, loadCatalog: function () { return Promise.resolve(null); }, applyPending: function (b, i) { return Promise.resolve(i); }, adjustStock: function () { return Promise.resolve(); }, setMeta: function () { return Promise.resolve(); }, getMeta: function () { return Promise.resolve(null); }, queueSale: function () { return Promise.reject(new Error('Offline support is not available.')); }, list: function () { return Promise.resolve([]); }, isSyncing: function () { return false; }, lastSync: function () { return null; }, sync: function () { return Promise.resolve({}); }, probe: function () { return Promise.resolve(); }, retry: function () { return Promise.resolve(); }, discard: function () { return Promise.resolve(); }, claim: function () { return Promise.resolve(); } }; }
  var $ = function (s) { return document.querySelector(s); };

  var promos = [];
  var pricing = { prices_include_tax: true, vat_registered: false }, business = null, lastLocal = null, catalogAt = null;
  var scaleCfg = (window.KScale ? window.KScale.normalize({}).config : { enabled: false });
  var catalog = [], groups = [], cats = {}, cart = [], branchId = null, shift = null, shiftKnown = false;
  var saleUuid = null, lastSaleId = null, method = 'cash', due = 0, catFilter = 'all', view = 'grid', detailToken = 0;
  try { view = localStorage.getItem('kaunta.pos.view') === 'list' ? 'list' : 'grid'; } catch (e) { /* ignore */ }

  function hdr() { return branchId ? { 'X-Branch-Id': branchId } : {}; }
  function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
  function esc(s) { return K.esc(s); }
  function label(it) { var v = it.variant_name; return it.product_name + (v && v !== 'Default' ? ' - ' + v : ''); }
  function vname(it) { return it.variant_name && it.variant_name !== 'Default' ? it.variant_name : ''; }
  function tracked(it) { return it.track_stock !== false && it.product_type !== 'service'; }
  function round3(n) { return Math.round((Number(n) || 0) * 1000) / 1000; }
  /* 1.5 -> "1.5", 1.25 -> "1.25", 2 -> "2". Never more than 3 decimals. */
  function fmtQty(n) { return String(round3(n)); }
  function unitOf(it) { return (it && it.unit_abbr) || 'kg'; }
  function weighed(it) { return Boolean(it && it.sold_by_weight); }
  function perUnit(it) { return weighed(it) ? ' / ' + unitOf(it) : ''; }
  function stepOf(l) { return l.weighed ? 0.1 : 1; }
  /* The server rounds each line to cents before adding them up, so the preview does the same.
     Offers are priced by the same engine the server runs (promo-engine.js), so this total is what will be charged. */
  function priced() {
    var gross = round2(cart.reduce(function (s, l) { return s + round2(l.qty * l.price); }, 0));
    if (!window.KPromo || !promos.length) return { gross: gross, off: 0, net: gross, byKey: {}, applied: [] };
    var res = window.KPromo.apply(cart.map(function (l, i) { return { key: i, variant_id: l.variant_id, quantity: l.qty, unit_price: l.price, locked: false, weighed: l.weighed }; }), promos, { branchId: branchId });
    return { gross: gross, off: res.total, net: round2(gross - res.total), byKey: res.byKey, applied: res.applied };
  }
  function total() { return priced().net; }
  /* A weighed line counts as one item however heavy it is. */
  function count() { return round3(cart.reduce(function (s, l) { return s + (l.weighed ? 1 : l.qty); }, 0)); }

  /* ---------- catalogue ---------- */
  async function loadCatalog() {
    var err = $('#loadErr'); K.notice(err, '');
    if (!branchId) { K.notice(err, 'Your shop has no active branch to sell from.', 'err'); return; }
    var d = null;
    try {
      d = await K.api('GET', '/sync/catalog', undefined, hdr(), { timeout: 15000 });
      KO.setOffline(false);
      await KO.saveCatalog(branchId, d);   /* keep a copy for the next time the internet is down */
      catalogAt = new Date().toISOString();
      useCatalog(d);
      /* the server's stock does not include sales still waiting to be sent, so take those off */
      catalog = await KO.applyPending(branchId, catalog);
    } catch (ex) {
      if (ex.offline) {
        KO.setOffline(true);
        var saved = await KO.loadCatalog(branchId);
        if (saved) {
          catalogAt = saved.meta.saved_at;
          useCatalog({ items: saved.items, promotions: saved.meta.promotions, scale_barcode: saved.meta.scale_barcode, pricing: saved.meta.pricing, business: saved.meta.business, truncated: saved.meta.truncated });
        } else { catalog = []; K.notice(err, 'You are offline and this device has no saved products yet. Connect to the internet once, open the till, and the products will be saved for offline use.', 'err'); }
      } else { catalog = []; K.notice(err, KSafe(ex.message), 'err'); }
    }
    buildGroups(); renderCats(); renderGrid(); paintNet();
  }
  function useCatalog(d) {
    catalog = ((d && d.items) || []).filter(function (i) { return !i.removed; });
    if (d && d.scale_barcode) scaleCfg = d.scale_barcode;
    promos = (d && d.promotions) || [];
    if (d && d.pricing) pricing = d.pricing;
    if (d && d.loyalty) { loyaltyCfg = d.loyalty; paintCust(); }
    if (d && d.business) business = d.business;
    if (d && d.truncated) K.notice($('#loadErr'), 'You have a very large catalogue, so only the first products are loaded. Use search to find the rest.', 'ok');
  }
  async function loadCats() {
    var list = null;
    try { list = await K.api('GET', '/categories?all=true'); KO.setMeta('cats', list || []); }
    catch (e) { list = await KO.getMeta('cats'); /* offline, or no permission: the till works without category names */ }
    (list || []).forEach(function (c) { cats[c.id] = c.name; });
    renderCats(); renderGrid();
  }

  function buildGroups() {
    var map = {}, order = [];
    catalog.forEach(function (it) {
      var k = it.product_id || it.variant_id;
      if (!map[k]) { map[k] = { id: k, name: it.product_name, category_id: it.category_id || null, image: null, variants: [] }; order.push(k); }
      var g = map[k]; g.variants.push(it); if (!g.image && it.image_url) g.image = it.image_url;
    });
    groups = order.map(function (k) {
      var g = map[k];
      g.variants.sort(function (a, b) { return (Number(a.selling_price) || 0) - (Number(b.selling_price) || 0); });
      var open = g.variants.filter(function (v) { return !tracked(v); }).length > 0;
      g.qty = g.variants.reduce(function (s, v) { return s + (tracked(v) ? Math.max(0, Number(v.quantity_on_hand) || 0) : 0); }, 0);
      g.weighed = weighed(g.variants[0]); g.unit = unitOf(g.variants[0]);
      g.track = !open; g.out = g.track && g.qty <= 0; g.low = g.track && !g.out && g.qty <= 5;
      g.min = Number(g.variants[0].selling_price) || 0; g.max = Number(g.variants[g.variants.length - 1].selling_price) || 0;
      return g;
    }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  }
  function inCart(g) { return round3(cart.reduce(function (s, l) { return s + (l.product_id === g.id ? l.qty : 0); }, 0)); }

  function renderCats() {
    var box = $('#cats'); box.textContent = '';
    if (!groups.length) return;
    var byCat = {}; groups.forEach(function (g) { if (g.category_id && cats[g.category_id]) byCat[g.category_id] = (byCat[g.category_id] || 0) + 1; });
    var lowN = groups.filter(function (g) { return g.low || g.out; }).length;
    var chips = [{ id: 'all', name: 'All products', n: groups.length, icon: 'squares-four' }];
    if (lowN) chips.push({ id: 'low', name: 'Low stock', n: lowN, icon: 'warning', gold: true });
    Object.keys(byCat).sort(function (a, b) { return cats[a].localeCompare(cats[b]); }).forEach(function (id) { chips.push({ id: id, name: cats[id], n: byCat[id], icon: 'tag' }); });
    if (chips.length < 2) return;
    chips.forEach(function (c) {
      var b = K.el('button', undefined, 'cat'); b.type = 'button'; b.setAttribute('aria-pressed', String(catFilter === c.id));
      var ic = K.el('span', undefined, 'ic' + (c.gold ? ' gold' : '')); ic.appendChild(K.icon(c.icon)); b.appendChild(ic);
      var t = K.el('span'); t.appendChild(document.createTextNode(c.name)); t.appendChild(K.el('small', c.n + (c.n === 1 ? ' item' : ' items'))); b.appendChild(t);
      b.addEventListener('click', function () { catFilter = c.id; renderCats(); renderGrid(); });
      box.appendChild(b);
    });
  }

  /* The product photo, or a letter on a soft tile when it has none (or the link is broken). */
  function initial(name, cls) { var d = K.el('span', (name || '?').trim().charAt(0).toUpperCase(), cls || 'ph'); d.setAttribute('aria-hidden', 'true'); return d; }
  function thumb(url, name, cls) {
    if (!url) return initial(name, cls || 'ph');
    var im = K.el('img', undefined, 'thumb'); im.alt = ''; im.loading = 'lazy'; im.decoding = 'async'; im.src = url;
    im.addEventListener('error', function () { im.replaceWith(initial(name, cls || 'ph')); });
    return im;
  }

  function matches(g, q) {
    if (!q) return true;
    if (g.name.toLowerCase().indexOf(q) > -1) return true;
    if (g.category_id && cats[g.category_id] && cats[g.category_id].toLowerCase().indexOf(q) > -1) return true;
    return g.variants.some(function (v) { return (v.variant_name || '').toLowerCase().indexOf(q) > -1 || (v.sku && String(v.sku).toLowerCase().indexOf(q) > -1) || (v.barcode && String(v.barcode).toLowerCase() === q) || (v.scale_plu && String(v.scale_plu) === q) || (v.barcodes || []).some(function (b) { return String(b.barcode).toLowerCase() === q; }); });
  }
  function visible() {
    var q = $('#q').value.trim().toLowerCase();
    return groups.filter(function (g) {
      if (catFilter === 'low' && !(g.low || g.out)) return false;
      if (catFilter !== 'all' && catFilter !== 'low' && g.category_id !== catFilter) return false;
      return matches(g, q);
    });
  }

  function renderGrid() {
    var grid = $('#grid'), empty = $('#empty'), list = visible();
    grid.textContent = ''; grid.className = 'pgrid2' + (view === 'list' ? ' list' : '');
    list.slice(0, 120).forEach(function (g) {
      var n = inCart(g), t = K.el('article', undefined, 'tile' + (g.out ? ' out' : '') + (n ? ' incart' : '')); t.tabIndex = 0; t.setAttribute('role', 'listitem');
      var pic = K.el('div', undefined, 'pic'); pic.appendChild(thumb(g.image, g.name));
      if (g.out) pic.appendChild(K.el('span', 'Out of stock', 'tag bad stk')); else if (g.low) pic.appendChild(K.el('span', fmtQty(g.qty) + (g.weighed ? ' ' + g.unit : '') + ' left', 'tag warn stk'));
      if (n) pic.appendChild(K.el('span', fmtQty(n) + (g.weighed ? ' ' + g.unit : '') + ' in sale', 'inc'));
      var add = K.el('button', undefined, 'add'); add.type = 'button'; add.setAttribute('aria-label', (g.variants.length > 1 ? 'Choose an option for ' : 'Add ') + g.name); add.appendChild(K.icon('plus'));
      add.addEventListener('click', function (e) { e.stopPropagation(); quick(g); }); pic.appendChild(add); t.appendChild(pic);
      var tb = K.el('div', undefined, 'tb'); tb.appendChild(K.el('b', g.name));
      var sub = g.weighed ? 'Sold by ' + g.unit : g.variants.length > 1 ? g.variants.length + ' options' : (g.category_id && cats[g.category_id]) || (g.variants[0].sku || '');
      if (sub) tb.appendChild(K.el('small', sub));
      var pr = K.el('span', (g.min !== g.max ? 'From ' : '') + K.money(g.min), 'price'); if (g.weighed) pr.appendChild(K.el('span', ' / ' + g.unit, 'per')); tb.appendChild(pr); t.appendChild(tb);
      t.addEventListener('click', function () { openDetail(g); });
      t.addEventListener('keydown', function (e) { if (e.key === 'Enter' && e.target === t) openDetail(g); });
      grid.appendChild(t);
    });
    var hasQ = $('#q').value.trim();
    $('#countLine').textContent = list.length ? 'Showing ' + Math.min(list.length, 120) + ' of ' + list.length + (list.length === 1 ? ' product' : ' products') : '';
    empty.hidden = list.length > 0;
    if (!list.length) {
      $('#emptyTitle').textContent = groups.length ? 'No match' : 'No products to sell yet';
      $('#emptyText').textContent = groups.length ? 'Nothing matches "' + hasQ + '". Check the spelling or scan the barcode.' : 'Add products on the products page and they will appear here.';
    }
    return list;
  }

  $('#q').addEventListener('input', renderGrid);
  $('#q').addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { this.value = ''; renderGrid(); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    var q = this.value.trim().toLowerCase(); if (!q) return;
    var exact = catalog.filter(function (i) { return i.barcode && String(i.barcode).toLowerCase() === q; })[0];
    if (!exact && scanPack(this.value.trim())) { this.value = ''; renderGrid(); return; }
    if (!exact && scanScale(this.value.trim())) { this.value = ''; renderGrid(); return; }
    var list = renderGrid();
    var hit = exact || (list.length === 1 && list[0].variants.length === 1 ? list[0].variants[0] : null);
    if (hit) { this.value = ''; renderGrid(); if (weighed(hit)) openWeigh(hit); else add(hit, 1); }
    else if (list.length === 1) openDetail(list[0]);
  });
  $('#view').querySelectorAll('button').forEach(function (b) {
    b.setAttribute('aria-pressed', String(b.dataset.v === view));
    b.addEventListener('click', function () { view = b.dataset.v; try { localStorage.setItem('kaunta.pos.view', view); } catch (e) { /* ignore */ } $('#view').querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); }); renderGrid(); });
  });

  /* ---------- cart ---------- */
  function quick(g) { if (g.variants.length > 1) openDetail(g); else if (g.weighed) openWeigh(g.variants[0]); else add(g.variants[0], 1); }
  function add(it, n) {
    n = round3(n || 1);
    var line = cart.filter(function (l) { return l.variant_id === it.variant_id; })[0];
    if (line) line.qty = round3(line.qty + n);
    else cart.push({ variant_id: it.variant_id, product_id: it.product_id, name: it.product_name, variant: vname(it), price: Number(it.selling_price) || 0, qty: n, image: it.image_url || null, weighed: weighed(it), unit: unitOf(it) });
    autoFree(it.variant_id);
    saleUuid = null; K.notice($('#saleErr'), ''); renderCart(); renderGrid();
    var tot = $('#total'); tot.classList.remove('bump'); void tot.offsetWidth; tot.classList.add('bump');
  }
  /* Buy 2 get 1 free: when the cashier adds the last "buy" item, the free one is added for them.
     The engine then makes the cheapest unit free. Only runs when quantity goes UP, so removing the free item sticks. */
  function autoFree(variantId) {
    if (!window.KPromo || !promos.length) return;
    var line = cart.filter(function (l) { return l.variant_id === variantId; })[0];
    if (!line || line.weighed) return;
    promos.forEach(function (p) {
      if (p.type !== 'multi_buy' || !window.KPromo.isLive(p)) return;
      if (p.branch_id && branchId && String(p.branch_id) !== String(branchId)) return;
      var ids = p.variant_ids || []; if (ids.indexOf(variantId) < 0) return;
      var buy = Number(p.buy_qty), get = Number(p.get_qty), size = buy + get;
      var units = cart.reduce(function (s, l) { return ids.indexOf(l.variant_id) >= 0 && !l.weighed ? s + Math.floor(l.qty + 1e-9) : s; }, 0);
      if (units % size !== buy) return;
      if (Number(p.limit_per_sale) >= 1 && Math.floor(units / size) >= Number(p.limit_per_sale)) return;
      var it = catalog.filter(function (c) { return c.variant_id === variantId; })[0];
      if (it && tracked(it) && line.qty + get > (Number(it.quantity_on_hand) || 0)) return;   /* no stock for the free one */
      var before = priced().off;
      line.qty = round3(line.qty + get);
      if (priced().off <= before + 0.004) { line.qty = round3(line.qty - get); return; }   /* the offer would not actually discount it */
      K.toast('Free ' + line.name + ' added (' + p.name + ')');
    });
  }
  function renderCart() {
    var ul = $('#lines'), P = priced(); ul.textContent = '';
    cart.forEach(function (l, i) {
      var li = K.el('li', undefined, 'cl');
      if (l.image) { var im = K.el('img'); im.alt = ''; im.src = l.image; im.addEventListener('error', function () { im.replaceWith(K.el('span', l.name.charAt(0).toUpperCase(), 'mini')); }); li.appendChild(im); } else li.appendChild(K.el('span', l.name.charAt(0).toUpperCase(), 'mini'));
      var nm = K.el('div', l.name, 'nm'); nm.appendChild(K.el('small', (l.variant ? l.variant + ', ' : '') + K.money(l.price) + (l.weighed ? ' per ' + l.unit : ' each')));
      var hit = P.byKey[i], lt = K.el('span', K.money(round2(l.qty * l.price) - (hit ? hit.discount : 0)), 'lt');
      if (hit) { nm.appendChild(K.el('small', hit.name + ', saves ' + K.money(hit.discount), 'promo')); lt.title = 'Was ' + K.money(round2(l.qty * l.price)); }
      li.appendChild(nm); li.appendChild(lt);
      var ctl = K.el('div', undefined, 'ctl'), st = K.el('span', undefined, 'stepper sm'), minus = K.el('button'), plus = K.el('button'), inp = K.el('input');
      minus.type = 'button'; plus.type = 'button'; minus.appendChild(K.icon('minus')); plus.appendChild(K.icon('plus')); minus.setAttribute('aria-label', l.weighed ? 'Less' : 'One less'); plus.setAttribute('aria-label', l.weighed ? 'More' : 'One more');
      inp.type = 'number'; inp.min = '0'; inp.step = 'any'; inp.value = String(l.qty); if (l.weighed) inp.style.width = '64px'; inp.setAttribute('aria-label', 'Quantity of ' + l.name);
      minus.addEventListener('click', function () { setQty(i, l.qty - stepOf(l)); }); plus.addEventListener('click', function () { setQty(i, l.qty + stepOf(l)); }); inp.addEventListener('change', function () { setQty(i, Number(inp.value)); });
      st.appendChild(minus); st.appendChild(inp); st.appendChild(plus); ctl.appendChild(st);
      if (l.weighed) ctl.appendChild(K.el('span', l.unit, 'unit'));
      var rm = K.el('button', undefined, 'rm'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove ' + l.name); rm.appendChild(K.icon('trash')); rm.addEventListener('click', function () { setQty(i, 0); });
      ctl.appendChild(rm); li.appendChild(ctl); ul.appendChild(li);
    });
    var t = P.net, n = count();
    $('#total').textContent = K.money(t); $('#sub').textContent = K.money(P.gross);
    $('#offerRow').hidden = !(P.off > 0); $('#offerAmt').textContent = '-' + K.money(P.off); $('#offerLabel').textContent = P.applied.length === 1 ? P.applied[0].name : 'Offers (' + P.applied.length + ')';
    $('#itemsLine').textContent = n + (n === 1 ? ' item' : ' items'); $('#cartMeta').textContent = cart.length ? n + (n === 1 ? ' item' : ' items') + ' on this sale' : 'No items yet';
    $('#cartEmpty').hidden = cart.length > 0; ul.hidden = !cart.length;
    $('#clear').disabled = !cart.length; $('#hold').disabled = !cart.length; $('#charge').disabled = !cart.length || t <= 0;
    $('#addNote').hidden = !cart.length || !$('#noteFld').hidden; if (!cart.length) { $('#noteFld').hidden = true; $('#note').value = ''; }
    var lab = $('#charge'); lab.textContent = ''; lab.appendChild(document.createTextNode(cart.length ? 'Charge ' + K.money(t) : 'Charge')); var kb = K.el('kbd', 'F2', 'hide-s'); lab.appendChild(kb);
    var fab = $('#fab'); fab.hidden = !cart.length; $('#fabText').textContent = n + (n === 1 ? ' item' : ' items') + ', ' + K.money(t);
  }
  function setQty(i, q) {
    q = round3(q);
    var grew = cart[i] && q > cart[i].qty, vid = cart[i] && cart[i].variant_id;
    if (!(q > 0)) cart.splice(i, 1); else cart[i].qty = q;
    if (grew) autoFree(vid);
    saleUuid = null; renderCart(); renderGrid();
  }
  $('#clear').addEventListener('click', function () { cart = []; saleUuid = null; setCust(null); K.notice($('#saleErr'), ''); renderCart(); renderGrid(); });
  $('#addNote').addEventListener('click', function () { $('#noteFld').hidden = false; $('#addNote').hidden = true; $('#note').focus(); });
  $('#fab').addEventListener('click', function () { $('#cart').scrollIntoView({ behavior: 'smooth' }); });

  /* ---------- product details ---------- */
  function stockText(it) { if (!tracked(it)) return 'Always available'; var q = Number(it.quantity_on_hand) || 0; return q > 0 ? fmtQty(q) + (weighed(it) ? ' ' + unitOf(it) : '') + ' in stock' : 'Out of stock'; }
  function openDetail(g) {
    var token = ++detailToken, d = $('#detail'), body = $('#dBody'), foot = $('#dFoot');
    body.textContent = ''; foot.textContent = ''; $('#dTitle').textContent = g.name;
    var W = g.weighed, STEP = W ? 0.1 : 1, MINQ = W ? 0.001 : 1;
    var cur = g.variants.filter(function (v) { return !tracked(v) || (Number(v.quantity_on_hand) || 0) > 0; })[0] || g.variants[0], qty = 1, extraImgs = [], desc = '';

    var gal = K.el('div', undefined, 'gal'), main = null, thumbs = K.el('div', undefined, 'thumbs');
    function showMain(url) {
      var old = gal.querySelector('.main-pic'); var node;
      if (url) { node = K.el('img', undefined, 'main-pic'); node.alt = g.name; node.src = url; node.addEventListener('error', function () { node.replaceWith(initial(g.name, 'ph main-pic')); }); } else node = initial(g.name, 'ph main-pic');
      if (old) old.replaceWith(node); else gal.insertBefore(node, gal.firstChild); main = node;
    }
    gal.appendChild(thumbs); body.appendChild(gal);
    var tags = K.el('div', undefined, 'd-tags'); body.appendChild(tags);
    var price = K.el('p', undefined, 'd-price'); body.appendChild(price);
    var pick = null;
    if (g.variants.length > 1) {
      var wrap = K.el('div', undefined, 'fld'); wrap.appendChild(K.el('span', 'Choose an option')); pick = K.el('div', undefined, 'vpick'); wrap.appendChild(pick); body.appendChild(wrap);
    }
    var facts = K.el('div', undefined, 'facts'); body.appendChild(facts);
    var warn = K.el('p', undefined, 'note warn'); warn.hidden = true; body.appendChild(warn);
    var descEl = K.el('p', undefined, 'd-desc'); descEl.hidden = true; body.appendChild(descEl);

    var st = K.el('span', undefined, 'stepper'), minus = K.el('button'), plus = K.el('button'), inp = K.el('input');
    minus.type = 'button'; plus.type = 'button'; minus.appendChild(K.icon('minus')); plus.appendChild(K.icon('plus')); minus.setAttribute('aria-label', 'One less'); plus.setAttribute('aria-label', 'One more');
    inp.type = 'number'; inp.min = String(MINQ); inp.step = 'any'; inp.value = '1'; inp.setAttribute('aria-label', W ? 'Weight in ' + g.unit : 'Quantity'); if (W) inp.style.width = '72px';
    st.appendChild(minus); st.appendChild(inp); st.appendChild(plus);
    var go = K.el('button', undefined, 'btn primary lg'); go.type = 'button'; foot.appendChild(st); foot.appendChild(go);

    function fact(k, v) { var f = K.el('div', undefined, 'fact'); f.appendChild(K.el('small', k)); f.appendChild(K.el('b', v)); facts.appendChild(f); }
    function paint() {
      price.textContent = K.money(cur.selling_price); if (W) price.appendChild(K.el('span', ' / ' + g.unit, 'per'));
      tags.textContent = '';
      if (g.category_id && cats[g.category_id]) tags.appendChild(K.el('span', cats[g.category_id], 'tag'));
      var q = Number(cur.quantity_on_hand) || 0;
      tags.appendChild(K.el('span', stockText(cur), 'tag dot ' + (!tracked(cur) ? 'ok' : q <= 0 ? 'bad' : q <= 5 ? 'warn' : 'ok')));
      facts.textContent = '';
      fact('SKU', cur.sku || 'Not set'); fact('Barcode', cur.barcode || 'Not set');
      (cur.barcodes || []).forEach(function (b) { fact(b.label || 'Pack', b.barcode + (Number(b.pack_quantity) !== 1 ? ' (x' + fmtQty(b.pack_quantity) + ')' : '')); });
      if (W) fact('Sold by', g.unit); fact('Tax', Number(cur.tax_rate) > 0 ? Number(cur.tax_rate) + '%' + (cur.tax_code ? ' (' + cur.tax_code + ')' : '') : 'No tax'); fact('Stock', tracked(cur) ? String(q) : 'Not tracked');
      warn.hidden = !(tracked(cur) && q <= 0); warn.textContent = 'This one is out of stock. The sale will be refused unless you add stock first.';
      if (pick) pick.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.id === cur.variant_id)); });
      go.textContent = 'Add ' + (W ? fmtQty(Number(inp.value) || 1) + ' ' + g.unit + ', ' : 'to sale, ') + K.money(round2(cur.selling_price * (Number(inp.value) || 1)));
      var imgs = [cur.image_url].concat(extraImgs).filter(function (u, i, a) { return u && a.indexOf(u) === i; });
      if (!imgs.length && g.image) imgs = [g.image];
      showMain(imgs[0]); thumbs.textContent = ''; thumbs.hidden = imgs.length < 2;
      imgs.forEach(function (u, i) { var t = K.el('img'); t.src = u; t.alt = ''; t.setAttribute('aria-current', String(i === 0)); t.addEventListener('click', function () { showMain(u); thumbs.querySelectorAll('img').forEach(function (x) { x.setAttribute('aria-current', String(x === t)); }); }); thumbs.appendChild(t); });
    }
    if (pick) g.variants.forEach(function (v) {
      var b = K.el('button'); b.type = 'button'; b.dataset.id = v.variant_id; b.appendChild(document.createTextNode(vname(v) || 'Standard')); b.appendChild(K.el('small', K.money(v.selling_price) + ', ' + stockText(v)));
      b.addEventListener('click', function () { cur = v; paint(); }); pick.appendChild(b);
    });
    minus.addEventListener('click', function () { inp.value = String(Math.max(MINQ, round3((Number(inp.value) || 1) - STEP))); paint(); });
    plus.addEventListener('click', function () { inp.value = String(round3((Number(inp.value) || 0) + STEP)); paint(); });
    inp.addEventListener('input', paint);
    go.addEventListener('click', function () { var n = Math.max(W ? 0.001 : 0.01, round3(Number(inp.value) || 1)); add(cur, n); d.close(); K.toast(g.name + ' added to the sale'); });
    paint(); d.showModal();

    /* Description and extra photos come from the full product record. Cashiers without product rights
       cannot read it, so a failure here is fine and the sheet just stays as it is. */
    K.api('GET', '/products/' + encodeURIComponent(g.id)).then(function (p) {
      if (token !== detailToken || !p) return;
      extraImgs = (p.images || []).map(function (i) { return i.url; }).filter(Boolean);
      if (p.description) { descEl.textContent = p.description; descEl.hidden = false; }
      paint();
    }).catch(function () { /* optional */ });
  }

  /* ---------- weighed items ---------- */
  var weighItem = null;
  function weighQuick(unit) { return unit === 'g' ? [100, 250, 500, 1000] : unit === 'kg' ? [0.25, 0.5, 1, 2, 5] : [0.5, 1, 2, 5]; }
  function paintWeigh() {
    var it = weighItem; if (!it) return;
    var q = round3($('#wQty').value), price = Number(it.selling_price) || 0, have = cart.filter(function (l) { return l.variant_id === it.variant_id; })[0];
    var stock = Number(it.quantity_on_hand) || 0, haveQty = have ? have.qty : 0;
    $('#wTotal').textContent = q > 0 ? K.money(round2(q * price)) : K.money(0);
    $('#wCalc').textContent = q > 0 ? fmtQty(q) + ' ' + unitOf(it) + ' x ' + K.money(price) : 'Enter the weight';
    $('#wHave').textContent = haveQty ? fmtQty(haveQty) + ' ' + unitOf(it) : 'None';
    var st = $('#wStock'); st.className = 'num';
    if (!tracked(it)) st.textContent = 'Not tracked';
    else { st.textContent = fmtQty(stock) + ' ' + unitOf(it); if (q + haveQty > stock + 0.0005) st.classList.add('warn'); }
    $('#wGo').disabled = !(q > 0);
    $('#wGo').textContent = q > 0 ? 'Add ' + fmtQty(q) + ' ' + unitOf(it) + ', ' + K.money(round2(q * price)) : 'Add to sale';
  }
  function openWeigh(it) {
    weighItem = it; K.notice($('#wErr'), '');
    var u = unitOf(it);
    $('#wTitle').textContent = it.product_name + (vname(it) ? ' - ' + vname(it) : '');
    $('#wRate').textContent = K.money(it.selling_price) + ' per ' + u;
    $('#wLabel').textContent = u === 'kg' || u === 'g' ? 'Weight' : 'Amount'; $('#wUnit').textContent = u;
    var box = $('#wQuick'); box.textContent = '';
    weighQuick(u).forEach(function (n) {
      var b = K.el('button', fmtQty(n), 'btn sm'); b.type = 'button';
      b.addEventListener('click', function () { $('#wQty').value = String(n); paintWeigh(); $('#wQty').focus(); });
      box.appendChild(b);
    });
    $('#wQty').value = ''; paintWeigh(); $('#weighDlg').showModal(); $('#wQty').focus();
  }
  $('#wQty').addEventListener('input', paintWeigh);
  $('#wClose').addEventListener('click', function () { $('#weighDlg').close(); });
  $('#weighDlg').addEventListener('close', function () { weighItem = null; $('#q').focus(); });
  $('#weighForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var q = round3($('#wQty').value);
    if (!(q > 0)) return K.notice($('#wErr'), 'Enter the weight first.', 'err');
    var it = weighItem; $('#weighDlg').close(); add(it, q);
    K.toast(fmtQty(q) + ' ' + unitOf(it) + ' of ' + it.product_name + ' added');
  });

  /* A carton, dozen or multipack barcode: one scan puts the whole pack on the sale (pack_quantity units of the same
     variant, at the unit price). Stock comes off the one variant, so the shelf count stays right. */
  function scanPack(code) {
    var q = code.toLowerCase(), pack = null, hit = null;
    catalog.some(function (i) {
      var b = (i.barcodes || []).filter(function (x) { return String(x.barcode).toLowerCase() === q; })[0];
      if (b) { hit = i; pack = b; return true; } return false;
    });
    if (!hit) return false;
    var n = Number(pack.pack_quantity) || 1;
    add(hit, n);
    K.toast((pack.label || 'Pack') + (n !== 1 ? ' of ' + fmtQty(n) : '') + ': ' + hit.product_name + (vname(hit) ? ' - ' + vname(hit) : ''));
    return true;
  }

  /* A label from the shop scale: item code + weight (or price). Returns true when the text was a scale label,
     whether or not it could be used, so the search box is cleared and the cashier is told what happened. */
  function scanScale(code) {
    var r = window.KScale && window.KScale.parse(code, scaleCfg);
    if (!r) return false;
    if (!r.ok) { K.toast('That label did not scan properly. Scan it again.', 'err'); return true; }
    var hit = catalog.filter(function (i) { return i.sold_by_weight && i.scale_plu && window.KScale.normalizePlu(i.scale_plu) === r.plu; })[0];
    if (!hit) { K.toast('No product has scale code ' + r.plu + '. Add it under Products.', 'err'); return true; }
    var price = Number(hit.selling_price) || 0, qty = r.kind === 'price' ? (price > 0 ? round3(r.amount / price) : 0) : r.quantity;
    if (!(qty > 0)) { K.toast('That label has no weight on it. Weigh the item again.', 'err'); return true; }
    add(hit, qty);
    K.toast(hit.product_name + ', ' + fmtQty(qty) + ' ' + unitOf(hit));
    return true;
  }

  /* ---------- held sales (kept on this device, per branch) ---------- */
  function heldKey() { return 'kaunta.held.' + (branchId || 'main'); }
  function readHeld() { try { return JSON.parse(localStorage.getItem(heldKey()) || '[]') || []; } catch (e) { return []; } }
  function writeHeld(list) { try { localStorage.setItem(heldKey(), JSON.stringify(list)); } catch (e) { K.toast('This browser would not keep the held sale.', 'err'); } paintHeld(); }
  function paintHeld() { var n = readHeld().length; $('#heldCount').textContent = String(n); $('#heldBtn').classList.toggle('has', n > 0); }
  function hold(silent) {
    if (!cart.length) return;
    var list = readHeld(); list.unshift({ id: K.uuid(), at: Date.now(), note: $('#note').value.trim(), lines: cart.slice() }); writeHeld(list);
    cart = []; saleUuid = null; renderCart(); renderGrid(); if (!silent) K.toast('Sale held. Find it under Held.');
  }
  $('#hold').addEventListener('click', function () { hold(false); });
  function openHeld() {
    var ul = $('#heldList'), list = readHeld(); ul.textContent = '';
    if (!list.length) { var li0 = K.el('li'); li0.style.justifyContent = 'center'; li0.appendChild(K.el('span', 'No held sales.', 'muted')); ul.appendChild(li0); }
    list.forEach(function (h) {
      var li = K.el('li'), tile = K.el('span', undefined, 'ic'); tile.appendChild(K.icon('pause')); li.appendChild(tile);
      var n = h.lines.reduce(function (s, l) { return s + l.qty; }, 0), tt = h.lines.reduce(function (s, l) { return s + l.qty * l.price; }, 0);
      var t = K.el('div', undefined, 't'); t.appendChild(K.el('b', n + (n === 1 ? ' item' : ' items') + ', ' + K.money(tt)));
      t.appendChild(K.el('small', new Date(h.at).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' }) + ' ' + h.lines.map(function (l) { return l.name; }).slice(0, 2).join(', ') + (h.lines.length > 2 ? ' and more' : '') + (h.note ? '. ' + h.note : ''))); li.appendChild(t);
      var res = K.el('button', 'Resume', 'btn sm primary'); res.type = 'button'; res.addEventListener('click', function () { resume(h.id); });
      var del = K.el('button', undefined, 'icon-btn sm'); del.type = 'button'; del.setAttribute('aria-label', 'Delete held sale'); del.appendChild(K.icon('trash')); del.addEventListener('click', function () { writeHeld(readHeld().filter(function (x) { return x.id !== h.id; })); openHeld(); });
      li.appendChild(res); li.appendChild(del); ul.appendChild(li);
    });
    if (!$('#heldDlg').open) $('#heldDlg').showModal();
  }
  function resume(id) {
    var list = readHeld(), h = list.filter(function (x) { return x.id === id; })[0]; if (!h) return;
    writeHeld(list.filter(function (x) { return x.id !== id; }));
    if (cart.length) hold(true);
    cart = h.lines; saleUuid = null; if (h.note) { $('#note').value = h.note; $('#noteFld').hidden = false; }
    renderCart(); renderGrid(); $('#heldDlg').close();
  }
  $('#heldBtn').addEventListener('click', openHeld);


  /* ---------- loyalty: customer at the till, points at payment ---------- */
  /* The customer is optional. With one chosen the sale is theirs: it earns points when it completes, and they can use points
     as a discount in the payment box. The server checks every rule again (LoyaltyService), so these numbers are a preview.
     Choosing a customer needs the internet; a sale already made offline still reaches the customer when it syncs. */
  var loyaltyCfg = { enabled: false }, cust = null, baseDue = 0, redeemPts = 0;
  function pts(v) { return Number(v || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 }); }
  function loyaltyOn() { return Boolean(loyaltyCfg && loyaltyCfg.enabled); }
  function ptsValue(p) { return round2((Number(p) || 0) * (Number(loyaltyCfg.redeem_value) || 1)); }
  function minPts() { return Math.max(Math.floor(Number(loyaltyCfg.min_redeem) || 0), 1); }
  function maxPts() {
    if (!cust) return 0;
    var rate = Number(loyaltyCfg.redeem_value) || 1, byValue = Math.floor(round2(baseDue * (Number(loyaltyCfg.max_redeem_percent) || 0) / 100) / rate + 1e-9);
    return Math.max(0, Math.min(Math.floor(Number(cust.loyalty_points) || 0), byValue));
  }
  function paintCust() {
    $('#custRow').hidden = !loyaltyOn();
    $('#custText').textContent = cust ? cust.name : 'Add customer';
    $('#custPts').textContent = cust ? pts(cust.loyalty_points) + ' pts' : '';
  }
  function setCust(c) {
    cust = c ? { id: c.id || null, name: c.name || 'Customer', phone: c.phone || '', loyalty_points: Number(c.loyalty_points) || 0 } : null;
    redeemPts = 0; saleUuid = null; paintCust();
  }
  function custRow(c) {
    var li = K.el('li'), b = K.el('button', undefined, 'btn'); b.type = 'button';
    b.appendChild(K.el('span', c.name || 'Customer'));
    b.appendChild(K.el('small', (c.phone || '') + (loyaltyOn() ? '  ' + pts(c.loyalty_points) + ' pts' : '')));
    b.addEventListener('click', function () { setCust(c); $('#custDlg').close(); });
    li.appendChild(b); return li;
  }
  function cleanPhone(v) {
    var m = String(v || '').replace(/[\s()+-]/g, '').match(/^(?:254|0)?([17]\d{8})$/);
    return m ? '0' + m[1] : null;
  }
  /* A number nobody has yet: the server creates the customer when the sale is saved, so this also works offline. */
  function newCustRow(phone) {
    var li = K.el('li'), b = K.el('button', undefined, 'btn'); b.type = 'button';
    b.appendChild(K.el('span', 'Give points to ' + phone));
    b.appendChild(K.el('small', 'Repeat the number back to the customer first'));
    b.addEventListener('click', function () { setCust({ name: phone, phone: phone }); $('#custDlg').close(); });
    li.appendChild(b); return li;
  }
  function addCustomer(payload) {
    if (!cust) return;
    if (cust.id) payload.customer_id = cust.id; else payload.loyalty_phone = cust.phone;
  }
  var custToken = 0;
  async function searchCust() {
    var q = $('#custQ').value.trim(), list = $('#custList'), err = $('#custErr'), mine = ++custToken; K.notice(err, '');
    if (KO.isOffline()) {
      list.textContent = '';
      var p = cleanPhone(q);
      if (p) list.appendChild(newCustRow(p));
      return K.notice(err, 'You are offline. Type the full phone number. Points are added when the sale syncs.', 'err');
    }
    try {
      var rows = [], digits = q.replace(/\D/g, '');
      if (digits.length >= 9) { var one = await K.api('GET', '/customers/lookup?phone=' + encodeURIComponent(q)); if (one) rows = [one]; }
      if (!rows.length) { var res = await K.api('GET', '/customers?limit=8' + (q ? '&q=' + encodeURIComponent(q) : '')); rows = Array.isArray(res) ? res : (res && res.rows) || []; }
      if (mine !== custToken) return;
      list.textContent = '';
      rows.forEach(function (c) { list.appendChild(custRow(c)); });
      if (!rows.length && cleanPhone(q)) list.appendChild(newCustRow(cleanPhone(q)));
      else if (!rows.length) list.appendChild(K.el('li', q ? 'No customer found. Type their full phone number to add them.' : 'Type a phone number to start.', 'muted'));
    } catch (ex) { if (mine === custToken) { list.textContent = ''; K.notice(err, KSafe(ex.message), 'err'); } }
  }
  $('#custBtn').addEventListener('click', function () {
    $('#custQ').value = ''; $('#custNone').hidden = !cust; $('#custDlg').showModal(); searchCust(); setTimeout(function () { $('#custQ').focus(); }, 60);
  });
  var custTimer = null;
  $('#custQ').addEventListener('input', function () { clearTimeout(custTimer); custTimer = setTimeout(searchCust, 250); });
  $('#custNone').addEventListener('click', function () { setCust(null); $('#custDlg').close(); });

  /* The points box inside the payment dialog. baseDue is what the sale costs before points. */
  function paintLoyalty() {
    var box = $('#loyBox'), show = loyaltyOn() && cust && !KO.isOffline() && maxPts() >= minPts();
    box.hidden = !show;
    if (!show) { redeemPts = 0; $('#redeemPts').value = ''; return; }
    $('#loyInfo').textContent = cust.name + ' has ' + pts(cust.loyalty_points) + ' points (worth ' + K.money(ptsValue(cust.loyalty_points)) + '). Up to ' + pts(maxPts()) + ' can be used on this sale.';
    $('#redeemPts').max = String(maxPts()); $('#redeemPts').disabled = false; $('#redeemMax').disabled = false;
  }
  function setRedeem(p, rewrite) {
    p = Math.floor(Number(p) || 0); if (p < 0) p = 0;
    var max = maxPts(); if (p > max) { p = max; rewrite = true; }
    redeemPts = p; if (rewrite) $('#redeemPts').value = p ? String(p) : '';
    due = round2(Math.max(baseDue - ptsValue(p), 0));
    $('#loyValue').textContent = p ? (p < minPts() ? 'Use at least ' + pts(minPts()) + ' points, or none.' : 'Points take ' + K.money(ptsValue(p)) + ' off. The customer pays ' + K.money(due) + '.') : '';
    paintDue(); if (method === 'cash') { $('#tendered').value = String(due); paintChange(); }
    var zero = p > 0 && due <= 0.005;
    $('#methods').hidden = zero;
    if (zero) { $('#paneCash').hidden = true; $('#paneMpesa').hidden = true; $('#paneCard').hidden = true; $('#payGo').hidden = false; }
    else { $('#paneCash').hidden = method !== 'cash'; $('#paneMpesa').hidden = method !== 'mpesa'; $('#paneCard').hidden = method !== 'card'; paintGo(); }
  }
  $('#redeemPts').addEventListener('input', function () { setRedeem(this.value, false); });
  $('#redeemMax').addEventListener('click', function () { setRedeem(maxPts(), true); });

  /* ---------- payment ---------- */
  function setMethod(m) {
    method = m;
    document.querySelectorAll('#methods button').forEach(function (b) { b.setAttribute('aria-selected', String(b.dataset.m === m)); });
    $('#paneCash').hidden = m !== 'cash'; $('#paneMpesa').hidden = m !== 'mpesa'; $('#paneCard').hidden = m !== 'card';
    K.notice($('#payErr'), '');
    paintGo();
    if (m === 'mpesa') { loadTillInfo(); $('#mpPhone').focus(); return; }
    var f = m === 'cash' ? $('#tendered') : $('#cardRef'); if (f) f.focus();
  }
  /* On the M-Pesa tab the main button is the prompt; "Complete sale" only shows for the manual receipt code. */
  function paintGo() { $('#payGo').hidden = method === 'mpesa' && !$('#mpManual').open; }
  $('#mpManual').addEventListener('toggle', paintGo);
  document.querySelectorAll('#methods button').forEach(function (b) { b.addEventListener('click', function () { setMethod(b.dataset.m); }); });

  function paintChange() { var c = K.num($('#tendered').value) - due; $('#change').textContent = K.money(c > 0 ? c : 0); }
  function paintDue() {
    $('#dueAmt').textContent = K.money(due);
    var q = $('#quick'); q.textContent = '';
    var picks = [due];
    [50, 100, 200, 500, 1000, 2000, 5000].forEach(function (n) { if (n > due && picks.length < 4) picks.push(n); });
    var up = Math.ceil(due / 100) * 100; if (up > due && picks.indexOf(up) < 0 && picks.length < 5) picks.splice(1, 0, up);
    picks.forEach(function (n, i) {
      var b = K.el('button', i === 0 ? 'Exact' : String(n), 'btn sm'); b.type = 'button';
      b.addEventListener('click', function () { $('#tendered').value = String(n); paintChange(); });
      q.appendChild(b);
    });
    paintChange();
  }
  $('#tendered').addEventListener('input', paintChange);

  $('#charge').addEventListener('click', async function () {
    if (!cart.length) return;
    if (pending && !(await abandonPending())) return;   /* an earlier M-Pesa prompt is still live: wait for it */
    due = KO.isOffline() ? localSale().total : total(); saleUuid = saleUuid || K.uuid();   /* offline there is no server to add tax, so total it here */
    baseDue = due; redeemPts = 0; $('#redeemPts').value = ''; $('#loyValue').textContent = ''; $('#methods').hidden = false; paintLoyalty();
    $('#tendered').value = String(due); $('#mpRef').value = ''; $('#cardRef').value = '';
    $('#mpPhone').value = ''; $('#mpManual').open = false; K.notice($('#stkStatus'), ''); $('#stkGo').disabled = false; $('#mpPhone').disabled = false;
    paintDue(); setMethod('cash'); $('#payGo').disabled = false;
    $('#payDlg').showModal(); $('#tendered').select();
  });
  $('#payClose').addEventListener('click', function () { $('#payDlg').close(); });

  $('#payForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var err = $('#payErr'), btn = $('#payGo'); K.notice(err, '');
    var zeroDue = redeemPts > 0 && due <= 0.005;   /* points pay for the whole sale: nothing to collect */
    if (redeemPts > 0 && redeemPts < minPts()) return K.notice(err, 'The fewest points that can be used on a sale is ' + pts(minPts()) + '. Use more, or none.', 'err');
    var pay = zeroDue ? { method: 'points', amount: 0 } : { method: method, amount: due };
    if (zeroDue) { /* nothing to collect */ } else if (method === 'cash') {
      var given = K.num($('#tendered').value);
      if (given + 0.005 < due) return K.notice(err, 'The cash received is less than the amount due.', 'err');
      pay.tendered = given;
    } else if (method === 'mpesa') {
      var ref = $('#mpRef').value.trim().toUpperCase();
      if (!/^[A-Z0-9]{8,12}$/.test(ref)) return K.notice(err, 'Enter the M-Pesa receipt code from the customer\'s message (8 to 12 letters and numbers).', 'err');
      pay.reference = ref;
    } else if ($('#cardRef').value.trim()) pay.reference = $('#cardRef').value.trim();

    if (pending && !(await abandonPending())) return K.notice(err, 'An M-Pesa prompt is still waiting for the customer. Wait a moment, then try again.', 'err');
    btn.disabled = true; btn.textContent = 'Completing...';
    var payload = { client_uuid: saleUuid || (saleUuid = K.uuid()), items: cart.map(function (l) { return { variant_id: l.variant_id, quantity: l.qty }; }), payments: zeroDue ? [] : [pay] };
    if ($('#note').value.trim()) payload.notes = $('#note').value.trim();
    if (terminal) payload.terminal_id = terminal.id;
    addCustomer(payload);
    if (redeemPts > 0 && !KO.isOffline()) payload.loyalty_redeem_points = redeemPts;
    try {
      /* Already know the server is out of reach? Skip the wait. Otherwise try it, and give up on a dead connection after 12 seconds
         (if the server did get the sale, the same client_uuid makes the later sync a harmless repeat). */
      if (KO.isOffline()) { var off = new Error('offline'); off.offline = true; throw off; }
      var sale = await K.api('POST', '/sales', payload, hdr(), { timeout: 12000 });
      finish(sale, pay);
    } catch (ex) {
      if (ex.offline && payload.loyalty_redeem_points) {
        /* points are checked by the server, so they cannot be used on a sale saved offline */
        redeemPts = 0; setRedeem(0, true); paintLoyalty();
        K.notice(err, 'The connection dropped, so points cannot be used on this sale. Check the amount and complete the sale again.', 'err');
      } else if (ex.offline) {
        await sellOffline(payload, pay, err);
      } else if (ex.code === 'payment_required' && ex.details && Number(ex.details.total) > 0) {
        due = round2(ex.details.total); baseDue = round2(due + ptsValue(redeemPts)); paintDue(); if (method === 'cash') $('#tendered').value = String(due); paintChange();
        K.notice(err, 'The total is ' + K.money(due) + ' once tax' + (cust ? ', this customer\'s prices' : '') + ' and any points are applied. Check the amount and complete the sale again.', 'err');
      } else if (ex.code === 'shift_required') {
        $('#payDlg').close(); openShiftDialog('Your shop requires an open shift before selling.');
      } else {
        K.notice(err, KSafe(ex.message) + (ex.code === 'insufficient_stock' ? ' Remove it from the sale, or add stock first.' : ''), 'err');
      }
    }
    btn.disabled = false; btn.textContent = 'Complete sale';
  });

  /* ---------- selling offline ---------- */
  /* Prices the cart the way the server does (SaleService: line discount from offers, then tax inside or on top of the price),
     so the total, the payment and the receipt agree with what the server works out when the sale is sent. */
  function localSale() {
    var P = priced(), incl = pricing.prices_include_tax !== false, vat = Boolean(pricing.vat_registered);
    var items = [], sub = 0, disc = 0, tax = 0, tot = 0;
    cart.forEach(function (l, i) {
      var it = catalog.filter(function (c) { return c.variant_id === l.variant_id; })[0] || {};
      var gross = round2(l.qty * l.price), hit = P.byKey[i], d = hit ? round2(hit.discount) : 0, rate = vat ? Number(it.tax_rate) || 0 : 0;
      var taxable = round2(gross - d), t, lt;
      if (incl) { t = round2(taxable * rate / (100 + rate)); lt = taxable; } else { t = round2(taxable * rate / 100); lt = round2(taxable + t); }
      sub += gross; disc += d; tax += t; tot += lt;
      items.push({ product_name: l.name, variant_name: l.variant || '', quantity: l.qty, unit_abbr: l.weighed ? l.unit : null, unit_price: l.price, discount_amount: d, tax_amount: t, line_total: lt, promo_name: hit ? hit.name : null, promo_discount: hit ? d : 0, modifiers: [] });
    });
    return { items: items, subtotal: round2(sub), discount_total: round2(disc), tax_total: round2(tax), total: round2(tot) };
  }

  /* The same shape GET /sales/:id/receipt returns, so receipt.js prints it unchanged. The number is a placeholder:
     the real one is given when the server saves the sale. */
  function localReceipt(L, pay, soldAt, uuid) {
    var biz = Object.assign({ name: (K.session.tenant && K.session.tenant.name) || '' }, business || {});
    biz.receipt_footer = 'PROVISIONAL RECEIPT. The official receipt number is issued when this sale reaches the server. ' + (biz.receipt_footer || 'Thank you for shopping with us.');
    var u = K.session.user || {}, tendered = pay.method === 'cash' ? K.num(pay.tendered) : 0;
    return {
      business: biz,
      sale: {
        sale_number: 'PENDING-' + String(uuid).replace(/-/g, '').slice(0, 6).toUpperCase(), sale_type: 'sale', status: 'completed', sold_at: soldAt,
        cashier_name: u.full_name || u.name || '', items: L.items, subtotal: L.subtotal, discount_total: L.discount_total, tax_total: L.tax_total, total: L.total,
        payments: [{ method: pay.method, amount: L.total, reference: pay.reference || null, status: 'completed' }],
        amount_paid: L.total, balance_due: 0, change_due: Math.max(tendered - L.total, 0)
      }
    };
  }

  async function sellOffline(payload, pay, err) {
    var L = localSale();
    /* offline we cannot ask the server for the total, so a shop whose prices exclude tax is shown the final amount first */
    if (Math.abs(L.total - due) > 0.004) {
      due = L.total; paintDue(); if (method === 'cash') $('#tendered').value = String(due); paintChange();
      return K.notice(err, 'You are offline. The total is ' + K.money(due) + ' once tax is added. Check the amount and complete the sale again.', 'err');
    }
    pay.amount = L.total;
    var soldAt = new Date().toISOString(), receipt = localReceipt(L, pay, soldAt, payload.client_uuid);
    try {
      await KO.queueSale({ client_uuid: payload.client_uuid, branch_id: branchId, payload: payload, receipt: receipt, total: L.total, method: pay.method, sold_at: soldAt });
    } catch (ex) {
      return K.notice(err, 'This sale could not be saved on this device, so it was not completed. Do not hand over the goods. Free some storage or reconnect to the internet, then try again.', 'err');
    }
    await KO.adjustStock(branchId, cart.map(function (l) { return { variant_id: l.variant_id, qty: l.qty }; }));
    KO.setOffline(true);
    finish({ id: null, sale_number: receipt.sale.sale_number, total: L.total }, pay, receipt);
  }


  /* ---------- M-Pesa prompt (STK push) ---------- */
  /* The sale is saved unpaid first (status open + awaiting_payment), the prompt goes to the customer's phone,
     and the sale completes by itself when Safaricom confirms. Cancelling returns the stock. */
  var pending = null, stkUuid = null, tillCache = {}, polling = 0;
  function stkMsg(text, kind) { K.notice($('#stkStatus'), text, kind); }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function loadTillInfo() {
    var el = $('#mpDetails'), key = branchId || '_';
    try { if (!tillCache[key]) tillCache[key] = await K.api('GET', '/mpesa/till-info', undefined, hdr(), { timeout: 8000 }); }
    catch (ex) {
      if (ex.offline) {   /* do not remember "not set up": it is just the internet */
        el.hidden = false; el.className = 'note';
        el.textContent = 'You are offline, so an M-Pesa prompt cannot be sent. Open the box below and enter the receipt code from the customer\'s message.';
        $('#stkGo').disabled = true; $('#mpManual').open = true; return;
      }
      tillCache[key] = { configured: false };
    }
    var t = tillCache[key]; el.hidden = false; el.className = 'note';
    if (!t || !t.configured) {
      el.textContent = 'M-Pesa is not set up for this shop yet. Ask the owner to add it under M-Pesa settings. You can still enter a receipt code below.';
      $('#stkGo').disabled = true; $('#mpManual').open = true; return;
    }
    $('#stkGo').disabled = false;
    el.textContent = 'Customer pays to ' + (t.shortcode_type === 'till' ? 'Till' : 'Paybill') + ' ' + t.shortcode + (t.label ? ' (' + t.label + ')' : '') + (t.environment === 'sandbox' ? '. Sandbox: test mode, no real money.' : '');
  }

  async function abandonPending() {
    if (!pending) return true;
    try {
      await K.api('POST', '/sales/' + encodeURIComponent(pending.saleId) + '/abandon', {}, hdr());
      pending = null; stkUuid = null; polling++; K.toast('Unpaid M-Pesa sale cancelled');
      return true;
    } catch (ex) {
      if (ex.code === 'already_paid' || ex.code === 'not_abandonable') {   /* money came in or it was settled: the sale is real */
        pending = null; stkUuid = null; polling++; cart = []; saleUuid = null; renderCart(); renderGrid();
        K.toast('That M-Pesa sale was already paid. Find it under Sales.');
        return true;
      }
      K.toast(KSafe(ex.message) || 'Could not cancel the M-Pesa sale yet');
      return false;
    }
  }

  async function stkPaid(tx) {
    stkMsg('Payment received' + (tx.mpesa_receipt ? ' (' + tx.mpesa_receipt + ')' : '') + '. Finishing the sale...', 'ok');
    var sale = null;
    for (var i = 0; i < 6; i++) {
      try { sale = await K.api('GET', '/sales/' + encodeURIComponent(pending.saleId)); } catch (e) { sale = null; }
      if (sale && sale.payment_status === 'paid') break;
      await wait(1500);
    }
    if (!sale || sale.payment_status !== 'paid') {
      stkMsg('Safaricom confirmed ' + (tx.mpesa_receipt || 'the payment') + ' but the sale has not updated yet. Do not charge again: check Sales in a minute.', 'err');
      return;
    }
    var p = pending; pending = null; stkUuid = null; polling++;
    finish(sale, { method: 'mpesa', amount: p.total, reference: tx.mpesa_receipt });
  }

  async function pollStk(txId) {
    var mine = ++polling, started = Date.now();
    while (mine === polling && pending) {
      await wait(3000);
      if (mine !== polling || !pending) return;
      var tx; try { tx = await K.api('GET', '/mpesa/transactions/' + encodeURIComponent(txId)); } catch (e) { continue; }   /* network blip: keep polling */
      if (tx.status === 'success') return stkPaid(tx);
      if (tx.status !== 'pending') { stkMsg((tx.result_desc || 'The payment was not completed') + '. Press Send to try again.', 'err'); return; }
      if (Date.now() - started > 100000) { stkMsg('No answer yet. Ask the customer to check their phone, then press Send again, or enter the receipt code if they already paid.', 'err'); return; }
    }
  }

  $('#mpPhone').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); $('#stkGo').click(); } });
  $('#stkGo').addEventListener('click', async function () {
    var phone = $('#mpPhone').value.trim(), go = $('#stkGo');
    if (KO.isOffline()) return stkMsg('You are offline, so a prompt cannot be sent. Open "Customer already paid?" and enter the receipt code.', 'err');
    if (!/^(?:\+?254|0)?[17]\d{8}$/.test(phone.replace(/[\s-]/g, ''))) return stkMsg('Enter a valid Safaricom number, e.g. 0712 345 678.', 'err');
    stkMsg(''); K.notice($('#payErr'), ''); go.disabled = true; $('#mpPhone').disabled = true;
    try {
      if (!pending) {
        var payload = {
          client_uuid: stkUuid || (stkUuid = K.uuid()), status: 'open', awaiting_payment: true, payments: [],
          items: cart.map(function (l) { return { variant_id: l.variant_id, quantity: l.qty }; }),
        };
        if ($('#note').value.trim()) payload.notes = $('#note').value.trim();
        if (terminal) payload.terminal_id = terminal.id;
        addCustomer(payload);
        if (redeemPts > 0) payload.loyalty_redeem_points = redeemPts;
        var sale = await K.api('POST', '/sales', payload, hdr());
        $('#redeemPts').disabled = true; $('#redeemMax').disabled = true;   /* the sale and its points are fixed once the prompt is sent */
        pending = { saleId: sale.id, total: Number(sale.total) || due, txId: null };
        due = pending.total; paintDue();
      }
      var tx;
      try { tx = await K.api('POST', '/mpesa/stk-push', { sale_id: pending.saleId, phone: phone }, hdr()); }
      catch (ex) {
        if (ex.code !== 'stk_pending') throw ex;   /* a prompt was just sent: keep waiting on that one */
        var list = await K.api('GET', '/mpesa/sales/' + encodeURIComponent(pending.saleId) + '/transactions');
        tx = (list || []).filter(function (t) { return t.status === 'pending'; })[0];
        if (!tx) throw ex;
      }
      pending.txId = tx.id;
      stkMsg('Prompt sent to ' + phone + '. Ask the customer to enter their M-Pesa PIN.', 'ok');
      await pollStk(tx.id);
    } catch (ex) {
      if (ex.code === 'shift_required') { $('#payDlg').close(); openShiftDialog('Your shop requires an open shift before selling.'); }
      else if (ex.code === 'already_paid' && pending) {
        try { var s2 = await K.api('GET', '/sales/' + encodeURIComponent(pending.saleId)); var p2 = pending; pending = null; stkUuid = null; polling++; finish(s2, { method: 'mpesa', amount: p2.total }); } catch (e2) { stkMsg(KSafe(ex.message), 'err'); }
      }
      else stkMsg(KSafe(ex.message) + (ex.code === 'insufficient_stock' ? ' Remove it from the sale, or add stock first.' : ''), 'err');
    }
    go.disabled = false; $('#mpPhone').disabled = false;
  });
  /* Closing the modal with an unpaid prompt cancels that sale (refused for 3 minutes while the customer could still approve). */
  $('#payDlg').addEventListener('close', function () { if (pending) { polling++; abandonPending(); } });

  function finish(sale, pay, local) {
    lastSaleId = sale.id; lastLocal = local || null;
    cart.forEach(function (l) { catalog.forEach(function (it) { if (it.variant_id === l.variant_id && tracked(it)) it.quantity_on_hand = (Number(it.quantity_on_hand) || 0) - l.qty; }); });
    var paid = Number(sale.total) || due, change = pay.method === 'cash' ? Math.max(K.num(pay.tendered) - paid, 0) : 0;
    $('#doneTitle').textContent = local ? 'Sale saved offline' : 'Sale ' + (sale.sale_number || '') + ' complete';
    $('#doneAmt').textContent = K.money(paid);
    $('#doneText').textContent = (pay.method === 'points' ? 'Paid with loyalty points' : 'Paid by ' + (pay.method === 'mpesa' ? 'M-Pesa' : pay.method)) + (local ? '. Saved on this device and sent to the server when the internet is back.' : '');
    var ly = sale.loyalty, lyEl = $('#doneLoyalty'), lyBits = [];
    if (ly && Number(ly.redeemed) > 0) lyBits.push('Used ' + pts(ly.redeemed) + ' points');
    if (ly && Number(ly.earned) > 0) lyBits.push('Earned ' + pts(ly.earned) + ' points');
    lyEl.hidden = !lyBits.length; lyEl.textContent = lyBits.length ? lyBits.join('. ') + '. Balance: ' + pts(ly.balance) + ' points.' : '';
    var chg = $('#doneChange'); chg.hidden = !(change > 0.005); chg.textContent = 'Give change: ' + K.money(change);
    K.notice($('#doneErr'), '');
    cart = []; saleUuid = null; setCust(null); buildGroups(); renderCats(); renderCart(); renderGrid();
    $('#payDlg').close(); $('#doneDlg').showModal(); $('#newSale').focus();
    if (window.KPrinter && window.KPrinter.get().auto) $('#print').click();   /* "Print after every sale" in Printer settings */
  }
  $('#newSale').addEventListener('click', function () { $('#doneDlg').close(); });
  $('#doneDlg').addEventListener('close', function () { $('#q').focus(); });

  /* ---------- receipt ---------- */
  $('#print').addEventListener('click', async function () {
    var err = $('#doneErr'); K.notice(err, '');
    try { await window.KReceipt.print(lastLocal || await window.KReceipt.load(lastSaleId, true)); }
    catch (ex) { K.notice(err, KSafe(ex.message), 'err'); }
  });
  $('#printerBtn').addEventListener('click', function () { window.KPrinter.openSettings(); });

  /* ---------- keep offers fresh ---------- */
  /* Offers were only fetched when the page loaded, so a new or edited offer never reached an open till.
     since=now returns no product rows, just the current offers, so this is cheap. */
  async function refreshPromos() {
    if (!branchId || document.hidden) return;
    try {
      var d = await K.api('GET', '/sync/catalog?since=' + encodeURIComponent(new Date().toISOString()), undefined, hdr());
      if (d && d.promotions) { promos = d.promotions; renderCart(); }
    } catch (ex) { /* offline: keep the offers we have */ }
  }
  window.addEventListener('focus', refreshPromos);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshPromos(); });
  setInterval(refreshPromos, 120000);

  /* ---------- this device as a till ---------- */
  /* Each browser gets a permanent device ID. A manager registers that ID under Branches > Tills,
     after which this device is "the till": shifts and sales are tied to it. */
  var terminal = null;
  function deviceId() {
    var id = null;
    try { id = localStorage.getItem('kaunta.device_id'); if (!id) { id = 'dev-' + K.uuid(); localStorage.setItem('kaunta.device_id', id); } } catch (e) { /* private mode */ }
    return id || 'dev-session-' + (window.__kdev || (window.__kdev = K.uuid()));
  }
  function paintTill() {
    $('#tillText').textContent = terminal ? terminal.name : 'Not a till';
    $('#tillBtn').firstElementChild.className = 'ph ' + (terminal ? 'ph-cash-register' : 'ph-warning');
  }
  async function pingTill() {
    try { terminal = await K.api('POST', '/terminals/heartbeat', { device_id: deviceId() }, hdr(), { timeout: 8000 }); KO.setMeta('terminal', terminal); }
    catch (ex) {
      if (!ex.offline) terminal = null;
      else if (!terminal) terminal = await KO.getMeta('terminal');   /* offline: remember which till this device is */
    }
    paintTill();
  }
  $('#tillBtn').addEventListener('click', function () {
    if (terminal) { K.toast('Till: ' + terminal.name); return; }
    var id = deviceId();
    try { navigator.clipboard.writeText(id); } catch (e) { /* ignore */ }
    window.prompt('This device is not registered as a till yet.\nCopy this ID, then in Branches > Tills > Add a till, paste it as the Device ID:', id);
  });
  setInterval(pingTill, 60000);

  /* ---------- shift ---------- */
  function paintShift() {
    var btn = $('#shiftBtn'); btn.hidden = !shiftKnown;
    if (!shiftKnown) return;
    var at = shift && (shift.opened_at || shift.created_at);
    $('#shiftText').textContent = shift ? 'Shift open' + (at ? ' since ' + new Date(at).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' }) : '') : 'Open shift';
    btn.firstElementChild.className = 'ph ' + (shift ? 'ph-clock' : 'ph-warning');
  }
  async function loadShift() {
    try { shift = await K.api('GET', '/shifts/current', undefined, undefined, { timeout: 8000 }); shiftKnown = true; } catch (ex) { if (!ex.offline) shiftKnown = false; /* no shift permission: sell without the chip. Offline: keep what we knew */ }
    paintShift();
  }
  function openShiftDialog(why) {
    $('#shiftWhy').textContent = why || 'Count the cash in the drawer and enter it as your opening float.';
    K.notice($('#shiftErr'), ''); $('#shiftDlg').showModal(); $('#float').select();
  }
  $('#shiftBtn').addEventListener('click', function () { if (!shift) openShiftDialog(); });
  $('#shiftClose').addEventListener('click', function () { $('#shiftDlg').close(); });
  $('#shiftForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var err = $('#shiftErr'), btn = $('#shiftGo'); K.notice(err, ''); btn.disabled = true;
    try {
      shift = await K.api('POST', '/shifts/open', { opening_float: K.num($('#float').value), terminal_id: terminal ? terminal.id : undefined }, hdr()); shiftKnown = true; paintShift();
      $('#shiftDlg').close(); K.toast('Shift opened');
      if (cart.length) $('#charge').click();
    } catch (ex) { K.notice(err, KSafe(ex.message), 'err'); }
    btn.disabled = false;
  });

  /* ---------- start ---------- */
  document.addEventListener('keydown', function (e) {
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
    if (e.key === 'F2' && !$('#charge').disabled && !document.querySelector('dialog[open]')) { e.preventDefault(); $('#charge').click(); }
    else if (e.key === '/' && !typing && !document.querySelector('dialog[open]')) { e.preventDefault(); $('#q').focus(); }
  });
  $('#reload').addEventListener('click', function () { loadCatalog().then(function () { K.toast(KO.isOffline() ? 'Offline: showing the products saved on this device' : 'Products and stock refreshed'); }); });

  /* ---------- connection and the queue of offline sales ---------- */
  function clock(iso) { var x = new Date(iso); return isNaN(x) ? '' : x.toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' }); }
  function paintNet() {
    var off = KO.isOffline(), n = KO.count(), btn = $('#netBtn'), note = $('#offNote');
    btn.hidden = !off && !n;
    $('#netText').textContent = off ? 'Offline' : KO.isSyncing() ? 'Syncing' : 'Waiting to sync';
    var c = $('#netCount'); c.hidden = !n; c.textContent = String(n);
    btn.firstElementChild.className = 'ph ' + (off ? 'ph-wifi-slash' : 'ph-arrows-clockwise');
    btn.classList.toggle('has', n > 0);
    if (off) {
      note.hidden = false;
      note.textContent = 'You are offline. ' + (catalogAt ? 'Products and prices were last saved at ' + clock(catalogAt) + ', so stock counts may be out of date. ' : '') + 'Sales are kept on this device and sent by themselves when the internet is back.';
    } else note.hidden = true;
    if ($('#syncDlg').open) openSync();
  }

  async function openSync() {
    var rows = await KO.list(), ul = $('#syncList'), me = K.session.user && K.session.user.id, bad = rows.filter(function (r) { return r.status === 'failed'; }).length;
    ul.textContent = '';
    $('#syncSummary').textContent = rows.length
      ? rows.length + (rows.length === 1 ? ' sale is' : ' sales are') + ' saved on this device' + (KO.isOffline() ? ' and will be sent when the internet is back.' : '.') + (bad ? ' ' + bad + (bad === 1 ? ' needs' : ' need') + ' your attention.' : '')
      : 'Everything is synced.';
    if (!rows.length) { var li0 = K.el('li'); li0.style.justifyContent = 'center'; li0.appendChild(K.el('span', 'No sales waiting.', 'muted')); ul.appendChild(li0); }
    rows.forEach(function (r) {
      var li = K.el('li'), tile = K.el('span', undefined, 'ic' + (r.status === 'failed' ? ' gold' : '')); tile.appendChild(K.icon(r.status === 'failed' ? 'warning' : 'clock')); li.appendChild(tile);
      var other = r.status === 'pending' && r.user_id && me && r.user_id !== me;
      var t = K.el('div', undefined, 't'); t.appendChild(K.el('b', K.money(r.total) + ', ' + r.lines + (r.lines === 1 ? ' line' : ' lines')));
      t.appendChild(K.el('small', clock(r.sold_at) + ' ' + (window.KReceipt ? window.KReceipt.method(r.method) : r.method) + (r.user_name ? ', ' + r.user_name : '') +
        (r.status === 'failed' ? '. Not accepted: ' + r.error : other ? '. Waits for ' + (r.user_name || 'the cashier') + ' to sign in' : r.error ? '. Last try: ' + r.error : '')));
      li.appendChild(t);
      var pr = K.el('button', undefined, 'icon-btn sm'); pr.type = 'button'; pr.setAttribute('aria-label', 'Print receipt'); pr.appendChild(K.icon('printer'));
      pr.addEventListener('click', function () { if (r.receipt) window.KReceipt.print(r.receipt); });
      li.appendChild(pr);
      if (r.status === 'failed') {
        var rt = K.el('button', 'Retry', 'btn sm primary'); rt.type = 'button'; rt.addEventListener('click', function () { KO.retry(r.client_uuid); }); li.appendChild(rt);
        var del = K.el('button', undefined, 'icon-btn sm'); del.type = 'button'; del.setAttribute('aria-label', 'Delete this sale'); del.appendChild(K.icon('trash'));
        del.addEventListener('click', function () { if (window.confirm('Delete this sale from the device? The server never accepted it, so it will not appear in your reports.')) KO.discard(r.client_uuid); });
        li.appendChild(del);
      } else if (other) {
        var cl = K.el('button', 'Send as me', 'btn sm'); cl.type = 'button'; cl.addEventListener('click', function () { KO.claim(r.client_uuid); }); li.appendChild(cl);
      }
      ul.appendChild(li);
    });
    if (!$('#syncDlg').open) $('#syncDlg').showModal();
  }
  $('#netBtn').addEventListener('click', openSync);
  $('#syncNow').addEventListener('click', async function () {
    var b = $('#syncNow'), err = $('#syncErr'); K.notice(err, ''); b.disabled = true;
    await KO.probe();
    if (KO.isOffline()) K.notice(err, 'Still offline. Your sales are safe on this device and will be sent when the internet is back.', 'err');
    else await KO.sync();
    b.disabled = false; paintNet();
  });

  var wasOffline = KO.isOffline(), seenSync = null;
  function waitIdle() { return new Promise(function (r) { (function chk() { if (!KO.isSyncing()) r(); else setTimeout(chk, 300); })(); }); }
  async function reconnected() {
    K.toast('Back online');
    await new Promise(function (r) { setTimeout(r, 300); });   /* let the automatic send start */
    await waitIdle();
    loadCatalog();                                              /* fresh stock and prices now that the server has our sales */
  }
  KO.onChange(function () {
    var off = KO.isOffline(), ls = KO.lastSync();
    paintNet();
    if (ls && ls !== seenSync) {
      seenSync = ls;
      if (ls.failed) K.toast(ls.failed + (ls.failed === 1 ? ' offline sale was' : ' offline sales were') + ' not accepted. Tap the sync button to see why.', 'err');
      else if (ls.saved) K.toast(ls.saved + (ls.saved === 1 ? ' offline sale' : ' offline sales') + ' sent to the server');
    }
    if (wasOffline && !off) { wasOffline = false; if (branchId) reconnected(); } else wasOffline = off;
  });

  /* branches are needed to start the till, so keep a copy for the day the internet is down */
  async function getBranches() {
    try { var l = await K.branches(); KO.setMeta('branches', l); return l; }
    catch (ex) { var saved = ex.offline ? await KO.getMeta('branches') : null; if (saved && saved.length) { KO.setOffline(true); return saved; } throw ex; }
  }

  (async function () {
    renderCart();
    try {
      var list = await getBranches(), sel = $('#branch');
      branchId = list[0] ? list[0].id : null;
      if (list.length > 1) {
        list.forEach(function (b) { var o = K.el('option', b.name); o.value = b.id; sel.appendChild(o); });
        sel.value = branchId; sel.hidden = false;
        sel.addEventListener('change', function () {
          if (cart.length) hold(true);   /* a sale in progress is held on the old branch, never lost */
          branchId = sel.value; saleUuid = null; paintHeld(); renderCart(); loadCatalog();
        });
      }
    } catch (ex) { K.notice($('#loadErr'), KSafe(ex.message), 'err'); }
    paintHeld();
    K.avatar($('#shopAv'), null, K.session.tenant && K.session.tenant.name); K.avatar($('#meAv'), null, K.session.user && K.session.user.name);
    $('#shopName').textContent = (K.session.tenant && K.session.tenant.name) || 'Your shop';
    K.identity().then(function (d) {
      if (!d) return;
      K.avatar($('#shopAv'), d.tenant && d.tenant.logo_url, d.tenant && d.tenant.name); if (d.tenant && d.tenant.name) $('#shopName').textContent = d.tenant.name;
      K.avatar($('#meAv'), d.user && d.user.avatar_url, d.user && d.user.full_name); $('#meName').textContent = (d.user && d.user.full_name) || '';
    });
    pingTill(); loadShift(); loadCats(); await loadCatalog(); $('#q').focus();
  })();
})();
