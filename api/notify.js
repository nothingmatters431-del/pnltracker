'use strict';
// Called by the website after a successful save. Reports exactly what changed.
const { money, entryText, summaryText, send } = require('../lib/core');

const valid = e => e && typeof e === 'object' && ['invest', 'profit', 'withdraw'].includes(e.type) && Number.isFinite(e.amount) && Number.isFinite(e.t) && !Number.isNaN(new Date(e.t).getTime());

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const fail = (code, error) => res.status(code).json({ ok: false, error });
  if (req.method !== 'POST') return fail(405, 'Method not allowed');
  const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY: key, TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID, SUPABASE_OWNER_EMAIL } = process.env;
  if (!SUPABASE_URL || !key || !TELEGRAM_BOT_TOKEN || !TELEGRAM_OWNER_ID || !SUPABASE_OWNER_EMAIL) return fail(500, 'Server configuration incomplete');
  const token = (String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i) || [])[1];
  if (!token || token.length > 8192) return fail(401, 'Authentication required');
  try {
    const base = SUPABASE_URL.replace(/\/$/, '');
    const get = path => fetch(base + path, { headers: { apikey: key, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(12000) });
    const who = await get('/auth/v1/user');
    if (!who.ok) return fail(401, 'Invalid or expired session');
    if (String((await who.json()).email || '').toLowerCase() !== SUPABASE_OWNER_EMAIL.trim().toLowerCase()) return fail(403, 'Owner account required');

    const b = req.body || {};
    const changes = (Array.isArray(b.changes) ? b.changes : []).filter(c => c && ['added', 'updated', 'deleted'].includes(c.kind) && valid(c.entry)).slice(0, 500);
    if (!changes.length && !b.commission) return res.status(200).json({ ok: true, skipped: true });

    const row = await get('/rest/v1/app_state?id=eq.owner&select=payload');
    if (!row.ok) throw new Error(`Supabase read failed (${row.status})`);
    const payload = ((await row.json())[0] || {}).payload;
    if (!payload || !Array.isArray(payload.history)) throw new Error('Saved data not found');

    const titles = { added: '✅ Added', updated: '✏️ Updated', deleted: '🗑 Deleted' };
    const count = k => changes.filter(c => c.kind === k).length;
    const blocks = changes.slice(0, 8).map(c => {
      const was = c.kind === 'updated' && valid(c.before) && c.before.amount !== c.entry.amount ? `\nPrevious amount: ${money(c.before.amount)}` : '';
      return `<b>${titles[c.kind]}</b>\n${entryText(c.entry)}${was}`;
    });
    const head = ['added', 'updated', 'deleted'].filter(count).map(k => `${count(k)} ${k}`).join(', ');
    const msg = ['🌐 <b>Website update</b>' + (head ? ` · ${head}` : '')];
    msg.push(...blocks);
    if (changes.length > 8) msg.push(`…and ${changes.length - 8} more. Open 🧾 History to see them.`);
    if (b.commission) msg.push(`⚙️ Commission per lot is now ${money(b.commission)}`);
    msg.push(summaryText(payload.history));
    await send(TELEGRAM_OWNER_ID, msg.join('\n\n'));
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Website notification failed:', error.message);
    return fail(502, 'Notification could not be delivered');
  }
};
