// Things the app does on its own, checked once a minute:
// 03:00 backup · every 30 min Gmail · 09:00 bill reminders · day 1 month summary.
import { getSetting, setSetting } from './db.js';
import { now, addDays, prevMonth } from './clock.js';
import { makeBackup } from './backup.js';
import { checkMail, mailConfigured } from './mail/index.js';
import { createMonth, budgetStatus } from './features.js';
import { reserveReport } from './reserve.js';

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// A bill shows up in the 09:00 reminder from this many days before its due date until it is paid.
export const REMIND_DAYS = 3;
const REMIND_LINES = 6;

export function billReminder(db, today) {
  const soon = addDays(today, REMIND_DAYS);
  const month = today.slice(0, 7);
  const rows = db.prepare(`SELECT description, amount, due FROM bills
    WHERE paid = 0 AND due IS NOT NULL AND due <= ? AND (due >= ? OR month = ?) ORDER BY due`).all(soon, today, month);
  if (!rows.length) return null;
  const late = rows.filter((r) => r.due < today);
  const dueToday = rows.filter((r) => r.due === today);
  const total = rows.reduce((s, r) => s + r.amount, 0);
  let title;
  if (late.length) title = `${plural(late.length, 'conta atrasada', 'contas atrasadas')}`;
  else if (dueToday.length) title = `${plural(dueToday.length, 'conta vence', 'contas vencem')} hoje`;
  else title = `${plural(rows.length, 'conta vence', 'contas vencem')} nos próximos ${REMIND_DAYS} dias`;
  const when = (d) => (d < today ? 'atrasada' : d === today ? 'hoje' : d === addDays(today, 1) ? 'amanhã' : `dia ${d.slice(8, 10)}`);
  const body = rows.slice(0, REMIND_LINES).map((r) => `${r.description}: ${r.amount ? brl.format(r.amount) : 'valor a definir'} (${when(r.due)})`).join('\n')
    + (rows.length > REMIND_LINES ? `\n+ ${plural(rows.length - REMIND_LINES, 'outra', 'outras')}. Total ${brl.format(total)}` : '');
  return { title, body, url: '/#/contas', tag: `contas-${today}` };
}

export function monthSummary(db, month) {
  const from = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const rows = db.prepare('SELECT type, SUM(amount) s FROM transactions WHERE date >= ? AND date < ? GROUP BY type').all(from, to);
  const by = Object.fromEntries(rows.map((r) => [r.type, r.s || 0]));
  if (!rows.length) return null;
  const entrou = by.entrada || 0, gastou = -(by.saida || 0), caixinhas = -(by.investimento || 0);
  const nome = MONTHS[m - 1];
  const diff = entrou - gastou;
  const title = diff >= 0 ? `${nome[0].toUpperCase() + nome.slice(1)} fechou com sobra de ${brl.format(diff)}` : `${nome[0].toUpperCase() + nome.slice(1)} fechou gastando ${brl.format(-diff)} a mais do que entrou`;
  const body = `Entrou ${brl.format(entrou)}, gastou ${brl.format(gastou)}. `
    + (caixinhas >= 0 ? `Guardou ${brl.format(caixinhas)} nas caixinhas.` : `Tirou ${brl.format(-caixinhas)} das caixinhas.`);
  return { title, body, url: '/#/ano', tag: `mes-${month}` };
}

export function startJobs(db, push, { intervalMs = 60_000 } = {}) {
  let running = false;
  const once = (key, value) => {
    if (getSetting(db, key) === value) return false;
    setSetting(db, key, value);
    return true;
  };

  async function tick() {
    if (running) return;
    running = true;
    const t = now();
    try {
      if (t.hour >= 3 && once('job_backup', t.date)) {
        try { makeBackup(db); } catch (e) { console.error('Backup automático falhou:', e.message); setSetting(db, 'job_backup', null); }
      }
      if (mailConfigured()) {
        const last = getSetting(db, 'job_mail_at', 0);
        if (Date.now() - last >= 30 * 60_000) {
          setSetting(db, 'job_mail_at', Date.now());
          try {
            const r = await checkMail(db);
            for (const a of r.added || []) {
              await push.notify({
                title: 'Extrato novo para conferir',
                body: `${a.filename}: ${plural(a.novos, 'lançamento novo', 'lançamentos novos')}${a.account ? ` (${a.account})` : ''}.`,
                url: '/#/importar', tag: `inbox-${a.id}`,
              });
            }
          } catch (e) { console.warn('Gmail:', e.message); }
        }
      }
      if (t.hour >= 9 && once('job_reminder', t.date)) {
        const msg = billReminder(db, t.date);
        if (msg) await push.notify(msg);
      }
      // Next month's fixed bills, early enough for the ones due on its first days to be reminded in time.
      const ahead = addDays(t.date, REMIND_DAYS).slice(0, 7);
      if (once('job_newmonth', ahead)) {
        try {
          const r = createMonth(db, prevMonth(ahead), ahead);
          if (r.bills) console.log(`Contas de ${ahead} criadas: ${r.bills}`);
        } catch (e) { console.error('Criar contas do mês falhou:', e.message); setSetting(db, 'job_newmonth', null); }
      }
      // Opens the month of Minha reserva (its starting balance and target) even if nobody opens the screen.
      if (once('job_reserva', t.month)) {
        try { reserveReport(db, t.month); } catch (e) { console.error('Minha reserva falhou:', e.message); setSetting(db, 'job_reserva', null); }
      }
      // Category limits: one notice at 80% and one at 100%, per category and month.
      if (t.hour >= 8 && t.hour < 22) {
        for (const b of budgetStatus(db, t.month)) {
          const level = b.pct >= 1 ? 100 : b.pct >= 0.8 ? 80 : 0;
          if (!level || !once(`limite:${t.month}:${b.category}:${level}`, true)) continue;
          if (level === 100) once(`limite:${t.month}:${b.category}:80`, true);
          await push.notify(level === 100
            ? { title: `${b.category}: limite do mês passou`, body: `${brl.format(b.used)} de ${brl.format(b.monthly)} (${Math.round(b.pct * 100)}%).`, url: '/#/limites', tag: `limite-${b.category}` }
            : { title: `${b.category}: ${Math.round(b.pct * 100)}% do limite`, body: `${brl.format(b.used)} de ${brl.format(b.monthly)}. Restam ${brl.format(b.monthly - b.used)} até o fim do mês.`, url: '/#/limites', tag: `limite-${b.category}` });
        }
      }
      if (t.day === 1 && t.hour >= 9 && once('job_month', t.month)) {
        const msg = monthSummary(db, prevMonth(t.month));
        if (msg) await push.notify(msg);
      }
    } finally {
      running = false;
    }
  }

  setTimeout(tick, 5_000);
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
