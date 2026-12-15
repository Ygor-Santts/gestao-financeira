// Problems the app can find on its own, without Claude: probable duplicates and lines that
// don't add up. Claude gets these as a starting point and decides with the person what to fix.
import { getSetting, setSetting } from '../db.js';
import { parseInstallment } from '../features.js';
import { now, addDays } from '../clock.js';

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const words = (s) => new Set(norm(s).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !/^\d+$/.test(w)));

// 0..1: how many words the two descriptions share.
export function similarity(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return norm(a).trim() === norm(b).trim() ? 1 : 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / Math.min(A.size, B.size);
}

const pairKey = (table, a, b) => `${table}:${Math.min(a, b)}-${Math.max(a, b)}`;
export const ignoredPairs = (db) => new Set(getSetting(db, 'assistente_ignorados', []));
export function ignorePairs(db, table, ids) {
  const set = ignoredPairs(db);
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) set.add(pairKey(table, ids[i], ids[j]));
  setSetting(db, 'assistente_ignorados', [...set].slice(-2000));
  return set.size;
}

const addMonth = (ym, n) => {
  let [y, m] = ym.split('-').map(Number);
  m += n;
  while (m > 12) { m -= 12; y++; }
  while (m < 1) { m += 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}`;
};

// Probable duplicates in the statement (transactions) and in the card bills (card_items).
// from/to: YYYY-MM-DD, default the last 6 months.
export function findDuplicates(db, { from, to } = {}) {
  const today = now().date;
  from = from || addDays(today, -186);
  to = to || addDays(today, 60);
  const ignored = ignoredPairs(db);
  const out = [];

  const txPairs = db.prepare(`SELECT a.id a_id, b.id b_id FROM transactions a JOIN transactions b
      ON a.id < b.id AND a.account = b.account AND abs(a.amount - b.amount) < 0.005
     AND abs(julianday(a.date) - julianday(b.date)) <= 3
    WHERE a.date BETWEEN ? AND ? AND a.amount <> 0
      AND NOT (a.ext_id IS NOT NULL AND b.ext_id IS NOT NULL AND a.import_id IS NOT NULL AND a.import_id = b.import_id)`).all(from, to);
  const tx = db.prepare('SELECT id, date, description, amount, type, category, account, origin, ext_id, import_id FROM transactions WHERE id = ?');
  for (const p of txPairs) {
    if (ignored.has(pairKey('transactions', p.a_id, p.b_id))) continue;
    const a = tx.get(p.a_id), b = tx.get(p.b_id);
    const sim = similarity(a.description, b.description);
    const previsto = a.origin === 'previsto' || b.origin === 'previsto';
    const sameDay = a.date === b.date;
    const chance = previsto || (sameDay && sim >= 0.5) ? 'alta' : sim >= 0.5 || sameDay ? 'media' : 'baixa';
    if (chance === 'baixa' && Math.abs(a.amount) < 20) continue; // small equal values on nearby days are common
    out.push({
      tabela: 'transactions', chance,
      motivo: previsto ? 'Um deles foi lançado pela tela Contas (previsto) e o outro parece ser a linha do banco.'
        : `Mesma conta e mesmo valor${sameDay ? ' no mesmo dia' : ' com poucos dias de diferença'}${sim >= 0.5 ? ', descrição parecida' : ''}.`,
      itens: [a, b],
    });
  }

  const cardPairs = db.prepare(`SELECT a.id a_id, b.id b_id FROM card_items a JOIN card_items b
      ON a.id < b.id AND a.card = b.card AND abs(a.amount - b.amount) < 0.005
     AND abs(julianday(a.date) - julianday(b.date)) <= 1
    WHERE a.date BETWEEN ? AND ?
      AND NOT (a.ext_id IS NOT NULL AND b.ext_id IS NOT NULL AND a.import_id IS NOT NULL AND a.import_id = b.import_id)`).all(from, to);
  const ci = db.prepare('SELECT id, card, invoice, date, description, amount, category, ext_id, import_id FROM card_items WHERE id = ?');
  for (const p of cardPairs) {
    if (ignored.has(pairKey('card_items', p.a_id, p.b_id))) continue;
    const a = ci.get(p.a_id), b = ci.get(p.b_id);
    const sim = similarity(a.description, b.description);
    if (sim < 0.5) continue;
    const pa = parseInstallment(a.description), pb = parseInstallment(b.description);
    if (pa && pb && pa.k !== pb.k) continue; // different installments of the same purchase
    out.push({
      tabela: 'card_items', chance: a.invoice === b.invoice ? 'alta' : 'media',
      motivo: a.invoice === b.invoice ? 'Mesma compra duas vezes na mesma fatura.' : 'Mesma compra em duas faturas diferentes.',
      itens: [a, b],
    });
  }
  const rank = { alta: 0, media: 1, baixa: 2 };
  return out.sort((x, y) => rank[x.chance] - rank[y.chance]).slice(0, 80);
}

// Other things that don't add up. Each item: { tipo, descricao, ids?, tabela? }.
export function findProblems(db) {
  const today = now().date;
  const month = today.slice(0, 7);
  const out = [];

  // Card installments: each one must sit in the bill that matches its number.
  const groups = new Map();
  for (const it of db.prepare('SELECT id, card, invoice, description, amount FROM card_items WHERE amount > 0').all()) {
    const p = parseInstallment(it.description);
    if (!p) continue;
    const key = `${it.card}|${norm(p.base)}|${p.n}|${it.amount.toFixed(2)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...it, k: p.k, n: p.n, start: addMonth(it.invoice, 1 - p.k) });
  }
  for (const items of groups.values()) {
    if (items.length < 2) continue;
    const byK = new Map();
    for (const i of items) byK.set(i.k, [...(byK.get(i.k) || []), i]);
    for (const [k, same] of byK) {
      if (same.length > 1) out.push({ tipo: 'parcela_repetida', tabela: 'card_items', ids: same.map((i) => i.id), descricao: `A parcela ${k}/${same[0].n} de "${same[0].description}" aparece ${same.length} vezes (faturas ${same.map((i) => i.invoice).join(', ')}).` });
    }
    const starts = new Map();
    for (const i of items) starts.set(i.start, [...(starts.get(i.start) || []), i]);
    if (starts.size > 1) {
      const main = [...starts.values()].sort((a, b) => b.length - a.length)[0];
      const off = items.filter((i) => !main.includes(i));
      out.push({ tipo: 'parcela_fora_do_mes', tabela: 'card_items', ids: off.map((i) => i.id), descricao: `Parcelas de "${items[0].description}" não seguem a ordem das faturas: ${items.sort((a, b) => a.invoice.localeCompare(b.invoice)).map((i) => `${i.k}/${i.n} na fatura ${i.invoice}`).join(', ')}.` });
    }
  }

  // Card purchase in a bill that closed before it happened.
  const early = db.prepare("SELECT id, card, invoice, date, description FROM card_items WHERE invoice < substr(date, 1, 7) ORDER BY date DESC LIMIT 30").all();
  for (const i of early) out.push({ tipo: 'fatura_antes_da_compra', tabela: 'card_items', ids: [i.id], descricao: `"${i.description}" de ${i.date} está na fatura ${i.invoice}, que é de antes da compra.` });

  // Lines typed in Contas that the bank statement never replaced.
  const old = db.prepare("SELECT id, date, description, amount, account FROM transactions WHERE origin = 'previsto' AND date < ? ORDER BY date").all(addDays(today, -10));
  for (const t of old) out.push({ tipo: 'previsto_antigo', tabela: 'transactions', ids: [t.id], descricao: `"${t.description}" (${t.date}) foi lançado pela tela Contas e o extrato do banco ainda não trouxe a linha que o substitui.` });

  // Bills marked as paid that have no line in the statement.
  const paid = db.prepare('SELECT id, month, description, amount FROM bills WHERE paid = 1 AND tx_id IS NULL AND month >= ? ORDER BY month').all(addMonth(month, -3));
  for (const b of paid) out.push({ tipo: 'conta_paga_sem_extrato', tabela: 'bills', ids: [b.id], descricao: `A conta "${b.description}" de ${b.month} está marcada como paga, mas não está ligada a nenhum lançamento do extrato.` });

  // Bills whose due date falls outside the month they belong to.
  const due = db.prepare("SELECT id, month, description, due FROM bills WHERE due IS NOT NULL AND substr(due, 1, 7) <> month AND month >= ? ORDER BY month").all(addMonth(month, -3));
  for (const b of due) out.push({ tipo: 'vencimento_fora_do_mes', tabela: 'bills', ids: [b.id], descricao: `A conta "${b.description}" está no mês ${b.month}, mas vence em ${b.due}.` });

  // Lines dated in the future.
  const future = db.prepare("SELECT id, date, description FROM transactions WHERE date > ? AND (origin IS NULL OR origin <> 'previsto')").all(addDays(today, 1));
  for (const t of future) out.push({ tipo: 'data_no_futuro', tabela: 'transactions', ids: [t.id], descricao: `"${t.description}" tem data ${t.date}, que ainda não chegou.` });

  // Money moved between the person's own accounts: the line that left one account and the
  // line that arrived in the other must both be "transferencia", or it counts as spent/earned.
  const moves = db.prepare(`SELECT a.id a_id, a.account a_acc, a.type a_type, a.description a_desc, a.date a_date,
        b.id b_id, b.account b_acc, b.type b_type, b.description b_desc, a.amount amount
      FROM transactions a JOIN transactions b
        ON a.amount < 0 AND abs(a.amount + b.amount) < 0.005 AND a.account <> b.account
       AND abs(julianday(a.date) - julianday(b.date)) <= 2
     WHERE a.date >= ? AND (a.type <> 'transferencia' OR b.type <> 'transferencia')
       AND a.type <> 'investimento' AND b.type <> 'investimento'
     ORDER BY a.date DESC LIMIT 60`).all(addDays(today, -186));
  const usedMove = new Set();
  for (const m of moves) {
    if (usedMove.has(m.a_id) || usedMove.has(m.b_id)) continue;
    usedMove.add(m.a_id); usedMove.add(m.b_id);
    out.push({ tipo: 'transferencia_entre_contas', tabela: 'transactions', ids: [m.a_id, m.b_id], descricao: `${Math.abs(m.amount).toFixed(2)} saiu de ${m.a_acc} ("${m.a_desc}", ${m.a_type}) e entrou em ${m.b_acc} ("${m.b_desc}", ${m.b_type}) em ${m.a_date}. Se for entre contas suas, os dois devem ser "transferencia" para não contar como gasto nem entrada.` });
  }

  // Caixinhas: money that goes in and comes back out (aplicação + resgate of the same value
  // a few days apart). Nothing is lost, but each pair is noise in the statement.
  const roundTrips = db.prepare(`SELECT a.id a_id, b.id b_id, a.account, a.date a_date, b.date b_date, a.amount, a.description a_desc, b.description b_desc
      FROM transactions a JOIN transactions b
        ON a.amount < 0 AND abs(a.amount + b.amount) < 0.005 AND a.account = b.account
       AND julianday(b.date) - julianday(a.date) BETWEEN -3 AND 3 AND a.id <> b.id
     WHERE a.type = 'investimento' AND b.type = 'investimento' AND a.date >= ?
     ORDER BY a.date DESC LIMIT 80`).all(addDays(today, -186));
  const usedTrip = new Set();
  const trips = [];
  for (const r of roundTrips) {
    if (usedTrip.has(r.a_id) || usedTrip.has(r.b_id)) continue;
    usedTrip.add(r.a_id); usedTrip.add(r.b_id);
    trips.push(r);
  }
  if (trips.length) {
    out.push({ tipo: 'caixinha_vai_e_volta', tabela: 'transactions', ids: trips.flatMap((r) => [r.a_id, r.b_id]), descricao: `${trips.length} vez(es) o mesmo valor foi para a caixinha e voltou em até 3 dias na mesma conta (${trips.slice(0, 5).map((r) => `${Math.abs(r.amount).toFixed(2)} em ${r.a_date}/${r.b_date}`).join('; ')}${trips.length > 5 ? '…' : ''}). Os pares se anulam: não mudam o que entrou nem o que foi gasto.` });
  }

  // Caixinha movements typed as spending or income: they inflate "gastou" and "entrou".
  const caixinhaWords = /caixinha|\brdb\b|aplica[cç][aã]o|resgate|nu reserva|reserva|cdb|poupan[cç]a|invest/i;
  const wrongType = db.prepare(`SELECT id, date, description, amount, type, account FROM transactions
     WHERE type IN ('saida', 'entrada') AND date >= ? ORDER BY date DESC`).all(addDays(today, -186))
    .filter((t) => caixinhaWords.test(t.description));
  if (wrongType.length) {
    out.push({ tipo: 'caixinha_como_gasto', tabela: 'transactions', ids: wrongType.map((t) => t.id).slice(0, 100), descricao: `${wrongType.length} lançamento(s) parecem caixinha mas estão como ${[...new Set(wrongType.map((t) => (t.type === 'saida' ? 'gasto' : 'entrada')))].join(' e ')} (ex.: "${wrongType[0].description}" em ${wrongType[0].date}). Caixinha deve ser "investimento" para não contar como gasto nem entrada.` });
  }

  // A card purchase that also landed in the bank statement: it would count twice
  // (once in the statement and again when the bill is paid).
  const twice = db.prepare(`SELECT t.id t_id, t.date, t.description t_desc, t.account, c.id c_id, c.card, c.invoice
      FROM transactions t JOIN card_items c
        ON abs(t.amount + c.amount) < 0.005 AND abs(julianday(t.date) - julianday(c.date)) <= 1
     WHERE t.type = 'saida' AND t.category <> 'Cartões de crédito' AND t.date >= ? AND c.amount > 0
     ORDER BY t.date DESC LIMIT 40`).all(addDays(today, -186));
  for (const r of twice) {
    if (similarity(r.t_desc, db.prepare('SELECT description FROM card_items WHERE id = ?').get(r.c_id).description) < 0.5) continue;
    out.push({ tipo: 'compra_do_cartao_no_extrato', tabela: 'transactions', ids: [r.t_id], descricao: `"${r.t_desc}" (${r.date}) está no extrato da ${r.account} e também na fatura ${r.invoice} do cartão ${r.card} (item ${r.c_id}). Compra no cartão não sai da conta na hora: o que sai é o pagamento da fatura. Se esse lançamento veio de um arquivo do cartão importado como conta, ele conta o gasto duas vezes.` });
  }

  // Uncategorized, per month.
  for (const r of db.prepare("SELECT substr(date, 1, 7) m, COUNT(*) n FROM transactions WHERE category = 'A confirmar' GROUP BY m ORDER BY m DESC LIMIT 6").all()) {
    out.push({ tipo: 'a_confirmar', tabela: 'transactions', descricao: `${r.n} lançamento(s) de ${r.m} ainda estão em "A confirmar".` });
  }

  // Negative caixinhas.
  for (const g of db.prepare('SELECT id, name, current FROM goals WHERE current < 0').all()) {
    out.push({ tipo: 'caixinha_negativa', tabela: 'goals', ids: [g.id], descricao: `A caixinha "${g.name}" está negativa (${g.current}).` });
  }
  return out;
}
