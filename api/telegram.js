'use strict';
const crypto = require('crypto');
const C = require('../lib/core');
const { round, money, signed, esc, dayKey, fmtDate, ordered, label, idOf, totals, ledgerError, entryText, summaryText, telegram, send } = C;

/* ---------- database (optimistic locking so nothing gets overwritten) ---------- */
const table = () => `${process.env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/app_state?id=eq.owner`;
async function db(url, opt = {}) {
  const k = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const r = await fetch(url, { ...opt, headers: { apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', Prefer: 'return=representation' }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`Database error ${r.status}`);
  return r.json();
}
async function load() {
  const row = (await db(table() + '&select=payload,updated_at'))[0];
  if (!row || !row.payload) throw new Error('No saved data yet. Sign in on the website once first.');
  row.payload.history = Array.isArray(row.payload.history) ? row.payload.history : [];
  return row;
}
async function commit(row, payload) {
  const s = totals(payload.history);
  const match = row.updated_at ? `eq.${encodeURIComponent(row.updated_at)}` : 'is.null';
  const rows = await db(`${table()}&updated_at=${match}`, { method: 'PATCH', body: JSON.stringify({ payload: { ...payload, invested: s.invested, profit: s.profit, withdrawn: s.withdrawn }, updated_at: new Date().toISOString() }) });
  return rows.length === 1;
}

/* ---------- input fields ---------- */
const num = (min, max) => v => { const n = Number(String(v).replace(/[$,\s]/g, '')); return String(v).trim() !== '' && Number.isFinite(n) && n >= min && n <= max ? n : undefined; };
const cash = v => { const n = num(0.01, 1e9)(v); return n === undefined ? undefined : round(n); };
const text = max => v => v.trim().slice(0, max) || undefined;
function parseDate(v) {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(v === 'today' ? dayKey(Date.now()) : v === 'yesterday' ? dayKey(Date.now() - 864e5) : v.trim());
  if (!m || m[0] > dayKey(Date.now())) return undefined;
  const t = Date.UTC(+m[1], m[2] - 1, +m[3], 6, 30); // noon IST
  if (dayKey(t) !== m[0]) return undefined;
  return m[0] === dayKey(Date.now()) ? Date.now() : t + Date.now() % 3600000;
}
const stamp = v => {
  if (v === 'now') v = new Date().toLocaleString('sv-SE', { timeZone: C.TZ });
  const m = /^(\d{4}-\d\d-\d\d)(?: (\d\d):(\d\d))?/.exec(v.trim());
  return m && parseDate(m[1]) !== undefined && +(m[2] || 0) < 24 && +(m[3] || 0) < 60 ? `${m[1]} ${m[2] || '12'}:${m[3] || '00'}` : undefined;
};
const price = num(0, 1e9), pl = num(-1e9, 1e9);
// key: [title, prompt, parser, quick choices, optional]
const F = {
  amount: ['Amount', 'Enter the amount in USD', cash, ['10', '50', '100', '500', '1000']],
  date: ['Date', 'Pick a date or type YYYY-MM-DD', parseDate, [['Today', 'today'], ['Yesterday', 'yesterday']]],
  sym: ['Symbol', 'Symbol', v => /^[\w.#/-]{2,20}$/.test(v.trim()) ? v.trim().toUpperCase() : undefined, ['XAUUSD', 'EURUSD', 'GBPUSD', 'BTCUSD', 'US30']],
  side: ['Side', 'Long or Short?', v => /^(long|buy)$/i.test(v) ? 'Long' : /^(short|sell)$/i.test(v) ? 'Short' : undefined, ['Long', 'Short']],
  lots: ['Lots', 'Lot size', num(0.001, 1e5), ['0.01', '0.05', '0.1', '0.5', '1']],
  entry: ['Entry price', 'Entry price', price],
  exit: ['Exit price', 'Exit price', price],
  sl: ['Stop loss', 'Stop loss', price, null, true],
  tp: ['Take profit', 'Take profit', price, null, true],
  profit: ['Gross P/L', 'Profit or loss before fees. Use a minus sign for a loss, e.g. -25.50', pl],
  com: ['Commission', 'Commission. Skip to calculate it from your per-lot setting', pl, null, true],
  swap: ['Swap', 'Swap', pl, ['0'], true],
  open: ['Open time', 'Open time, YYYY-MM-DD HH:MM (IST)', stamp, null, true],
  close: ['Close time', 'Close time, YYYY-MM-DD HH:MM (IST)', stamp, [['Now', 'now']]],
  ticket: ['Ticket', 'Ticket number', text(30), null, true],
  setup: ['Setup', 'Setup name', text(60), null, true],
  tags: ['Tags', 'Tags, separated by commas', text(120), null, true],
  note: ['Note', 'Your note', text(1000), null, true]
};
const TRADE = ['sym', 'side', 'lots', 'entry', 'exit', 'sl', 'tp', 'profit', 'com', 'swap', 'open', 'close', 'ticket', 'setup', 'tags', 'note'];
const STEPS = { invest: ['amount', 'date'], withdraw: ['amount', 'date'], profit: ['amount', 'date'], loss: ['amount', 'date'], trade: TRADE };
const EXTRA = { invest: ['note'], withdraw: ['note'], profit: ['setup', 'tags', 'note'], loss: ['setup', 'tags', 'note'], trade: [] };
const fieldsFor = e => e.tr ? TRADE : ['amount', 'date', ...(e.type === 'profit' ? ['setup', 'tags', 'note'] : ['note'])];

// A deposit saved on the same day counts before the trade, whatever time it was typed in.
const afterDeposit = (h, day, t) => h.reduce((at, x) => x.type === 'invest' && dayKey(x.t) === day && x.t >= at ? x.t + 1 : at, t);
function build(flow, d, p) {
  const extras = Object.fromEntries(['setup', 'tags', 'note'].filter(k => d[k]).map(k => [k, d[k]]));
  if (flow !== 'trade') return { type: flow === 'loss' ? 'profit' : flow, amount: flow === 'loss' ? -d.amount : d.amount, t: d.date, ...extras };
  const tr = {};
  for (const k of TRADE.slice(0, 13)) tr[k] = d[k] === undefined ? null : d[k];
  tr.com = round(-Math.abs(d.com !== undefined ? d.com : Number(p.commissionPerLot || 0) * d.lots));
  tr.swap = tr.swap || 0;
  const [day, hm] = tr.close.split(' ');
  const t = afterDeposit(p.history, day, Date.parse(`${day}T${hm || '12:00'}:00+05:30`));
  return { type: 'profit', amount: round(tr.profit + tr.com + tr.swap), t, tr, ...extras };
}
function edit(old, k, value, p) {
  const e = { ...old };
  if (['setup', 'tags', 'note'].includes(k)) { if (value === undefined) delete e[k]; else e[k] = value; return e; }
  if (k === 'date') { e.t = value; return e; }
  if (k === 'amount') { e.amount = old.amount < 0 ? -value : value; return e; }
  e.tr = { ...old.tr, [k]: value === undefined ? null : value };
  if (k === 'com') e.tr.com = round(-Math.abs(value !== undefined ? value : Number(p.commissionPerLot || 0) * e.tr.lots));
  if (['profit', 'com', 'swap', 'lots'].includes(k)) e.amount = round(Number(e.tr.profit || 0) - Math.abs(e.tr.com || 0) + Number(e.tr.swap || 0));
  if (k === 'close') e.t = afterDeposit(p.history, value.slice(0, 10), Date.parse(value.replace(' ', 'T') + ':00+05:30'));
  return e;
}

/* ---------- keyboards and views ---------- */
const btn = (t, d) => ({ text: t, callback_data: d });
const inline = rows => ({ inline_keyboard: rows.filter(r => r.length) });
const chunk = (a, n) => a.length ? [a.slice(0, n), ...chunk(a.slice(n), n)] : [];
const KEYS = { '➕ Invest': 'new:invest', '💰 Profit': 'new:profit', '📉 Loss': 'new:loss', '💸 Withdraw': 'new:withdraw', '💹 Log trade': 'new:trade', '📊 Dashboard': 'dash', '🧾 History': 'hist:0', '☰ Menu': 'menu' };
const keyboard = { keyboard: chunk(Object.keys(KEYS), 2).map(r => r.map(t => ({ text: t }))), resize_keyboard: true, is_persistent: true };
const menu = inline([[btn('➕ Invest', 'new:invest'), btn('💸 Withdraw', 'new:withdraw')], [btn('💰 Profit', 'new:profit'), btn('📉 Loss', 'new:loss')], [btn('💹 Log full trade', 'new:trade')], [btn('📊 Dashboard', 'dash'), btn('📈 Report', 'report')], [btn('🧾 History', 'hist:0'), btn('🔎 Search', 'ask:search')], [btn('📅 Day', 'ask:day'), btn('🗓 Month', 'ask:month')], [btn('⚙️ Commission', 'ask:commission'), btn('🗂 Backup', 'backup')]]);
const back = inline([[btn('☰ Menu', 'menu')]]);
const out = (t, m = back) => ({ text: t, markup: m });
const line = e => `${fmtDate(e.t)} · ${label(e)} ${money(e.amount)}${e.tr ? ' · ' + e.tr.sym : ''}`;

function list(title, entries, page = 0, pager) {
  if (!entries.length) return out(`<b>${title}</b>\nNothing found.`);
  const sorted = ordered(entries).reverse(), pages = Math.ceil(sorted.length / 8), n = Math.min(Math.max(page, 0), pages - 1);
  const rows = sorted.slice(n * 8, n * 8 + 8).map(e => [btn(line(e), 'view:' + idOf(e))]);
  if (pager) rows.push([...(n ? [btn('⬅️ Newer', `hist:${n - 1}`)] : []), ...(n < pages - 1 ? [btn('Older ➡️', `hist:${n + 1}`)] : [])]);
  rows.push([btn('☰ Menu', 'menu')]);
  return out(`<b>${title}</b> (${sorted.length})${pager ? ` · page ${n + 1}/${pages}` : sorted.length > 8 ? '\nShowing the latest 8.' : ''}\nTap an entry for details.`, inline(rows));
}
const detail = e => out(entryText(e), inline([[btn('✏️ Edit', 'edit:' + idOf(e)), btn('🗑 Delete', 'askdel:' + idOf(e))], [btn('🧾 History', 'hist:0'), btn('☰ Menu', 'menu')]]));
function report(h) {
  const tr = ordered(h.filter(e => e.type === 'profit')), wins = tr.filter(e => e.amount > 0), losses = tr.filter(e => e.amount < 0);
  const sum = a => round(a.reduce((x, e) => x + e.amount, 0)), gw = sum(wins), gl = sum(losses), days = {};
  let streak = 0, longW = 0, longL = 0, cum = 0, peak = 0, dd = 0;
  for (const e of tr) {
    days[dayKey(e.t)] = round((days[dayKey(e.t)] || 0) + e.amount);
    if (e.amount) streak = e.amount > 0 ? Math.max(streak, 0) + 1 : Math.min(streak, 0) - 1;
    longW = Math.max(longW, streak); longL = Math.max(longL, -streak);
    cum = round(cum + e.amount); peak = Math.max(peak, cum); dd = Math.min(dd, round(cum - peak));
  }
  const d = Object.entries(days).sort((a, b) => b[1] - a[1]);
  return ['<b>📈 Trading report</b>', `Records: ${tr.length} (${wins.length} wins, ${losses.length} losses)`, `Win rate: ${tr.length ? (wins.length / tr.length * 100).toFixed(1) + '%' : '—'}`, `Profit factor: ${gl ? (gw / -gl).toFixed(2) : gw ? '∞' : '—'}`, `Net P/L: ${signed(gw + gl)}`, `Average win: ${money(wins.length ? gw / wins.length : 0)} · Average loss: ${money(losses.length ? gl / losses.length : 0)}`, `Largest win: ${money(Math.max(0, ...wins.map(e => e.amount)))} · Largest loss: ${money(Math.min(0, ...losses.map(e => e.amount)))}`, `Best day: ${d.length ? d[0][0] + ' ' + signed(d[0][1]) : '—'}`, `Worst day: ${d.length ? d[d.length - 1][0] + ' ' + signed(d[d.length - 1][1]) : '—'}`, `Current streak: ${streak ? Math.abs(streak) + (streak > 0 ? ' wins' : ' losses') : '—'}`, `Longest: ${longW} wins, ${longL} losses`, `Max drawdown: ${money(dd)}`].join('\n');
}

/* ---------- wizard ---------- */
function ask(s) {
  const k = s.field, [title, prompt, , choices, optional] = F[k];
  let quick = (choices || []).map(c => Array.isArray(c) ? c : [c, c]);
  if (k === 'amount' && s.flow === 'withdraw' && s.balance > 0) quick = [25, 50, 100].map(n => [`${n}% (${money(s.balance * n / 100)})`, String(Math.floor(s.balance * n) / 100)]);
  const rows = chunk(quick.map(([t, v]) => btn(t, 'val:' + v)), k === 'amount' && s.flow === 'withdraw' ? 1 : 3);
  if (optional) rows.push([btn('⏭ Skip / clear', 'skip')]);
  rows.push([...(!s.entry && (s.review || s.i > 0) ? [btn('⬅️ Back', 'back')] : []), btn('✖️ Cancel', 'cancel')]);
  const steps = STEPS[s.flow];
  const where = steps && !s.review ? ` · step ${steps.indexOf(k) + 1}/${steps.length}` : '';
  return out(`<b>${s.entry ? 'Edit ' + title.toLowerCase() : title}</b>${where}\n${prompt}:`, inline(rows));
}
function review(s, p) {
  const e = build(s.flow, s.data, p), after = totals([...p.history, e]);
  const edits = [...STEPS[s.flow], ...EXTRA[s.flow]].map(k => btn((s.data[k] === undefined ? '➕ ' : '✏️ ') + F[k][0], 'fix:' + k));
  return out(`<b>Check before saving</b>\n\n${entryText(e)}\n\nBalance after saving: <b>${money(after.balance)}</b>`, inline([[btn('✅ Save', 'save')], ...chunk(edits, 3), [btn('✖️ Cancel', 'cancel')]]));
}
// Move to the next step, or to the confirmation screen.
function advance(s, p) {
  const steps = STEPS[s.flow];
  if (!s.review && s.i < steps.length - 1) { s.field = steps[++s.i]; return ask(s); }
  s.review = true; s.field = null; return review(s, p);
}
function change(p, next) {
  const err = ledgerError(next);
  if (err && !ledgerError(p.history)) return err;
  p.history = ordered(next); return null;
}

// Handles one action against a draft of the data. Returns the messages to send.
function act(p, bot, action, typed) {
  const s = bot.session, h = p.history;
  const [cmd, ...restParts] = action.split(':'), arg = restParts.join(':');
  const find = id => h.find(e => idOf(e) === id);
  const drop = () => { delete bot.session; };

  if (cmd === 'menu') { drop(); return [out('<b>Investment Panel</b>\nWhat would you like to do?', menu)]; }
  if (cmd === 'cancel') { drop(); return [out('Cancelled. Nothing was changed.', menu)]; }
  if (cmd === 'dash') { drop(); return [out('📊 ' + summaryText(h) + `\nEntries: ${h.length}`, inline([[btn('📈 Report', 'report'), btn('🧾 History', 'hist:0')], [btn('☰ Menu', 'menu')]]))]; }
  if (cmd === 'report') { drop(); return [out(report(h) + '\n\n' + summaryText(h))]; }
  if (cmd === 'hist') { drop(); return [list('🧾 History', h, Number(arg) || 0, true)]; }
  if (cmd === 'view') { drop(); const e = find(arg); return [e ? detail(e) : out('That entry changed or was removed. Open History again.')]; }
  if (cmd === 'new') {
    const n = bot.session = { flow: arg, i: 0, field: STEPS[arg][0], data: {}, balance: totals(h).balance };
    if (arg === 'withdraw' && n.balance <= 0) { drop(); return [out('There is no balance to withdraw.')]; }
    return [ask(n)];
  }
  if (cmd === 'ask') {
    const q = { search: 'Type a symbol, ticket, setup, tag or note to search', day: 'Type a date: YYYY-MM-DD', month: 'Type a month: YYYY-MM', commission: `Commission per lot is ${p.commissionPerLot ? money(p.commissionPerLot) : 'not set'}. Type the new amount` }[arg];
    bot.session = { query: arg };
    return [out(q + ':', inline([[btn('✖️ Cancel', 'cancel')]]))];
  }
  if (cmd === 'askdel') { const e = find(arg); return [e ? out('<b>Delete this entry?</b>\n\n' + entryText(e), inline([[btn('🗑 Yes, delete', 'del:' + arg), btn('Keep it', 'view:' + arg)]])) : out('Entry not found.')]; }
  if (cmd === 'del') {
    const e = find(arg); if (!e) return [out('Entry already removed.')];
    const at = h.indexOf(e);
    p.history = h.filter((_, i) => i !== at);
    bot.deleted = e; drop();
    return [out(`🗑 <b>Deleted</b>\n${entryText(e)}\n\n${summaryText(p.history)}`, inline([[btn('↩️ Undo', 'undo'), btn('☰ Menu', 'menu')]]))];
  }
  if (cmd === 'undo') {
    if (!bot.deleted) return [out('Nothing to undo.')];
    const e = bot.deleted;
    p.history = ordered([...h, e]);
    delete bot.deleted; return [out('↩️ Restored.'), detail(e)];
  }
  if (cmd === 'edit') {
    const e = find(arg); if (!e) return [out('Entry not found.')];
    return [out(entryText(e) + '\n\n<b>What do you want to change?</b>', inline([...chunk(fieldsFor(e).map(k => btn(F[k][0], `set:${arg}:${k}`)), 3), [btn('⬅️ Back', 'view:' + arg)]]))];
  }
  if (cmd === 'set') {
    const [id, k] = restParts, e = find(id); if (!e || !F[k]) return [out('Entry not found.')];
    bot.session = { entry: id, field: k, flow: e.tr ? 'trade' : e.type };
    return [ask(bot.session)];
  }
  if (cmd === 'fix' && s && s.review && F[arg]) { s.field = arg; return [ask(s)]; }
  if (cmd === 'back' && s && !s.entry) {
    if (s.review && s.field) { s.field = null; return [review(s, p)]; }
    if (s.review) { s.review = false; s.i = STEPS[s.flow].length - 1; } else s.i = Math.max(0, s.i - 1);
    s.field = STEPS[s.flow][s.i]; return [ask(s)];
  }
  if (cmd === 'save' && s && s.review) {
    const e = build(s.flow, s.data, p), err = ledgerError([...h, e]);
    if (err) return [out('❌ Not saved. ' + err + '\nTap a button above to fix it.')];
    p.history = ordered([...h, e]); drop();
    return [out(`✅ <b>Saved</b>\n${entryText(e)}\n\n${summaryText(p.history)}`, inline([[btn('✏️ Edit', 'edit:' + idOf(e)), btn('↩️ Remove', 'del:' + idOf(e))], [btn('➕ Add another', 'new:' + s.flow), btn('☰ Menu', 'menu')]]))];
  }
  if (s && s.query && cmd === 'text') {
    const v = typed.trim();
    if (s.query === 'search') { drop(); return [list('🔎 Search results', h.filter(e => [e.note, e.setup, e.tags, e.type, e.tr && Object.values(e.tr).join(' ')].join(' ').toLowerCase().includes(v.toLowerCase())))]; }
    if (s.query === 'commission') {
      const n = num(0, 1e5)(v); if (n === undefined) return [out('Type zero or a positive number.')];
      p.commissionPerLot = String(round(n)); drop(); return [out(`✅ Commission per lot set to ${money(n)}.`)];
    }
    const pattern = s.query === 'day' ? /^\d{4}-\d\d-\d\d$/ : /^\d{4}-\d\d$/;
    if (!pattern.test(v)) return [out(`Use the format ${s.query === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM'}.`)];
    const rows = h.filter(e => dayKey(e.t).startsWith(v)), sum = type => money(rows.filter(e => e.type === type).reduce((a, e) => a + e.amount, 0));
    drop();
    return [out(`<b>${v} summary</b>\nInvested: ${sum('invest')}\nWithdrawn: ${sum('withdraw')}\nTrading P/L: ${sum('profit')}`), list('Entries', rows)];
  }
  // A value for the current step (typed, tapped or skipped).
  if (s && s.field && ['text', 'val', 'skip'].includes(cmd)) {
    const k = s.field, [title, , parse, , optional] = F[k];
    let value;
    if (cmd === 'skip') { if (!optional) return [ask(s)]; }
    else {
      value = parse(cmd === 'val' ? arg : typed);
      if (value === undefined) return [out(`⚠️ That is not a valid ${title.toLowerCase()}.`, undefined), ask(s)];
    }
    if (s.entry) {
      const old = find(s.entry); if (!old) { drop(); return [out('Entry not found.')]; }
      const e = edit(old, k, value, p), at = h.indexOf(old), err = change(p, h.map((x, i) => i === at ? e : x));
      if (err) return [out('❌ Not updated. ' + err), ask(s)];
      drop(); return [out('✅ Updated.'), detail(e)];
    }
    if (value === undefined) delete s.data[k]; else s.data[k] = value;
    return [advance(s, p)];
  }
  return [out('Please use the buttons below, or tap Menu.', menu)];
}

/* ---------- commands ---------- */
const COMMANDS = [['menu', 'Main menu'], ['add', 'Add investment'], ['profit', 'Add profit'], ['loss', 'Add loss'], ['withdraw', 'Withdraw'], ['trade', 'Log a full trade'], ['dashboard', 'Balances'], ['report', 'Statistics'], ['history', 'History and editing'], ['search', 'Search'], ['backup', 'Download backup'], ['cancel', 'Cancel current step']];
const ALIAS = { '/menu': 'menu', '/start': 'menu', '/help': 'menu', '/add': 'new:invest', '/profit': 'new:profit', '/loss': 'new:loss', '/withdraw': 'new:withdraw', '/trade': 'new:trade', '/dashboard': 'dash', '/balance': 'dash', '/report': 'report', '/history': 'hist:0', '/trades': 'hist:0', '/search': 'ask:search', '/day': 'ask:day', '/month': 'ask:month', '/commission': 'ask:commission', '/settings': 'ask:commission', '/backup': 'backup', '/cancel': 'cancel' };

async function backup(chat) {
  const { payload } = await load(), { _bot, ...data } = payload, form = new FormData();
  form.append('chat_id', String(chat));
  form.append('caption', `Backup · ${data.history.length} entries`);
  form.append('document', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `investment-backup-${dayKey(Date.now())}.json`);
  await telegram('sendDocument', form, true);
}

// Load, apply, save. Retries if the website saved in between; ignores Telegram redeliveries.
async function run(updateId, action, typed, extra) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await load(), p = structuredClone(row.payload), bot = p._bot || (p._bot = {});
    if ((bot.seen || []).includes(updateId)) return [];
    bot.seen = [...(bot.seen || []), updateId].slice(-30);
    let messages = act(p, bot, action, typed);
    // "/profit 25 2026-12-30 note" goes straight to the confirmation screen.
    if (extra.length && action.startsWith('new:') && bot.session && action !== 'new:trade') {
      const s = bot.session, amount = cash(extra[0]), date = parseDate(extra[1] || 'today');
      if (amount !== undefined && date !== undefined) {
        Object.assign(s.data, { amount, date }, extra.length > 2 ? { note: extra.slice(2).join(' ').slice(0, 1000) } : {});
        s.review = true; s.field = null; messages = [review(s, p)];
      }
    }
    if (await commit(row, p)) return messages;
  }
  throw new Error('The data is busy. Please try again.');
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).json({ ok: true, service: 'investment-panel-telegram' });
  const env = process.env;
  if (['TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'TELEGRAM_WEBHOOK_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].some(k => !env[k])) return res.status(500).json({ ok: false, error: 'Server configuration incomplete' });
  const hash = v => crypto.createHash('sha256').update(String(v || '')).digest();
  if (!crypto.timingSafeEqual(hash(req.headers['x-telegram-bot-api-secret-token']), hash(env.TELEGRAM_WEBHOOK_SECRET))) return res.status(401).json({ ok: false, error: 'Webhook secret mismatch' });

  const u = req.body || {}, q = u.callback_query, m = q ? q.message : u.message, from = q ? q.from : m && m.from;
  const done = () => res.status(200).json({ ok: true });
  if (!m || !m.chat || !from) return done();
  const chat = m.chat.id, owner = String(env.TELEGRAM_OWNER_ID);
  if (String(from.id) !== owner || String(chat) !== owner) return done();
  try {
    if (q) await telegram('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    let action = q ? String(q.data || '') : 'text', typed = q ? '' : String(m.text || '').trim(), extra = [];
    if (!q && Object.hasOwn(KEYS, typed)) action = KEYS[typed];
    else if (typed.startsWith('/')) {
      const [name, ...args] = typed.split(/\s+/);
      action = ALIAS[name.split('@')[0].toLowerCase()] || 'menu'; extra = args;
      if (name.startsWith('/start')) {
        await telegram('setMyCommands', { commands: COMMANDS.map(([command, description]) => ({ command, description })) }).catch(() => {});
        await send(chat, '👋 Quick buttons are ready below.', keyboard);
      }
    }
    if (!q && !typed) return done();
    if (action === 'backup') await backup(chat);
    else for (const msg of await run(u.update_id, action, typed, extra)) await send(chat, msg.text, msg.markup);
  } catch (error) {
    console.error('Telegram bot error:', error.message);
    await send(chat, `⚠️ Something went wrong: ${esc(error.message)}\nCheck 🧾 History before trying again.`).catch(() => {});
  }
  return done();
};
