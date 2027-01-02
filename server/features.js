// Automations on top of the data: bills paid by the statement, card installments still
// to come, category limits, caixinhas moved by the statement and the income tax summary.
import { tx, getSetting, setSetting } from './db.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;
// Same value to the cent. A looser margin linked an iFood of R$ 84,95 to a R$ 85,00 phone bill.
const sameValue = (a, b) => Math.abs(round2(a) - round2(b)) < 0.005;
const addMonth = (ym, n = 1) => {
  let [y, m] = ym.split('-').map(Number);
  m += n;
  while (m > 12) { m -= 12; y++; }
  while (m < 1) { m += 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}`;
};
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// ---------- 1. bills paid by the statement ----------
const CARD_BANKS = [
  ['Nubank', /nubank|nu pagamentos/],
  ['Santander', /santander|sx master/],
  ['Caixa', /caixa/],
];

function bankOf(text) {
  const t = norm(text);
  return CARD_BANKS.find(([, re]) => re.test(t))?.[0] || null;
}

// The bill's name in the bank line: "Faculdade (Cruzeiro do Sul)" ↔ "Pix - CRUZEIRO DO SUL EDUCACIONAL",
// "Celular (TIM)" ↔ "Pix - TIM S A", "Contabilidade 2" ↔ "Pix - SOCIAL CONTABILIDADE". Used when the value
// differs (discount for paying early, a few cents of rounding) so the payment is not counted twice.
const GENERIC = new Set(['conta', 'contas', 'cartao', 'parcela', 'fixas', 'gastos', 'extras', 'pagamento', 'boleto', 'transferencia', 'tarifa',
  // Bank names and words every bank line has: "Tarifa da conta Caixa" is not "Caixa – Débito – Autozone".
  'caixa', 'nubank', 'santander', 'bradesco', 'inter', 'debito', 'credito', 'compra', 'enviado', 'enviada', 'recebido', 'recebida', 'salario']);
export function namesMatch(billDesc, txDesc) {
  const b = norm(billDesc), t = ` ${norm(txDesc).replace(/[^a-z0-9]+/g, ' ')} `;
  const inParens = [...b.matchAll(/\(([^)]+)\)/g)].map((m) => m[1].replace(/[^a-z0-9]+/g, ' ').trim()).filter((w) => w.length >= 3);
  const words = b.replace(/\([^)]*\)/g, ' ').split(/[^a-z0-9]+/).filter((w) => w.length >= 5 && !GENERIC.has(w));
  return [...inParens, ...words].some((w) => t.includes(` ${w} `));
}

// ---------- Contas ↔ Extrato ----------
// Contas is what you expect to pay and receive; the Extrato is what really happened in the bank.
// They are never added together: a bill or an expected income is only *linked* to the bank line
// that paid or received it. Importing the statement links them by itself; marking one in Contas
// links it to a line that is already there or, if the bank hasn't shown it yet, just marks it and
// waits for the statement. Nothing is ever written in the Extrato from Contas.
const days = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 86400000);
const isBenefit = (i) => /alimenta/i.test(i.kind || ''); // benefit card: never enters the account
const cardBankOf = (t) => bankOf(t.description) || (/pagamento de fatura/.test(norm(t.description)) ? t.account : null);
const LINKED = 'id IN (SELECT tx_id FROM bills WHERE tx_id IS NOT NULL) OR id IN (SELECT tx_id FROM incomes WHERE tx_id IS NOT NULL)';

// How well a bank line that left the account fits a bill: 0 = same value to the cent,
// 1 = the card bill of the same bank (card bills are estimates), 2 = same name with up to 20%
// of difference (discount for paying early, rounding). null = it is not this bill.
function billScore(t, b) {
  if (t.type !== 'saida' || t.amount >= 0) return null;
  const month = t.date.slice(0, 7);
  // The bill's own month, around its due date, or next month's bill paid in the last days of this one.
  const near = b.month === month || (b.due ? days(b.due, t.date) >= -10 && days(b.due, t.date) <= 15
    : b.month === addMonth(month) && Number(t.date.slice(8, 10)) >= 20);
  if (!near) return null;
  const value = -t.amount;
  if (b.amount > 0 && sameValue(b.amount, value)) return 0;
  if (t.category === 'Cartões de crédito') {
    const bank = cardBankOf(t);
    return bank && b.category === 'Cartão' && bankOf(b.description) === bank ? 1 : null;
  }
  if (b.category !== 'Cartão' && b.amount > 0 && Math.abs(b.amount - value) <= b.amount * 0.2 && namesMatch(b.description, t.description)) return 2;
  return null;
}

// The same for money that came in and an expected income. 1 = the line's category is the
// income's kind (Salário PJ, Salário CLT) with up to 40% of difference: a salary that came
// a bit different from what was expected is still that salary.
function incomeScore(t, i) {
  if (t.type !== 'entrada' || t.amount <= 0 || isBenefit(i) || !(i.amount > 0)) return null;
  const near = i.month === t.date.slice(0, 7) || (i.expected && Math.abs(days(i.expected, t.date)) <= 12);
  if (!near) return null;
  const diff = Math.abs(i.amount - t.amount);
  if (sameValue(i.amount, t.amount)) return 0;
  if (i.kind && i.kind === t.category && diff <= i.amount * 0.4) return 1;
  if (diff <= i.amount * 0.2 && namesMatch(i.description, t.description)) return 2;
  return null;
}

const planDate = (x) => x.due || x.expected || `${x.month}-15`;
const planValue = (x) => x.amount || 0;
// Best by score, then the same month, then the closest value, then the closest date.
const rank = (t, score) => (a, b) => score(t, a) - score(t, b)
  || (b.month === t.date.slice(0, 7)) - (a.month === t.date.slice(0, 7))
  || Math.abs(planValue(a) - Math.abs(t.amount)) - Math.abs(planValue(b) - Math.abs(t.amount))
  || Math.abs(days(planDate(a), t.date)) - Math.abs(days(planDate(b), t.date));

function linkBill(db, b, t, score) {
  // Linked to the bank's line: the bill takes the value that really left the account.
  const amount = score > 0 ? round2(-t.amount) : b.amount;
  db.prepare('UPDATE bills SET paid = 1, tx_id = ?, amount = ?, auto = ? WHERE id = ?').run(t.id, amount, b.paid ? 0 : 1, b.id);
  return { id: b.id, description: b.description, month: b.month, amount };
}

function linkIncome(db, i, t) {
  db.prepare('UPDATE incomes SET received = 1, tx_id = ?, auto = ? WHERE id = ?').run(t.id, i.received ? 0 : 1, i.id);
  return { id: i.id, description: i.description, month: i.month, amount: round2(t.amount), expected: i.amount };
}

// Links new bank lines (an import, a line typed in the Extrato) to the bills and incomes still
// waiting for one, whether they are open or were already marked by hand.
export function reconcile(db, txIds) {
  return tx(db, () => reconcileNow(db, txIds));
}

function reconcileNow(db, txIds) {
  const out = { paidBills: [], receivedIncomes: [] };
  if (!txIds.length) return out;
  const txs = db.prepare(`SELECT * FROM transactions WHERE id IN (${txIds.map(() => '?').join(',')}) AND type IN ('saida', 'entrada') AND NOT (${LINKED}) ORDER BY date, id`).all(...txIds);
  if (!txs.length) return out;
  const bills = db.prepare('SELECT * FROM bills WHERE tx_id IS NULL').all();
  const incomes = db.prepare('SELECT * FROM incomes WHERE tx_id IS NULL').all();
  for (const t of txs) {
    if (t.type === 'saida') {
      const hit = bills.filter((b) => billScore(t, b) != null).sort(rank(t, billScore))[0];
      if (!hit) continue;
      out.paidBills.push(linkBill(db, hit, t, billScore(t, hit)));
      bills.splice(bills.indexOf(hit), 1);
    } else {
      const hit = incomes.filter((i) => incomeScore(t, i) != null).sort(rank(t, incomeScore))[0];
      if (!hit) continue;
      out.receivedIncomes.push(linkIncome(db, hit, t));
      incomes.splice(incomes.indexOf(hit), 1);
    }
  }
  return out;
}

// Kept for the callers that only care about bills.
export const matchBills = (db, txIds) => reconcile(db, txIds).paidBills;

// When a bank line is deleted (or its import undone) the bill or income it was linked to goes
// back to how it was before: open if the statement marked it, still marked if you marked it.
export function unlinkBills(db, txIds) {
  if (!txIds.length) return;
  const q = txIds.map(() => '?').join(',');
  db.prepare(`UPDATE bills SET paid = CASE WHEN auto = 0 THEN paid ELSE 0 END, auto = 0, tx_id = NULL WHERE tx_id IN (${q})`).run(...txIds);
  db.prepare(`UPDATE incomes SET received = CASE WHEN auto = 0 THEN received ELSE 0 END, auto = 0, tx_id = NULL WHERE tx_id IN (${q})`).run(...txIds);
}

// Bank lines that could be the payment of a bill (kind 'bill') or an expected income ('income'),
// best first. matchOnly: only those the app would link by itself.
export function candidatesFor(db, kind, item, { matchOnly = false, limit = 12 } = {}) {
  const type = kind === 'bill' ? 'saida' : 'entrada';
  const score = kind === 'bill' ? billScore : incomeScore;
  const rows = db.prepare(`SELECT * FROM transactions WHERE type = ? AND NOT (${LINKED})
      AND date BETWEEN date(?, '-25 days') AND date(?, '+45 days') ORDER BY date`).all(type, `${item.month}-01`, `${item.month}-01`);
  const scored = rows.map((t) => ({ t, s: score(t, item) }));
  const ok = scored.filter((x) => x.s != null).sort((a, b) => a.s - b.s
    || Math.abs(Math.abs(a.t.amount) - planValue(item)) - Math.abs(Math.abs(b.t.amount) - planValue(item))
    || Math.abs(days(a.t.date, planDate(item))) - Math.abs(days(b.t.date, planDate(item))));
  if (matchOnly) return ok.map((x) => x.t);
  // Then the others of the same month, closest value first, so you can link by hand.
  const rest = scored.filter((x) => x.s == null && x.t.date.startsWith(item.month))
    .sort((a, b) => Math.abs(Math.abs(a.t.amount) - planValue(item)) - Math.abs(Math.abs(b.t.amount) - planValue(item)));
  return [...ok, ...rest].slice(0, limit).map((x) => ({ ...x.t, sugerido: x.s != null }));
}

// Links a bill or an income to a bank line you picked (or unlinks it with txId = null).
export function linkByHand(db, kind, id, txId) {
  return tx(db, () => {
    const table = kind === 'bill' ? 'bills' : 'incomes';
    const done = kind === 'bill' ? 'paid' : 'received';
    const item = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    if (!item) throw new Error('Não encontrado.');
    if (txId == null) {
      db.prepare(`UPDATE ${table} SET tx_id = NULL, auto = 0 WHERE id = ?`).run(id);
      return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    }
    const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(txId);
    if (!t) throw new Error('Lançamento não encontrado.');
    const other = db.prepare(`SELECT 'bill' k, id, description FROM bills WHERE tx_id = ? UNION ALL SELECT 'income', id, description FROM incomes WHERE tx_id = ?`).all(txId, txId)
      .find((o) => !(o.k === kind && o.id === id));
    if (other) throw new Error(`Esse lançamento já está ligado a "${other.description}".`);
    // The expected value is kept: Contas shows what really left or came in next to it.
    db.prepare(`UPDATE ${table} SET ${done} = 1, tx_id = ?, auto = 0 WHERE id = ?`).run(txId, id);
    return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  });
}

// Lines written in the Extrato by older versions when a bill was marked in Contas ("previsto").
// Removes them: the bill or income stays marked and is linked to the bank's line when there is one.
function dropLinked(db, txId) {
  if (!txId) return null;
  const t = db.prepare('SELECT origin FROM transactions WHERE id = ?').get(txId);
  if (t?.origin === 'previsto') { db.prepare('DELETE FROM transactions WHERE id = ?').run(txId); return 'removido'; }
  return 'desligado';
}

export function dropProvisional(db) {
  return tx(db, () => {
    const rows = db.prepare("SELECT id FROM transactions WHERE origin = 'previsto'").all();
    if (!rows.length) return { removed: 0, linked: 0 };
    const ids = rows.map((r) => r.id);
    const q = ids.map(() => '?').join(',');
    const bills = db.prepare(`SELECT id FROM bills WHERE tx_id IN (${q})`).all(...ids).map((r) => r.id);
    const incomes = db.prepare(`SELECT id FROM incomes WHERE tx_id IN (${q})`).all(...ids).map((r) => r.id);
    db.prepare(`UPDATE bills SET tx_id = NULL, auto = 0 WHERE tx_id IN (${q})`).run(...ids);
    db.prepare(`UPDATE incomes SET tx_id = NULL, auto = 0 WHERE tx_id IN (${q})`).run(...ids);
    db.prepare(`DELETE FROM transactions WHERE id IN (${q})`).run(...ids);
    let linked = 0;
    for (const id of bills) {
      const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(id);
      const t = candidatesFor(db, 'bill', b, { matchOnly: true })[0];
      if (t) { linkBill(db, b, t, billScore(t, b)); linked++; }
    }
    for (const id of incomes) {
      const i = db.prepare('SELECT * FROM incomes WHERE id = ?').get(id);
      const t = candidatesFor(db, 'income', i, { matchOnly: true })[0];
      if (t) { linkIncome(db, i, t); linked++; }
    }
    return { removed: ids.length, linked };
  });
}

// Marking/unmarking in Contas. before/after: the row before and after the change.
// Returns what happened: 'ligado' (linked to the bank line already in the Extrato),
// 'aguardando' (marked; it is linked when the statement arrives), 'desligado' (unmarked;
// the bank line stays in the Extrato) or 'removido' (an old line written by Contas was removed).
function syncPlan(db, kind, before, after) {
  const table = kind === 'bill' ? 'bills' : 'incomes';
  const done = kind === 'bill' ? 'paid' : 'received';
  return tx(db, () => {
    if (!after) return dropLinked(db, before?.tx_id); // deleted
    if (kind === 'income' && isBenefit(after)) return null;
    if (after[done] && !before?.[done]) {
      if (after.tx_id) return null;
      const t = candidatesFor(db, kind, after, { matchOnly: true })[0];
      if (!t) { db.prepare(`UPDATE ${table} SET auto = 0 WHERE id = ?`).run(after.id); return 'aguardando'; }
      if (kind === 'bill') linkBill(db, { ...after, paid: 1 }, t, billScore(t, after));
      else linkIncome(db, { ...after, received: 1 }, t);
      return 'ligado';
    }
    if (!after[done] && before?.[done]) {
      const r = dropLinked(db, after.tx_id);
      db.prepare(`UPDATE ${table} SET tx_id = NULL, auto = 0 WHERE id = ?`).run(after.id);
      return r;
    }
    return null;
  });
}

export const syncBill = (db, before, after) => syncPlan(db, 'bill', before, after);
export const syncIncome = (db, before, after) => syncPlan(db, 'income', before, after);

// What does not repeat every month: one-off expenses, installments of a purchase, taxes that vary.
const isOneOff = (b) => b.category === 'Gastos extras' || !!parseInstallment(b.description) || /\b(impostos?|das|darf)\b/.test(norm(b.description));
// The same bill in two months: cards by bank, the others by name.
const billKey = (b) => (b.category === 'Cartão' && bankOf(b.description) ? `cartao:${bankOf(b.description)}` : norm(b.description).trim());

// Fixed bills for a new month from the previous one, added to whatever the month already has.
// Each month is filled once, so a bill deleted afterwards does not come back.
// No estimates: a card bill keeps its due date, with only the installments already committed
// as its value (0 = "valor a definir" until the real one is known).
// A bill registered months ahead (the installments of a contract) has an end: after its last
// month it is not copied any more.
export function createMonth(db, from, to) {
  return tx(db, () => {
    const present = new Set(db.prepare('SELECT description, category FROM bills WHERE month = ?').all(to).map(billKey));
    const filled = `contas_criadas:${to}`;
    if (present.size && getSetting(db, filled)) return { bills: 0, exists: true };
    const shift = (d) => {
      if (!d) return null;
      const day = Number(d.slice(8, 10));
      const last = new Date(Date.UTC(+to.slice(0, 4), +to.slice(5, 7), 0)).getUTCDate();
      return `${to}-${String(Math.min(day, last)).padStart(2, '0')}`;
    };
    const committed = Object.fromEntries(futureInstallments(db).filter((f) => f.invoice === to).map((f) => [f.card, f.total]));
    const previous = db.prepare('SELECT * FROM bills WHERE month = ? ORDER BY sort, id').all(from)
      .filter((b) => !isOneOff(b) && !present.has(billKey(b)));
    const ends = getSetting(db, 'contas_ate', {});
    const ahead = new Map();
    for (const b of db.prepare('SELECT description, category, MAX(month) AS last FROM bills WHERE month >= ? GROUP BY description, category').all(addMonth(to, 3))) {
      if (!ahead.has(billKey(b)) || b.last > ahead.get(billKey(b))) ahead.set(billKey(b), b.last);
    }
    for (const [key, last] of ahead) if (present.has(key)) ends[key] = last;
    if (ahead.size) setSetting(db, 'contas_ate', ends);
    const bills = previous.filter((b) => ends[billKey(b)] !== from);
    const ins = db.prepare('INSERT INTO bills (month, description, category, amount, due, paid, sort) VALUES (?, ?, ?, ?, ?, 0, ?)');
    for (const b of bills) {
      const amount = b.category === 'Cartão' ? committed[bankOf(b.description)] || 0 : b.amount;
      ins.run(to, b.description, b.category, round2(amount), shift(b.due), b.sort);
    }
    if (!db.prepare('SELECT COUNT(*) n FROM incomes WHERE month = ?').get(to).n) {
      const insI = db.prepare('INSERT INTO incomes (month, description, kind, amount, expected, received) VALUES (?, ?, ?, ?, ?, 0)');
      for (const i of db.prepare('SELECT * FROM incomes WHERE month = ?').all(from)) insI.run(to, i.description, i.kind, i.amount, shift(i.expected));
    }
    if (bills.length) setSetting(db, filled, true);
    return { bills: bills.length, exists: !bills.length && present.size > 0 };
  });
}

// ---------- 2. card installments ----------
// "LOJA 03/06", "Loja - Parcela 3/6", "PARC 03 DE 06"
export function parseInstallment(desc) {
  const m = String(desc).match(/(?:parcela|parc\.?)?\s*\b(\d{1,2})\s*(?:\/|de)\s*(\d{1,2})\b(?!\s*\/)/i);
  if (!m) return null;
  const k = Number(m[1]), n = Number(m[2]);
  if (n < 2 || n > 48 || k < 1 || k > n) return null;
  return { k, n, base: String(desc).replace(m[0], '').replace(/\s*-\s*$/, '').replace(/\s{2,}/g, ' ').trim() };
}

// Installments that will still show up in the next bills, per card and month.
// Only months after the last bill already imported for that card count.
export function futureInstallments(db) {
  const last = Object.fromEntries(db.prepare('SELECT card, MAX(invoice) inv FROM card_items GROUP BY card').all().map((r) => [r.card, r.inv]));
  const out = new Map();
  for (const it of db.prepare('SELECT card, invoice, description, amount, category FROM card_items WHERE amount > 0').all()) {
    if (it.invoice !== last[it.card]) continue; // the newest bill of each card has the latest installment numbers
    const p = parseInstallment(it.description);
    if (!p || p.k >= p.n) continue;
    for (let j = 1; j <= p.n - p.k; j++) {
      const invoice = addMonth(it.invoice, j);
      const key = `${it.card}|${invoice}`;
      const e = out.get(key) || { card: it.card, invoice, total: 0, items: [] };
      e.total = round2(e.total + it.amount);
      e.items.push({ description: p.base || it.description, amount: it.amount, parcela: `${p.k + j}/${p.n}`, category: it.category });
      out.set(key, e);
    }
  }
  return [...out.values()].sort((a, b) => (a.invoice === b.invoice ? a.card.localeCompare(b.card) : a.invoice < b.invoice ? -1 : 1));
}

// ---------- 3. category limits ----------
export function budgetStatus(db, month) {
  const [y, m] = month.split('-').map(Number);
  const from = `${month}-01`;
  const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const spent = Object.fromEntries(db.prepare(`SELECT category, -SUM(amount) s FROM transactions
    WHERE type = 'saida' AND date >= ? AND date < ? GROUP BY category`).all(from, to).map((r) => [r.category, r.s]));
  // Card purchases of the bill due this month count in their own categories, so a limit
  // for Alimentação also sees what was bought on the card.
  const card = Object.fromEntries(db.prepare('SELECT category, SUM(amount) s FROM card_items WHERE invoice = ? GROUP BY category').all(month).map((r) => [r.category, r.s]));
  return db.prepare('SELECT * FROM budgets ORDER BY category').all().map((b) => {
    const used = round2((spent[b.category] || 0) + (card[b.category] || 0));
    return { category: b.category, monthly: b.monthly, used, pct: b.monthly ? used / b.monthly : 0 };
  });
}

// ---------- 4. caixinhas moved by the statement ----------
// An application (money leaving the account, negative) adds to the caixinha; a withdrawal subtracts.
const goalDelta = (t) => (t && t.type === 'investimento' && t.goal_id ? -t.amount : 0);

export function applyGoal(db, t, sign = 1) {
  const d = goalDelta(t);
  if (d) db.prepare("UPDATE goals SET current = round(current + ?, 2), updated_at = datetime('now') WHERE id = ?").run(sign * d, t.goal_id);
}

// ---------- 5. income tax summary ----------
export function irReport(db, year) {
  const from = `${year}-01-01`, to = `${Number(year) + 1}-01-01`;
  const rendimentos = db.prepare(`SELECT category, SUM(amount) total, COUNT(*) n FROM transactions
    WHERE type = 'entrada' AND date >= ? AND date < ? GROUP BY category ORDER BY total DESC`).all(from, to)
    .map((r) => ({ ...r, total: round2(r.total) }));
  const porMes = db.prepare(`SELECT substr(date, 1, 7) month, category, SUM(amount) total FROM transactions
    WHERE type = 'entrada' AND date >= ? AND date < ? GROUP BY 1, 2 ORDER BY 1`).all(from, to).map((r) => ({ ...r, total: round2(r.total) }));
  const deducao = (cat) => {
    const conta = db.prepare(`SELECT date, description, -amount amount, 'conta' origem FROM transactions
      WHERE type = 'saida' AND category = ? AND date >= ? AND date < ?`).all(cat, from, to);
    const cartao = db.prepare(`SELECT date, description, amount, 'cartão ' || card origem FROM card_items
      WHERE category = ? AND date >= ? AND date < ? AND amount > 0`).all(cat, from, to);
    const itens = [...conta, ...cartao].map((i) => ({ ...i, amount: round2(i.amount) })).sort((a, b) => (a.date < b.date ? -1 : 1));
    return { total: round2(itens.reduce((s, i) => s + i.amount, 0)), itens };
  };
  const assets = db.prepare('SELECT name, kind, value, updated FROM assets ORDER BY value DESC').all();
  const goals = db.prepare('SELECT name, current FROM goals ORDER BY sort, id').all();
  return {
    year: String(year),
    rendimentos, porMes,
    saude: deducao('Saúde'),
    educacao: deducao('Educação'),
    bens: [...assets.filter((a) => a.kind !== 'Dívida').map((a) => ({ name: a.name, value: a.value, updated: a.updated })),
      ...goals.map((g) => ({ name: `Caixinha: ${g.name}`, value: g.current, updated: null }))],
    dividas: assets.filter((a) => a.kind === 'Dívida').map((a) => ({ name: a.name, value: -a.value, updated: a.updated })),
  };
}
