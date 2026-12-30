const TG = 'https://api.telegram.org';
const json = (status, body) => ({ statusCode: status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function tg(method, payload) {
  const r = await fetch(`${TG}/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  const data = await r.json();
  if (!r.ok || !data.ok) throw new Error(data.description || 'Telegram API error');
  return data;
}
async function db(method, body) {
  const url = `${process.env.SUPABASE_URL}/rest/v1/app_state?id=eq.owner`;
  const headers = { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json' };
  const r = await fetch(url, { method, headers: { ...headers, ...(method === 'PATCH' ? { Prefer: 'return=representation' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Database error ${r.status}: ${txt}`);
  return txt ? JSON.parse(txt) : [];
}
const money = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = t => new Date(t).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
function calc(history) {
  const s = { invested: 0, profit: 0, withdrawn: 0 };
  const sorted = [...history].sort((a,b) => a.t-b.t || ({invest:0,profit:1,withdraw:2}[a.type] - {invest:0,profit:1,withdraw:2}[b.type]));
  for (const e of sorted) {
    if (e.type === 'invest') s.invested += e.amount;
    else if (e.type === 'profit') s.profit += e.amount;
    else if (e.type === 'withdraw') { const fromProfit = Math.min(Math.max(0,s.profit),e.amount); s.profit -= fromProfit; s.invested -= e.amount-fromProfit; s.withdrawn += e.amount; }
  }
  for (const k of Object.keys(s)) s[k] = Math.round(s[k]*100)/100;
  return s;
}
function help() { return 'Investment Panel bot\n\n/balance – current totals\n/history – latest 10 entries\n/add invest 500 – add investment\n/add profit 25 – record profit\n/add loss 10 – record loss\n/add withdraw 50 – record withdrawal\n\nAmounts are in USD. Add commands use today’s date. Website remains the main place for editing/deleting detailed trade records.'; }
async function reply(chatId, text) { await tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' }); }

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(200).json({ ok: true, service: 'investment-panel-telegram' });
    if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_OWNER_ID || !process.env.TELEGRAM_WEBHOOK_SECRET || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return res.status(500).json({ ok:false, error:'Missing server environment variables' });
    if (req.headers['x-telegram-bot-api-secret-token'] !== process.env.TELEGRAM_WEBHOOK_SECRET) return res.status(401).json({ ok:false });
    const msg = req.body && req.body.message;
    if (!msg || !msg.chat) return res.status(200).json({ ok:true });
    if (String(msg.from && msg.from.id) !== String(process.env.TELEGRAM_OWNER_ID)) { await reply(msg.chat.id, 'Access denied.'); return res.status(200).json({ ok:true }); }
    const text = String(msg.text || '').trim();
    const command = text.split(/\s+/)[0].toLowerCase().split('@')[0];
    if (command === '/start' || command === '/help') { await reply(msg.chat.id, help()); return res.status(200).json({ok:true}); }
    const rows = await db('GET');
    const payload = rows[0]?.payload || { history: [] };
    const history = Array.isArray(payload.history) ? payload.history : [];
    const s = calc(history);
    if (command === '/balance') {
      await reply(msg.chat.id, `<b>Investment Panel</b>\nBalance: ${money(s.invested+s.profit)}\nInvested: ${money(s.invested)}\nProfit / loss: ${money(s.profit)}\nWithdrawn: ${money(s.withdrawn)}\nEntries: ${history.length}`);
    } else if (command === '/history') {
      const latest = [...history].sort((a,b)=>b.t-a.t).slice(0,10);
      await reply(msg.chat.id, latest.length ? '<b>Latest entries</b>\n' + latest.map(e => `${date(e.t)} · ${e.type} · ${money(e.amount)}`).join('\n') : 'No entries yet.');
    } else if (command === '/add') {
      const p = text.split(/\s+/); const kind = (p[1] || '').toLowerCase(); const amount = Number(p[2]);
      if (!['invest','profit','loss','withdraw'].includes(kind) || !Number.isFinite(amount) || amount <= 0 || p.length !== 3) { await reply(msg.chat.id, 'Use: /add invest 500\n/add profit 25\n/add loss 10\n/add withdraw 50'); }
      else {
        const type = kind === 'loss' ? 'profit' : kind;
        const value = kind === 'loss' ? -amount : amount;
        const entry = { type, amount: Math.round(value*100)/100, t: Date.now() };
        const next = [...history, entry].sort((a,b)=>a.t-b.t);
        const before = calc(history), after = calc(next);
        if (kind === 'profit' && before.invested + before.profit <= 0) { await reply(msg.chat.id, 'Cannot record profit because there is no available capital. Add an investment first.'); }
        else if (after.invested + after.profit < -0.005) { await reply(msg.chat.id, 'This entry would make the balance negative, so it was not saved.'); }
        else {
          await db('PATCH', { payload: { ...payload, history: next }, updated_at: new Date().toISOString() });
          await reply(msg.chat.id, `Saved ${kind}: ${money(amount)}.\nNew balance: ${money(after.invested+after.profit)}\nRefresh the website before editing there so it loads the latest data.`);
        }
      }
    } else { await reply(msg.chat.id, 'Unknown command. Send /help to see available commands.'); }
    return res.status(200).json({ ok:true });
  } catch (e) {
    console.error('Telegram webhook error:', e);
    return res.status(200).json({ ok:true });
  }
};
