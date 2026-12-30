const OWNER_ID = '6606979927';
const TABLE_URL = () => `${process.env.SUPABASE_URL}/rest/v1/app_state`;

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}
function money(n) { return '$' + Number(n || 0).toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2}); }
function round(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
function sortHistory(h) {
  const rank = { invest: 0, profit: 1, withdraw: 2 };
  return h.slice().sort((a,b) => (Number(a.t)-Number(b.t)) || ((rank[a.type] ?? 9)-(rank[b.type] ?? 9)));
}
function calculate(h) {
  const s = { invested: 0, profit: 0, withdrawn: 0 };
  for (const e of h) {
    const a = Number(e.amount);
    if (e.type === 'invest') s.invested += a;
    else if (e.type === 'profit') s.profit += a;
    else if (e.type === 'withdraw') {
      if (s.profit > 0) { const fromProfit = Math.min(a, s.profit); s.profit -= fromProfit; s.invested -= a - fromProfit; }
      else s.invested -= a;
      s.withdrawn += a;
    }
    s.invested = round(s.invested); s.profit = round(s.profit); s.withdrawn = round(s.withdrawn);
  }
  return s;
}
function ledgerError(h) {
  const s = { invested: 0, profit: 0 };
  const ordered = sortHistory(h);
  for (const e of ordered) {
    const balance = round(s.invested + s.profit);
    if (e.type === 'profit' && balance <= 0.005) return `No capital available on ${new Date(e.t).toLocaleDateString('en-US')}. Add an investment dated on or before that day first.`;
    if (e.type === 'invest') s.invested += e.amount;
    else if (e.type === 'profit') s.profit += e.amount;
    else if (e.type === 'withdraw') {
      if (s.profit > 0) { const x = Math.min(e.amount, s.profit); s.profit -= x; s.invested -= e.amount - x; }
      else s.invested -= e.amount;
    }
    if (round(s.invested + s.profit) < -0.005) return `This would make the balance negative on ${new Date(e.t).toLocaleDateString('en-US')}.`;
  }
  return null;
}
function parseDate(s) {
  if (!s) return Date.now();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y,m,d] = s.split('-').map(Number);
  const dt = new Date(y,m-1,d,12,0,0,0);
  if (dt.getFullYear() !== y || dt.getMonth() !== m-1 || dt.getDate() !== d || dt.getTime() > Date.now()) return null;
  return dt.getTime();
}
function parseAmount(s) {
  if (!/^(?:\d+\.?\d*|\.\d{1,2})$/.test(s || '')) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 && n <= 1000000000 ? round(n) : null;
}
async function telegram(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(body)
  });
  const data = await r.json();
  if (!r.ok || !data.ok) throw new Error(data.description || `Telegram API ${r.status}`);
  return data.result;
}
async function reply(chatId, text) {
  // Telegram message limit is 4096 chars.
  const chunks = String(text).match(/[\s\S]{1,3900}/g) || [''];
  for (const chunk of chunks) await telegram('sendMessage', {chat_id: chatId, text: chunk, disable_web_page_preview: true});
}
async function loadState() {
  const r = await fetch(`${TABLE_URL()}?id=eq.owner&select=payload`, {
    headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` }
  });
  if (!r.ok) throw new Error(`Database read failed (${r.status})`);
  const rows = await r.json();
  if (!rows.length) throw new Error('The owner app_state row was not found.');
  const payload = rows[0].payload || {};
  return Array.isArray(payload.history) ? payload.history : [];
}
async function saveState(history) {
  const s = calculate(history);
  const payload = {history, invested:s.invested, profit:s.profit, withdrawn:s.withdrawn};
  const r = await fetch(`${TABLE_URL()}?on_conflict=id`, {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type':'application/json', Prefer:'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify({id:'owner', payload, updated_at:new Date().toISOString()})
  });
  if (!r.ok) throw new Error(`Database save failed (${r.status}): ${(await r.text()).slice(0,300)}`);
}
function help() {
  return `📊 Investment Panel Bot\n\n/dashboard — current balances\n/history [number] — recent entries\n/trades — trade summary\n/add amount [YYYY-MM-DD] — add capital\n/profit amount [YYYY-MM-DD] [note] — log profit\n/loss amount [YYYY-MM-DD] [note] — log loss\n/withdraw amount [YYYY-MM-DD] — withdraw funds\n/delete number — delete an entry from /history\n/edit number amount — change an entry amount\n/backup — send a JSON backup\n/help — command guide\n\nAmounts are in USD. Dates use YYYY-MM-DD. For /loss, enter a positive amount; the bot records it as negative.`;
}
async function handleCommand(chatId, raw) {
  const parts = raw.trim().split(/\s+/);
  const command = (parts.shift() || '').split('@')[0].toLowerCase();
  const args = parts;
  let h = await loadState();
  const s = calculate(h);
  if (command === '/start' || command === '/help') return reply(chatId, help());
  if (command === '/dashboard' || command === '/balance') {
    return reply(chatId, `📊 Investment Panel\n\nTotal balance: ${money(s.invested+s.profit)}\nInvested capital: ${money(s.invested)}\nProfit / loss: ${money(s.profit)}\nTotal withdrawn: ${money(s.withdrawn)}\nEntries: ${h.length}`);
  }
  if (command === '/history') {
    const n = Math.min(30, Math.max(1, Number(args[0]) || 10));
    const rows = sortHistory(h).slice(-n).reverse();
    if (!rows.length) return reply(chatId, 'No entries yet.');
    const text = rows.map((e,i) => {
      const originalIndex = h.indexOf(e) + 1;
      const label = e.type === 'invest' ? 'Investment' : e.type === 'withdraw' ? 'Withdrawal' : (e.amount < 0 ? 'Loss' : 'Profit');
      const details = e.tr ? ` · ${e.tr.sym || 'Trade'}${e.tr.side ? ' '+e.tr.side : ''}` : '';
      return `${i+1}. #${originalIndex} ${new Date(e.t).toLocaleDateString('en-GB')} · ${label}${details} · ${money(e.amount)}`;
    }).join('\n');
    return reply(chatId, `🧾 Recent entries\n${text}\n\nUse /delete number or /edit number amount. The number after # is the entry number in the stored history.`);
  }
  if (command === '/trades') {
    const trades = h.filter(e => e.type === 'profit' && e.tr);
    const wins = trades.filter(e => e.amount > 0).length;
    const losses = trades.filter(e => e.amount < 0).length;
    const net = round(trades.reduce((a,e)=>a+Number(e.amount||0),0));
    const commission = round(trades.reduce((a,e)=>a+Number(e.tr?.com||0),0));
    return reply(chatId, `📈 Trade summary\n\nTrades: ${trades.length}\nWins: ${wins}\nLosses: ${losses}\nWin rate: ${trades.length ? (wins/trades.length*100).toFixed(1)+'%' : '—'}\nNet trade P/L: ${money(net)}\nCommissions: ${money(commission)}\n\nDetailed trade imports and editing will be added in the next bot iteration.`);
  }
  if (command === '/add' || command === '/profit' || command === '/loss' || command === '/withdraw') {
    const amount = parseAmount(args[0]);
    const date = parseDate(args[1]);
    if (amount === null || date === null) return reply(chatId, `Format: ${command} amount [YYYY-MM-DD]\nExample: ${command} 250 2026-12-30`);
    const type = command === '/add' ? 'invest' : command === '/withdraw' ? 'withdraw' : 'profit';
    const signed = command === '/loss' ? -amount : amount;
    const entry = {type, amount:signed, t:date};
    if (command === '/profit' || command === '/loss') {
      const note = args.slice(2).join(' ');
      if (note) entry.note = note;
    }
    const next = sortHistory([...h, entry]);
    const problem = ledgerError(next);
    if (problem) return reply(chatId, `❌ Not saved. ${problem}`);
    await saveState(next);
    return reply(chatId, `✅ ${type === 'invest' ? 'Investment added' : type === 'withdraw' ? 'Withdrawal recorded' : signed < 0 ? 'Loss recorded' : 'Profit recorded'}.\nAmount: ${money(signed)}\nDate: ${new Date(date).toLocaleDateString('en-GB')}\nNew balance: ${money(calculate(next).invested + calculate(next).profit)}`);
  }
  if (command === '/delete') {
    const idx = Number(args[0]);
    if (!Number.isInteger(idx) || idx < 1 || idx > h.length) return reply(chatId, 'Format: /delete number\nUse /history to find the entry number.');
    const removed = h[idx-1];
    const next = h.filter((_,i)=>i!==idx-1);
    const problem = ledgerError(next);
    if (problem) return reply(chatId, `❌ Not deleted. ${problem}`);
    await saveState(next);
    return reply(chatId, `✅ Deleted entry #${idx} (${removed.type}, ${money(removed.amount)}).`);
  }
  if (command === '/edit') {
    const idx = Number(args[0]), amount = parseAmount(args[1]);
    if (!Number.isInteger(idx) || idx < 1 || idx > h.length || amount === null) return reply(chatId, 'Format: /edit number amount\nExample: /edit 3 125.50');
    const next = h.map((e,i)=>i===idx-1 ? {...e, amount: e.type === 'profit' && e.amount < 0 ? -amount : amount} : e);
    const problem = ledgerError(next);
    if (problem) return reply(chatId, `❌ Not updated. ${problem}`);
    await saveState(sortHistory(next));
    return reply(chatId, `✅ Entry #${idx} updated to ${money(next[idx-1].amount)}.`);
  }
  if (command === '/backup') {
    const payload = JSON.stringify({history:h}, null, 2);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('document', new Blob([payload], {type:'application/json'}), `investment-panel-backup-${new Date().toISOString().slice(0,10)}.json`);
    const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendDocument`, {method:'POST', body:form});
    const out = await r.json();
    if (!r.ok || !out.ok) throw new Error(out.description || 'Backup send failed');
    return;
  }
  return reply(chatId, 'Unknown command. Send /help to see available commands.');
}
module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, {ok:false, error:'Method not allowed'});
  const required = ['TELEGRAM_BOT_TOKEN','TELEGRAM_OWNER_ID','TELEGRAM_WEBHOOK_SECRET','SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length) return json(res, 500, {ok:false, error:'Server configuration incomplete'});
  if (String(process.env.TELEGRAM_OWNER_ID) !== OWNER_ID) return json(res, 500, {ok:false, error:'Owner ID configuration mismatch'});
  if (req.headers['x-telegram-bot-api-secret-token'] !== process.env.TELEGRAM_WEBHOOK_SECRET) return json(res, 401, {ok:false});
  const msg = req.body?.message;
  if (!msg?.chat?.id || !msg?.from?.id) return json(res, 200, {ok:true});
  if (String(msg.from.id) !== OWNER_ID || String(msg.chat.id) !== OWNER_ID) {
    try { await reply(msg.chat.id, '⛔ This bot is private. You are not authorised.'); } catch (_) {}
    return json(res, 200, {ok:true});
  }
  const text = String(msg.text || '').trim();
  if (!text.startsWith('/')) return json(res, 200, {ok:true});
  try { await handleCommand(msg.chat.id, text); return json(res, 200, {ok:true}); }
  catch (e) { console.error('Telegram bot error:', e); try { await reply(msg.chat.id, '⚠️ Something went wrong while processing that command. Please try again.'); } catch (_) {} return json(res, 200, {ok:true}); }
};
