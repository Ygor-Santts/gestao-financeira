// Minha reserva: how much fits in the real income, and how the emergency reserve is doing.
// Nothing here is a budget: income comes from Contas, spending from what really left the accounts in the
// last closed months. The person can override the income and the amount saved (settings key "reserva").
import { getSetting, setSetting } from './db.js';
import { now, prevMonth } from './clock.js';
import { parseInstallment } from './features.js';

const WINDOW = 7; // closed months in the average
const BIG = 2000; // a single payment from this value on is not part of a normal month
export const YIELD = 0.0098; // net monthly yield used only in forecasts
const FIXED_TX = new Set(['Moradia', 'Impostos e taxas', 'Contabilidade', 'Educação', 'Celular', 'Juros e tarifas bancárias']);
const FIXED_BILL = new Set(['Apartamento', 'Contabilidade', 'Educação', 'Contas fixas']);
const CARD = 'Cartões de crédito', HOUSE = 'Casa e eletrodomésticos';
const isCrypto = (s) => /btc|bitcoin|cripto/i.test(s || '');
const round2 = (n) => Math.round((n || 0) * 100) / 100;
const floorTo = (n, step) => Math.max(0, Math.floor(n / step) * step);
const nextMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const isBig = (t) => t.category === HOUSE || (t.category !== CARD && t.amount <= -BIG);
const isInstallment = (b) => !!parseInstallment(b.description);

const DEFAULTS = { meta: 30000, renda: null, guardar: null, novas: 0 };
export const reserveSettings = (db) => ({ ...DEFAULTS, ...getSetting(db, 'reserva', {}) });

// Expected income by source: what Contas has for this month, or the latest of the two months before it.
// The 13th salary is extra, and the food allowance never reaches the account.
function expectedIncome(db, month) {
  const before = prevMonth(month), rows = db.prepare('SELECT month, kind, description, amount FROM incomes WHERE month IN (?, ?, ?)').all(month, before, prevMonth(before))
    .filter((i) => !/alimenta/i.test(i.kind || '') && !/13\s*[º°o]/i.test(i.description));
  const kinds = [...new Set(rows.map((i) => i.kind || i.description))];
  return kinds.map((nome) => {
    const own = rows.filter((i) => (i.kind || i.description) === nome);
    const last = own.map((i) => i.month).sort().at(-1);
    return { nome, mes: last, valor: round2(own.filter((i) => i.month === last).reduce((s, i) => s + i.amount, 0)) };
  }).filter((k) => k.valor > 0).sort((a, b) => b.valor - a.valor);
}

// Fixed bills as they are today. One that is not in this month yet (e.g. a tax) counts as it was last month.
function fixedBills(db, month) {
  const of = (m) => db.prepare('SELECT description, category, amount FROM bills WHERE month = ?').all(m).filter((b) => FIXED_BILL.has(b.category) && !isInstallment(b));
  const cur = of(month), names = new Set(cur.map((b) => b.description));
  return round2([...cur, ...of(prevMonth(month)).filter((b) => !names.has(b.description))].reduce((s, b) => s + b.amount, 0));
}

function history(db, month) {
  const rows = db.prepare(`SELECT substr(date, 1, 7) AS month, type, category, amount FROM transactions
    WHERE type IN ('entrada', 'saida') AND date < ?`).all(`${month}-01`);
  const months = new Set(rows.map((r) => r.month)), window = [];
  for (let m = prevMonth(month), i = 0; i < WINDOW; i++, m = prevMonth(m)) if (months.has(m)) window.unshift(m);
  const meses = window.map((m) => {
    const own = rows.filter((r) => r.month === m), out = own.filter((r) => r.type === 'saida');
    const sum = (list) => round2(list.reduce((s, r) => s + r.amount, 0));
    const grandes = -sum(out.filter(isBig)), saiu = -sum(out), entrou = sum(own.filter((r) => r.type === 'entrada'));
    return { month: m, entrou, saiu: round2(saiu), grandes: round2(grandes), normal: round2(saiu - grandes), sobrou: round2(entrou - saiu) };
  });
  const n = window.length || 1, inside = new Set(window);
  const daily = rows.filter((r) => inside.has(r.month) && r.type === 'saida' && !isBig(r) && !FIXED_TX.has(r.category));
  const avg = (list) => round2(-list.reduce((s, r) => s + r.amount, 0) / n);
  return { meses, window, dia: avg(daily), cartao: avg(daily.filter((r) => r.category === CARD)), normal: round2(meses.reduce((s, m) => s + m.normal, 0) / n) };
}

// Day-to-day spending by category: this month next to the average. Card purchases count by their own category;
// the part of the card payments not itemized in an invoice goes to "Outros", so the averages add up.
function byCategory(db, month, h) {
  const counts = (r) => !FIXED_TX.has(r.category) && r.category !== CARD && r.category !== HOUSE;
  const add = (map, r, v) => map.set(r.category, (map.get(r.category) || 0) + v);
  const mean = new Map(), cur = new Map(), n = h.window.length || 1;
  const marks = h.window.map(() => '?').join(',');
  if (h.window.length) {
    for (const r of db.prepare(`SELECT category, amount FROM transactions WHERE type = 'saida' AND substr(date, 1, 7) IN (${marks})`).all(...h.window)) if (counts(r) && !isBig(r)) add(mean, r, -r.amount / n);
    for (const r of db.prepare(`SELECT category, amount FROM card_items WHERE invoice IN (${marks})`).all(...h.window)) if (counts(r)) add(mean, r, r.amount / n);
  }
  for (const r of db.prepare("SELECT category, amount FROM transactions WHERE type = 'saida' AND substr(date, 1, 7) = ?").all(month)) if (counts(r) && !isBig(r)) add(cur, r, -r.amount);
  for (const r of db.prepare('SELECT category, amount FROM card_items WHERE substr(date, 1, 7) = ?').all(month)) if (counts(r)) add(cur, r, r.amount);
  const top = [...mean].filter(([c]) => !/^(outros|pix e outros|a confirmar|estornos)/i.test(c)).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c]) => c);
  const list = top.map((c) => ({ categoria: c, media: round2(mean.get(c)), mes: round2(cur.get(c)) }));
  const rest = (total, k) => round2(total - list.reduce((s, x) => s + x[k], 0));
  return [...list, { categoria: 'Outros e sem categoria', media: rest(h.dia, 'media'), mes: rest([...cur.values()].reduce((s, v) => s + v, 0), 'mes') }];
}

// What fits in a given month: known installments and one-time bills come out of it first.
function fits(db, m, month, base) {
  // A bill paid before the month began (an invoice paid on the 31st) is already in the spending of that other month.
  const bills = db.prepare(`SELECT b.description, b.category, CASE WHEN t.date < ? THEN 0 ELSE b.amount END AS amount, b.amount AS full
    FROM bills b LEFT JOIN transactions t ON t.id = b.tx_id WHERE b.month = ?`).all(`${m}-01`, m);
  const extra = bills.filter((b) => b.category === 'Gastos extras' || (FIXED_BILL.has(b.category) && isInstallment(b))).reduce((s, b) => s + b.amount, 0);
  let left = base.guardar - extra;
  if (m === month) {
    // The card bills of this month are already known: use them instead of the average. New bills would be in the list too.
    const cards = bills.filter((b) => b.category === 'Cartão');
    left += base.folga + base.novas;
    if (cards.length && cards.every((b) => b.full > 0)) left += base.cartao - cards.reduce((s, b) => s + b.amount, 0);
  } else if (extra) left += base.folga;
  return left >= base.guardar ? base.guardar : floorTo(left, 100);
}

const reserveGoals = (db) => db.prepare('SELECT id, name, current, target FROM goals ORDER BY sort, id').all().filter((g) => !isCrypto(g.name));
const flows = (db) => db.prepare("SELECT substr(date, 1, 7) AS month, category, -SUM(amount) AS v FROM transactions WHERE type = 'investimento' GROUP BY 1, 2").all().filter((r) => !isCrypto(r.category));

export function reserveReport(db, month = now().month) {
  const s = reserveSettings(db), fontes = expectedIncome(db, month), h = history(db, month);
  const renda = s.renda ?? round2(fontes.reduce((t, f) => t + f.valor, 0));
  const fixas = fixedBills(db, month);
  const sobra = round2(renda - fixas - h.dia - s.novas);
  const guardar = s.guardar ?? floorTo(sobra, 100);
  const base = { guardar, novas: s.novas, cartao: h.cartao, folga: s.guardar == null ? Math.max(0, sobra - guardar) : 0 };

  const caixinhas = reserveGoals(db), total = round2(caixinhas.reduce((t, g) => t + g.current, 0));
  const fl = flows(db), flow = (m) => fl.filter((r) => r.month === m).reduce((t, r) => t + r.v, 0);

  // Each month keeps the target it started with, so a goal met (or missed) does not change afterwards.
  const saved = getSetting(db, 'reserva_meses', {});
  if (!saved[month]) {
    const inicio = round2(total - flow(month)), guardarMes = fits(db, month, month, base);
    saved[month] = { inicio, guardar: guardarMes, alvo: Math.min(s.meta, floorTo(inicio * (1 + YIELD) + guardarMes, 10)) };
    setSetting(db, 'reserva_meses', saved);
  }
  const metas = Object.keys(saved).sort().filter((m) => m <= month).map((m) => {
    const fim = m === month ? total : saved[nextMonth(m)]?.inicio ?? null;
    return { month: m, ...saved[m], fim, guardou: fim == null ? null : round2(fim - saved[m].inicio), cumprida: fim != null && fim >= saved[m].alvo };
  });

  // Month-end balances, walking back from today through the statement (yields are not in it, so it is approximate).
  const evolucao = [{ month, saldo: total }];
  const first = fl.map((r) => r.month).sort()[0];
  for (let m = month, v = total, i = 0; i < 12 && first && prevMonth(m) >= first; i++, m = prevMonth(m)) {
    v = saved[m] ? saved[m].inicio : v - flow(m);
    evolucao.unshift({ month: prevMonth(m), saldo: Math.max(0, round2(v)) });
  }
  const proximos = {};
  for (let m = nextMonth(month), i = 0; i < 6; i++, m = nextMonth(m)) proximos[m] = fits(db, m, month, base);

  return {
    month, meta: s.meta, total, caixinhas, ajustes: s,
    conta: { renda, fontes, fixas, dia: h.dia, novas: s.novas, sobra, guardar, gastoNormal: h.normal },
    meses: h.meses, gastos: byCategory(db, month, h), metas, evolucao, proximos, rendimento: YIELD,
  };
}

// null goes back to the automatic value. The target of this month follows the change; past ones stay.
export function saveReserve(db, patch) {
  const s = getSetting(db, 'reserva', {});
  for (const k of Object.keys(DEFAULTS)) if (patch[k] !== undefined) s[k] = patch[k] ?? DEFAULTS[k];
  setSetting(db, 'reserva', s);
  const month = now().month, saved = getSetting(db, 'reserva_meses', {});
  const inicio = saved[month]?.inicio;
  delete saved[month];
  setSetting(db, 'reserva_meses', saved);
  const r = reserveReport(db, month);
  if (inicio == null || r.metas.at(-1).inicio === inicio) return r;
  const kept = getSetting(db, 'reserva_meses', {}), g = kept[month].guardar;
  kept[month] = { inicio, guardar: g, alvo: Math.min(r.meta, floorTo(inicio * (1 + YIELD) + g, 10)) };
  setSetting(db, 'reserva_meses', kept);
  return reserveReport(db, month);
}
