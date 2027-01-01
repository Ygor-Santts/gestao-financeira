// Phone notifications: subscriptions per device and sending to all of them.
import { getSetting, setSetting } from '../db.js';
import { newVapidKeys, sendPush } from './webpush.js';

export function initPush(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, device TEXT,
    created_at TEXT DEFAULT (datetime('now')))`);
  let vapid = getSetting(db, 'vapid');
  if (!vapid) {
    vapid = newVapidKeys();
    setSetting(db, 'vapid', vapid);
  }
  const subject = `mailto:${process.env.GMAIL_EMAIL || 'financas@localhost'}`;

  function subscribe(sub, device) {
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
      throw Object.assign(new Error('Inscrição de aviso inválida.'), { status: 400 });
    }
    db.prepare(`INSERT INTO push_subs (endpoint, p256dh, auth, device) VALUES (?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device`)
      .run(sub.endpoint, sub.keys.p256dh, sub.keys.auth, String(device || '').slice(0, 120));
  }

  function unsubscribe(endpoint) {
    db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint);
  }

  const count = () => db.prepare('SELECT COUNT(*) n FROM push_subs').get().n;

  // Sends to one device. Returns { ok, status }; status is null when the push service was not reached.
  // The log has the service and its answer, never the endpoint (it works like a password).
  async function deliver(s, message) {
    const host = new URL(s.endpoint).host;
    try {
      const r = await sendPush({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, message, vapid, subject);
      if (r.gone) unsubscribe(s.endpoint);
      if (!r.ok) console.warn(`Aviso não entregue (${r.status}) para ${host}${r.gone ? ': a inscrição não existe mais, aparelho removido' : ''}`);
      return { ok: r.ok, status: r.status };
    } catch (e) {
      console.warn(`Falha ao enviar aviso para ${host}:`, e.cause?.code || e.message);
      return { ok: false, status: null };
    }
  }

  // message: { title, body, url, tag }. Returns how many devices got it.
  async function notify(message) {
    let sent = 0;
    for (const s of db.prepare('SELECT * FROM push_subs').all()) if ((await deliver(s, message)).ok) sent++;
    return sent;
  }

  // The test goes only to the device that asked for it, so another one's success does not hide a failure.
  async function test(message, endpoint) {
    const s = db.prepare('SELECT * FROM push_subs WHERE endpoint = ?').get(endpoint);
    if (!s) throw Object.assign(new Error('Este aparelho não está cadastrado para receber avisos.'), { status: 400 });
    const r = await deliver(s, message);
    return { sent: r.ok ? 1 : 0, status: r.status };
  }

  return { publicKey: vapid.publicKey, subscribe, unsubscribe, notify, test, count };
}
