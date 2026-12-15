/* Kaunta super-admin console. Talks only to /platform/* with its own token ("kaunta.platform"). */
(function () {
  'use strict';
  var API = (window.KAUNTA_CONFIG && window.KAUNTA_CONFIG.API) || '/api';
  var KEY = 'kaunta.platform';
  var session = null; try { session = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { session = null; }
  var $ = function (s) { return document.querySelector(s); };
  var safe = function (t) { return window.KSafe ? window.KSafe(t) : t; };

  function h(tag, props) {
    var e = document.createElement(tag); props = props || {};
    Object.keys(props).forEach(function (k) {
      if (k === 'text') e.textContent = props[k]; else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), props[k]);
      else if (k === 'class') e.className = props[k]; else e.setAttribute(k, props[k]);
    });
    (function add(list) {
      list.forEach(function (c) {
        if (c == null || c === false) return;
        if (Array.isArray(c)) return add(c);
        e.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
      });
    })([].slice.call(arguments, 2));
    return e;
  }
  var money = function (n) { return 'KES ' + (Number(n) || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 }); };
  var when = function (d) { return d ? new Date(d).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '-'; };
  var ago = function (d) { return d ? new Date(d).toLocaleString('en-KE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''; };
  var tag = function (s) { return h('span', { class: 'tag ' + s, text: String(s || '').replace('_', ' ') }); };

  var tt; function toast(msg, bad) { var t = $('#toast'); t.textContent = safe(msg); t.className = 'toast' + (bad ? ' err' : ''); t.hidden = false; clearTimeout(tt); tt = setTimeout(function () { t.hidden = true; }, 3200); }

  function logout() { localStorage.removeItem(KEY); session = null; show(); }
  async function api(method, path, body) {
    var res;
    try { res = await fetch(API + '/platform' + path, { method: method, headers: Object.assign({ Accept: 'application/json', Authorization: 'Bearer ' + (session && session.token) }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined }); }
    catch (e) { throw new Error('We could not reach the server. Check your connection.'); }
    var j = null; try { j = await res.json(); } catch (e) { /* not JSON */ }
    if (res.status === 401 && path !== '/login') { logout(); throw new Error(''); }
    if (!res.ok || !j || j.success === false) throw new Error(safe(j && j.error && j.error.message) || 'Something went wrong. Please try again.');
    return j;
  }
  async function act(fn, ok) { try { await fn(); if (ok) toast(ok); return true; } catch (e) { if (e.message) toast(e.message, true); return false; } }

  // ---------- shell ----------
  var current = 'overview';
  function show() {
    $('#login').hidden = !!session; $('#app').hidden = !session;
    if (!session) return;
    $('#whoName').textContent = (session.admin && (session.admin.full_name || session.admin.email)) || 'Admin';
    go(current);
  }
  function go(v) {
    current = v;
    document.querySelectorAll('#nav button').forEach(function (b) { b.classList.toggle('on', b.dataset.v === v); });
    var box = $('#view'); box.textContent = '';
    (views[v] || views.overview)(box).catch(function (e) { box.appendChild(h('p', { class: 'note err', text: safe(e && e.message) || 'Something went wrong. Please try again.' })); });
    badge();
  }
  async function badge() {
    try { var r = await api('GET', '/support?status=open'); var n = r.data.filter(function (t) { return t.unread_admin > 0; }).length; var b = $('#inboxBadge'); b.textContent = n; b.hidden = !n; } catch (e) { /* ignore */ }
  }
  $('#nav').addEventListener('click', function (e) { if (e.target.dataset && e.target.dataset.v) go(e.target.dataset.v); });
  $('#logout').addEventListener('click', logout);
  $('#loginForm').addEventListener('submit', async function (e) {
    e.preventDefault(); var err = $('#lErr'); err.hidden = true; $('#lGo').disabled = true;
    try { var r = await api('POST', '/login', { email: $('#lEmail').value.trim(), password: $('#lPass').value }); session = { token: r.data.access_token, admin: r.data.admin }; localStorage.setItem(KEY, JSON.stringify(session)); $('#lPass').value = ''; show(); }
    catch (ex) { err.textContent = ex.message; err.hidden = false; }
    $('#lGo').disabled = false;
  });

  function head(title, sub, extra) { return h('div', { class: 'head' }, h('div', {}, h('h1', { text: title }), h('p', { class: 'muted', text: sub || '' })), extra); }
  function stat(label, value) { return h('div', { class: 'stat' }, h('small', { text: label }), h('b', { text: value })); }
  function bars(rows, key, labelKey) {
    var max = Math.max.apply(null, rows.map(function (r) { return Number(r[key]) || 0; }).concat([1]));
    return h('div', {}, h('div', { class: 'bars' }, rows.map(function (r) { var i = h('i', { title: r[labelKey] + ': ' + r[key] }); i.style.height = Math.max((Number(r[key]) || 0) / max * 100, 2) + '%'; return i; })),
      h('div', { class: 'axis' }, h('span', { text: rows.length ? rows[0][labelKey] : '' }), h('span', { text: rows.length ? rows[rows.length - 1][labelKey] : '' })));
  }
  function table(cols, rows, onRow) {
    var t = h('table', {}, h('thead', {}, h('tr', {}, cols.map(function (c) { return h('th', { class: c.r ? 'r' : '', text: c.h }); }))));
    var b = h('tbody'); rows.forEach(function (r) {
      var tr = h('tr', { class: onRow ? 'click' : '' }, cols.map(function (c) { var v = c.f(r); return h('td', { class: c.r ? 'r' : '' }, v); }));
      if (onRow) tr.addEventListener('click', function () { onRow(r); }); b.appendChild(tr);
    });
    if (!rows.length) b.appendChild(h('tr', {}, h('td', { colspan: cols.length, class: 'muted', text: 'Nothing here yet.' })));
    t.appendChild(b); return h('div', { class: 'wrap' }, t);
  }
  function field(label, input) { return h('label', { text: label }, input); }

  var views = {};

  // ---------- overview ----------
  views.overview = async function (box) {
    box.appendChild(head('Overview', 'How the whole system is doing.'));
    var s = (await api('GET', '/stats')).data, a = (await api('GET', '/analytics')).data, t = a.totals, st = s.tenants_by_status || {};
    box.appendChild(h('div', { class: 'grid' },
      stat('Shops', t.total_shops), stat('Active in last 7 days', t.active_shops_7d), stat('Users', t.total_users),
      stat('Monthly recurring (MRR)', money(t.mrr)), stat('Subscription revenue this month', money(s.revenue_this_month)),
      stat('Shop sales, 30 days', money(t.shop_revenue_30d)), stat('Sales rung, 30 days', t.sales_30d), stat('New shops, 30 days', s.new_30d),
      stat('Payments waiting', s.pending_payments), stat('Trials ending in 3 days', s.trials_ending_soon), stat('Unanswered questions', t.unanswered)));
    box.appendChild(h('div', { class: 'two' },
      h('div', { class: 'card' }, h('h2', { text: 'New shops per day (30 days)' }), bars(a.signups, 'count', 'day')),
      h('div', { class: 'card' }, h('h2', { text: 'Subscription revenue by month' }), bars(a.revenue, 'amount', 'month'))));
    box.appendChild(h('div', { class: 'two' },
      h('div', { class: 'card' }, h('h2', { text: 'Shops by status' }), table([{ h: 'Status', f: function (r) { return tag(r[0]); } }, { h: 'Shops', r: 1, f: function (r) { return String(r[1]); } }], Object.keys(st).map(function (k) { return [k, st[k]]; }))),
      h('div', { class: 'card' }, h('h2', { text: 'Top shops by sales (30 days)' }), table([{ h: 'Shop', f: function (r) { return r.name; } }, { h: 'Sales', r: 1, f: function (r) { return String(r.sales); } }, { h: 'Revenue', r: 1, f: function (r) { return money(r.revenue); } }], a.top_shops))));
  };

  // ---------- shops ----------
  var plansCache = null;
  async function plans() { if (!plansCache) plansCache = (await api('GET', '/plans')).data; return plansCache; }
  views.shops = async function (box) {
    var q = h('input', { placeholder: 'Search name, address or email' }), st = h('select', {}, [''].concat(['trial', 'active', 'past_due', 'suspended', 'cancelled']).map(function (s) { return h('option', { value: s, text: s ? s.replace('_', ' ') : 'All statuses' }); }));
    var list = h('div'), detail = h('div');
    async function load() {
      var r = await api('GET', '/tenants?limit=50&q=' + encodeURIComponent(q.value.trim()) + '&status=' + st.value);
      list.textContent = '';
      list.appendChild(table([{ h: 'Shop', f: function (x) { return h('span', {}, h('b', { text: x.name }), h('br'), h('small', { class: 'muted', text: x.email || x.slug })); } }, { h: 'Plan', f: function (x) { return x.plan_name || '-'; } }, { h: 'Status', f: function (x) { return tag(x.status); } }, { h: 'Users', r: 1, f: function (x) { return String(x.user_count); } }, { h: 'Paid until', f: function (x) { return when(x.current_period_end || x.trial_ends_at); } }, { h: 'Joined', f: function (x) { return when(x.created_at); } }], r.data, open));
    }
    async function open(row) {
      detail.textContent = ''; var t = (await api('GET', '/tenants/' + row.id)).data, pl = await plans(), u = t.usage || {};
      var status = h('select', {}, ['trial', 'active', 'past_due', 'suspended', 'cancelled'].map(function (s) { var o = h('option', { value: s, text: s.replace('_', ' ') }); if (s === t.status) o.selected = true; return o; }));
      var plan = h('select', {}, pl.map(function (p) { var o = h('option', { value: p.id, text: p.name }); if (p.id === t.plan_id) o.selected = true; return o; }));
      var days = h('input', { type: 'number', min: '1', value: '7' });
      detail.appendChild(h('div', { class: 'card' }, h('h2', { text: t.name + ' (' + t.slug + ')' }),
        h('div', { class: 'grid' }, stat('Users', u.users), stat('Branches', u.branches), stat('Products', u.products), stat('Sales, 30 days', u.sales_30d), stat('Revenue, 30 days', money(u.revenue_30d)), stat('Last sale', when(u.last_sale_at))),
        h('div', { class: 'row' }, field('Status', status), h('button', { class: 'btn primary', text: 'Save status', onclick: async function () { if (await act(function () { return api('PUT', '/tenants/' + t.id + '/status', { status: status.value }); }, 'Status saved')) { load(); } } })),
        h('div', { class: 'row' }, field('Plan', plan), h('button', { class: 'btn primary', text: 'Change plan', onclick: async function () { if (await act(function () { return api('PUT', '/tenants/' + t.id + '/plan', { plan_id: plan.value }); }, 'Plan changed')) load(); } })),
        h('div', { class: 'row' }, field('Extend trial by (days)', days), h('button', { class: 'btn', text: 'Extend trial', onclick: async function () { if (await act(function () { return api('POST', '/tenants/' + t.id + '/extend-trial', { days: Number(days.value) }); }, 'Trial extended')) load(); } })),
        h('p', { class: 'muted', text: 'Suspending a shop locks it straight away. It can still open the plan and billing page and ask you a question.' })));
      detail.scrollIntoView({ behavior: 'smooth' });
    }
    q.addEventListener('keydown', function (e) { if (e.key === 'Enter') act(load); }); st.addEventListener('change', function () { act(load); });
    box.appendChild(head('Shops', 'Every shop on the platform. Click one to manage it.', h('div', { class: 'row' }, q, st)));
    box.appendChild(h('div', { class: 'card' }, list)); box.appendChild(detail); await load();
  };

  // ---------- plans ----------
  views.plans = async function (box) {
    plansCache = null; var pl = await plans();
    var fields = [['name', 'Name'], ['price_monthly', 'Monthly price'], ['price_yearly', 'Yearly price'], ['max_branches', 'Max branches'], ['max_users', 'Max users'], ['max_products', 'Max products']];
    function form(p, isNew) {
      var inputs = {}; var wrap = h('div', { class: 'card' }, h('h2', { text: isNew ? 'New plan' : p.name }));
      var row = h('div', { class: 'row' });
      if (isNew) { inputs.code = h('input', { placeholder: 'e.g. growth' }); row.appendChild(field('Code', inputs.code)); }
      fields.forEach(function (f) { inputs[f[0]] = h('input', { type: f[0] === 'name' ? 'text' : 'number', min: '0', value: p[f[0]] == null ? '' : p[f[0]] }); row.appendChild(field(f[1], inputs[f[0]])); });
      var active = h('input', { type: 'checkbox' }); active.checked = p.is_active !== false; active.style.width = 'auto';
      wrap.appendChild(row); wrap.appendChild(h('div', { class: 'row' }, h('label', {}, active, ' Offered to shops'), h('button', { class: 'btn primary', text: isNew ? 'Create plan' : 'Save plan', onclick: async function () {
        var body = { is_active: active.checked }; Object.keys(inputs).forEach(function (k) { if (inputs[k].value !== '') body[k] = k === 'name' || k === 'code' ? inputs[k].value.trim() : Number(inputs[k].value); });
        if (isNew) body.currency = 'KES';
        if (await act(function () { return isNew ? api('POST', '/plans', body) : api('PATCH', '/plans/' + p.id, body); }, isNew ? 'Plan created' : 'Plan saved')) go('plans');
      } })));
      return wrap;
    }
    box.appendChild(head('Plans', 'Prices and limits. Changes reach every shop on the plan straight away.'));
    pl.forEach(function (p) { box.appendChild(form(p, false)); });
    box.appendChild(form({}, true));
  };

  // ---------- payments ----------
  views.payments = async function (box) {
    var st = h('select', {}, ['pending', 'confirmed', 'rejected', 'failed', ''].map(function (s) { return h('option', { value: s, text: s || 'All' }); })), list = h('div');
    async function load() {
      var r = await api('GET', '/payments?limit=50&status=' + st.value); list.textContent = '';
      list.appendChild(table([{ h: 'Shop', f: function (x) { return x.tenant_name; } }, { h: 'Plan', f: function (x) { return x.plan_name || '-'; } }, { h: 'Amount', r: 1, f: function (x) { return money(x.amount); } }, { h: 'Method', f: function (x) { return x.method || '-'; } }, { h: 'Code', f: function (x) { return x.mpesa_receipt || x.reference || '-'; } }, { h: 'Status', f: function (x) { return tag(x.status); } }, { h: 'Date', f: function (x) { return when(x.created_at); } },
        { h: '', r: 1, f: function (x) { return x.status !== 'pending' ? '' : h('span', {}, h('button', { class: 'btn primary', text: 'Confirm', onclick: async function () { var d = prompt('Days of access to give (leave empty for the standard period):', ''); if (d === null) return; if (await act(function () { return api('POST', '/payments/' + x.id + '/confirm', d.trim() ? { days: Number(d) } : {}); }, 'Payment confirmed')) load(); } }), ' ', h('button', { class: 'btn danger', text: 'Reject', onclick: async function () { if (confirm('Reject this payment?') && await act(function () { return api('POST', '/payments/' + x.id + '/reject'); }, 'Payment rejected')) load(); } })); } }], r.data));
    }
    st.addEventListener('change', function () { act(load); });
    box.appendChild(head('Payments', 'Confirm or reject what shops have paid.', h('div', { class: 'row' }, st)));
    box.appendChild(h('div', { class: 'card' }, list));

    var shops = (await api('GET', '/tenants?limit=200')).data, pl = await plans();
    var tn = h('select', {}, shops.map(function (s) { return h('option', { value: s.id, text: s.name }); })), pn = h('select', {}, pl.map(function (p) { return h('option', { value: p.id, text: p.name }); }));
    var amt = h('input', { type: 'number', min: '1' }), dys = h('input', { type: 'number', min: '1', placeholder: 'default' }), mth = h('input', { value: 'mpesa' }), ref = h('input', { placeholder: 'M-Pesa code or reference' });
    box.appendChild(h('div', { class: 'card' }, h('h2', { text: 'Record a payment by hand' }), h('div', { class: 'row' }, field('Shop', tn), field('Plan', pn), field('Amount', amt), field('Days', dys), field('Method', mth), field('Reference', ref)),
      h('button', { class: 'btn primary', text: 'Record payment', onclick: async function () { var b = { tenant_id: tn.value, plan_id: pn.value, amount: Number(amt.value), method: mth.value.trim(), reference: ref.value.trim() || undefined }; if (dys.value) b.days = Number(dys.value); if (await act(function () { return api('POST', '/payments', b); }, 'Payment recorded')) { amt.value = ''; ref.value = ''; st.value = ''; load(); } } })));
    await load();
  };

  // ---------- inbox ----------
  views.inbox = async function (box) {
    var left = h('div', { class: 'card threads' }), right = h('div', { class: 'card' }, h('p', { class: 'muted', text: 'Pick a conversation.' })), st = h('select', {}, [h('option', { value: 'open', text: 'Open' }), h('option', { value: 'closed', text: 'Closed' })]);
    async function list() {
      var r = (await api('GET', '/support?status=' + st.value)).data; left.textContent = '';
      if (!r.length) left.appendChild(h('p', { class: 'muted', text: 'No conversations.' }));
      r.forEach(function (t) { left.appendChild(h('div', { class: 'th', onclick: function () { act(function () { return open(t.id); }); } }, h('b', { text: (t.unread_admin ? '● ' : '') + t.subject }), h('small', { text: t.tenant_name + ' · ' + ago(t.last_message_at) }), h('small', { text: t.last_message_preview || '' }))); });
      badge();
    }
    async function open(id) {
      var d = (await api('GET', '/support/' + id)).data; right.textContent = '';
      var msgs = h('div', { class: 'msgs' }, d.messages.map(function (m) { return h('div', { class: 'm ' + m.sender }, h('small', { text: (m.author_name || m.sender) + ' · ' + ago(m.created_at) }), m.body); }));
      var box2 = h('textarea', { rows: '3', maxlength: '2000', placeholder: 'Type your answer' });
      right.appendChild(h('div', { class: 'head' }, h('div', {}, h('h2', { text: d.thread.subject }), h('small', { class: 'muted', text: d.thread.tenant_name })), h('button', { class: 'btn', text: d.thread.status === 'open' ? 'Close' : 'Reopen', onclick: async function () { if (await act(function () { return api('PUT', '/support/' + id + '/status', { status: d.thread.status === 'open' ? 'closed' : 'open' }); })) { right.textContent = ''; list(); } } })));
      right.appendChild(msgs); right.appendChild(box2);
      right.appendChild(h('button', { class: 'btn primary', text: 'Send answer', onclick: async function () { if (!box2.value.trim()) return; if (await act(function () { return api('POST', '/support/' + id + '/reply', { body: box2.value.trim() }); }, 'Answer sent')) { open(id); list(); } } }));
      msgs.scrollTop = msgs.scrollHeight; list();
    }
    st.addEventListener('change', function () { right.textContent = ''; act(list); });
    box.appendChild(head('Inbox', 'Questions from shop owners and staff.', h('div', { class: 'row' }, st)));
    box.appendChild(h('div', { class: 'chat' }, left, right)); await list();
  };

  show();
})();
