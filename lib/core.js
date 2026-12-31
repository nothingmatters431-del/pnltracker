'use strict';
const crypto = require('crypto');
const TZ = 'Asia/Kolkata';
const round = n => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
const money = n => { const v = round(n); return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
const signed = n => (round(n) > 0 ? '+' : '') + money(n);
const esc = v => String(v == null || v === '' ? '—' : v).slice(0, 1000).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, ' ');
const dayKey = t => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(Number(t)));
const fmtDate = t => new Date(Number(t)).toLocaleDateString('en-IN', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric' });
const rank = { invest: 0, profit: 1, withdraw: 2 };
const ordered = h => h.slice().sort((a, b) => a.t - b.t || rank[a.type] - rank[b.type]);
const label = e => e.type === 'invest' ? '💼 Investment' : e.type === 'withdraw' ? '💸 Withdrawal' : Number(e.amount) < 0 ? '📉 Loss' : '💰 Profit';
const stable = v => v && typeof v === 'object' ? (Array.isArray(v) ? '[' + v.map(stable).join() + ']' : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join() + '}') : JSON.stringify(v);
const idOf = e => crypto.createHash('sha1').update(stable(e)).digest('hex').slice(0, 10);

// Same rules as the website: withdrawals come out of profit first, then capital.
function apply(s, e) {
  const a = Number(e.amount || 0);
  if (e.type === 'invest') s.invested += a;
  else if (e.type === 'profit') s.profit += a;
  else { const p = Math.min(Math.max(0, s.profit), a); s.profit -= p; s.invested -= a - p; s.withdrawn += a; }
  for (const k in s) s[k] = round(s[k]);
  return s;
}
function totals(h) {
  const s = ordered(h).reduce(apply, { invested: 0, profit: 0, withdrawn: 0 });
  return { ...s, balance: round(s.invested + s.profit) };
}
function ledgerError(h) {
  const s = { invested: 0, profit: 0, withdrawn: 0 };
  for (const e of ordered(h)) {
    if (e.type === 'profit' && round(s.invested + s.profit) <= 0.005) return `No capital was available on ${fmtDate(e.t)}. Add an investment on or before that date first.`;
    apply(s, e);
    if (round(s.invested + s.profit) < -0.005) return `Balance would become negative on ${fmtDate(e.t)}.`;
  }
  return null;
}
function entryText(e) {
  const out = [`<b>${label(e)}: ${money(e.amount)}</b>`, `📅 ${fmtDate(e.t)}`];
  const t = e.tr;
  if (t) out.push(
    `${esc(t.sym)} · ${esc(t.side)} · ${esc(t.lots)} lot`,
    `Entry ${esc(t.entry)} → Exit ${esc(t.exit)}`,
    `SL ${esc(t.sl)} · TP ${esc(t.tp)}`,
    `Gross ${money(t.profit)} · Commission ${money(t.com)} · Swap ${money(t.swap)}`,
    `Open ${esc(t.open)} · Close ${esc(t.close)}`,
    `Ticket ${esc(t.ticket)}`);
  for (const [k, n] of [['setup', 'Setup'], ['tags', 'Tags'], ['note', 'Note']]) if (e[k]) out.push(`${n}: ${esc(e[k])}`);
  return out.join('\n');
}
function summaryText(h) {
  const s = totals(h), today = dayKey(Date.now());
  const pnl = prefix => h.filter(e => e.type === 'profit' && dayKey(e.t).startsWith(prefix)).reduce((a, e) => a + Number(e.amount), 0);
  return [`<b>Account now</b>`, `Balance: <b>${money(s.balance)}</b>`, `Invested: ${money(s.invested)}`, `Profit/loss: ${signed(s.profit)}`, `Withdrawn: ${money(s.withdrawn)}`, `Today: ${signed(pnl(today))} · This month: ${signed(pnl(today.slice(0, 7)))}`, ...(ledgerError(h) ? [`⚠️ ${ledgerError(h)} Add an investment or delete the entries that do not fit.`] : [])].join('\n');
}

async function telegram(method, body, isForm) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: isForm ? undefined : { 'content-type': 'application/json' },
      body: isForm ? body : JSON.stringify(body), signal: AbortSignal.timeout(12000)
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok) return d.result;
    const wait = Number(d.parameters && d.parameters.retry_after) || attempt;
    if (attempt >= 3 || (r.status !== 429 && r.status < 500) || wait > 5) throw new Error(d.description || `Telegram error ${r.status}`);
    await new Promise(ok => setTimeout(ok, wait * 1000));
  }
}
// Splits on line breaks so HTML tags are never cut in half.
async function send(chat, text, markup) {
  const chunks = [''];
  for (const line of String(text).split('\n')) {
    const last = chunks.length - 1;
    if (chunks[last] && chunks[last].length + line.length > 3800) chunks.push(line);
    else chunks[last] += (chunks[last] ? '\n' : '') + line;
  }
  for (let i = 0; i < chunks.length; i++) await telegram('sendMessage', { chat_id: chat, text: chunks[i], parse_mode: 'HTML', disable_web_page_preview: true, ...(markup && i === chunks.length - 1 ? { reply_markup: markup } : {}) });
}
module.exports = { TZ, round, money, signed, esc, dayKey, fmtDate, ordered, label, idOf, totals, ledgerError, entryText, summaryText, telegram, send };
