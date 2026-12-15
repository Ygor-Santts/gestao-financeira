// Changes the assistant proposes. Claude never writes to the database: it proposes a list,
// the person picks what to apply, and everything applied can be undone (undo.js).
import { TYPES } from '../db.js';
import { applyGoal, unlinkBills, matchBills, syncBill, syncIncome } from '../features.js';
import { journaled } from './undo.js';

const round2 = (n) => Math.round(n * 100) / 100;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;

// What each table accepts, with the check for each field.
const text = (max) => (v) => { const s = String(v ?? '').trim(); if (!s) throw new Error('não pode ficar vazio'); return s.slice(0, max); };
const optText = (max) => (v) => (v == null || v === '' ? null : String(v).trim().slice(0, max));
const money = (v) => { const n = Number(v); if (!Number.isFinite(n)) throw new Error('valor inválido'); return round2(n); };
const date = (v) => { if (!DATE.test(v || '')) throw new Error('use a data no formato AAAA-MM-DD'); return v; };
const optDate = (v) => (v == null || v === '' ? null : date(v));
const month = (v) => { if (!MONTH.test(v || '')) throw new Error('use o mês no formato AAAA-MM'); return v; };
const flag = (v) => (v === true || v === 1 || v === '1' ? 1 : v === false || v === 0 || v === '0' ? 0 : (() => { throw new Error('use true ou false'); })());
const oneOf = (list) => (v) => { if (!list.includes(v)) throw new Error(`use um destes: ${list.join(', ')}`); return v; };
const optInt = (v) => (v == null || v === '' ? null : Number.isInteger(Number(v)) ? Number(v) : (() => { throw new Error('número inteiro'); })());

export const TABLES = {
  transactions: {
    label: 'Lançamento',
    fields: { date, description: text(300), amount: money, type: oneOf(TYPES), category: text(80), account: text(40), note: optText(500), goal_id: optInt },
    required: ['date', 'description', 'amount', 'type'],
  },
  card_items: {
    label: 'Compra no cartão',
    fields: { card: text(40), invoice: month, date, description: text(300), amount: money, category: text(80) },
    required: ['card', 'invoice', 'date', 'description', 'amount'],
  },
  bills: {
    label: 'Conta a pagar',
    fields: { month, description: text(300), category: text(80), amount: money, due: optDate, paid: flag },
    required: ['month', 'description', 'amount'],
  },
  incomes: {
    label: 'Entrada prevista',
    fields: { month, description: text(300), kind: optText(60), amount: money, expected: optDate, received: flag, note: optText(500) },
    required: ['month', 'description', 'amount'],
  },
  goals: {
    label: 'Caixinha',
    fields: { name: text(80), current: money, target: money, monthly: money },
    required: ['name'],
  },
  assets: {
    label: 'Patrimônio',
    fields: { name: text(120), kind: text(40), account: optText(40), value: money, updated: optDate },
    required: ['name', 'value'],
  },
};
const ACTIONS = ['editar', 'apagar', 'criar'];

// Checks one change against the database. Returns the stored form or throws with a reason.
export function validateChange(db, c) {
  const t = TABLES[c?.tabela];
  if (!t) throw new Error(`tabela "${c?.tabela}" não pode ser mudada (use: ${Object.keys(TABLES).join(', ')})`);
  if (!ACTIONS.includes(c.acao)) throw new Error(`ação "${c.acao}" inválida (use: ${ACTIONS.join(', ')})`);
  const motivo = String(c.motivo || '').trim().slice(0, 400);
  if (!motivo) throw new Error('falta o motivo');
  let antes = null;
  if (c.acao !== 'criar') {
    antes = db.prepare(`SELECT * FROM ${c.tabela} WHERE id = ?`).get(Number(c.id)) || null;
    if (!antes) throw new Error(`${t.label} ${c.id} não existe`);
  }
  const campos = {};
  if (c.acao !== 'apagar') {
    const raw = c.campos && typeof c.campos === 'object' ? c.campos : {};
    for (const [k, v] of Object.entries(raw)) {
      if (!t.fields[k]) throw new Error(`o campo "${k}" não pode ser mudado em ${c.tabela}`);
      try { campos[k] = t.fields[k](v); } catch (e) { throw new Error(`${k}: ${e.message}`); }
    }
    if (c.acao === 'criar') {
      const missing = t.required.filter((k) => campos[k] == null);
      if (missing.length) throw new Error(`faltam os campos ${missing.join(', ')}`);
    } else {
      for (const k of Object.keys(campos)) if (antes[k] === campos[k]) delete campos[k];
      if (!Object.keys(campos).length) throw new Error('nada muda nesse item');
    }
  }
  return { acao: c.acao, tabela: c.tabela, id: antes?.id ?? null, campos, motivo, antes };
}

// Validates a whole list. Bad items come back in `erros` so Claude can fix them.
export function buildProposal(db, list) {
  const ok = [], erros = [];
  (Array.isArray(list) ? list : []).slice(0, 200).forEach((c, i) => {
    try { ok.push(validateChange(db, c)); } catch (e) { erros.push({ item: i, erro: e.message }); }
  });
  return { ok, erros };
}

function applyOne(db, c) {
  const { tabela, acao, campos } = c;
  const row = (id) => db.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).get(id);
  const before = c.id ? row(c.id) : null;
  if (acao !== 'criar' && !before) throw new Error('já não existe');
  // The row must still be as it was when Claude looked at it.
  if (before && c.antes) {
    for (const k of Object.keys(TABLES[tabela].fields)) {
      if (k in c.antes && c.antes[k] !== before[k]) throw new Error('mudou depois da sugestão; peça para o Claude olhar de novo');
    }
  }
  if (acao === 'apagar') {
    if (tabela === 'transactions') { applyGoal(db, before, -1); unlinkBills(db, [before.id]); }
    db.prepare(`DELETE FROM ${tabela} WHERE id = ?`).run(before.id);
    if (tabela === 'bills') syncBill(db, before, null);
    if (tabela === 'incomes') syncIncome(db, before, null);
    return;
  }
  const keys = Object.keys(campos);
  let id = before?.id;
  if (acao === 'editar') {
    if (tabela === 'transactions') applyGoal(db, before, -1);
    db.prepare(`UPDATE ${tabela} SET ${keys.map((k) => `"${k}" = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => campos[k]), id);
    if (tabela === 'transactions') {
      db.prepare("UPDATE transactions SET updated_at = datetime('now') WHERE id = ?").run(id);
      applyGoal(db, row(id));
    }
  } else {
    id = Number(db.prepare(`INSERT INTO ${tabela} (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => campos[k])).lastInsertRowid);
    if (tabela === 'transactions') { applyGoal(db, row(id)); matchBills(db, [id]); }
  }
  if (tabela === 'bills') syncBill(db, before, row(id));
  if (tabela === 'incomes') syncIncome(db, before, row(id));
}

// Applies the chosen items of a proposal (indexes; all when omitted) as one undoable batch.
export function applyProposal(db, proposalId, indexes) {
  const p = db.prepare('SELECT * FROM assistant_proposals WHERE id = ?').get(proposalId);
  if (!p) throw Object.assign(new Error('Sugestão não encontrada.'), { status: 404 });
  if (p.status !== 'aberta') throw Object.assign(new Error('Essa sugestão já foi usada ou descartada.'), { status: 400 });
  const changes = JSON.parse(p.changes);
  const pick = Array.isArray(indexes) ? new Set(indexes.map(Number)) : new Set(changes.map((_, i) => i));
  const chosen = changes.map((c, i) => [c, i]).filter(([, i]) => pick.has(i));
  if (!chosen.length) throw Object.assign(new Error('Escolha pelo menos uma mudança.'), { status: 400 });
  const resultados = [];
  const { batchId, count } = journaled(db, { summary: p.summary, proposalId }, () => {
    for (const [c, i] of chosen) {
      try {
        db.exec('SAVEPOINT one');
        applyOne(db, c);
        db.exec('RELEASE one');
        resultados.push({ item: i, ok: true });
      } catch (e) {
        db.exec('ROLLBACK TO one'); db.exec('RELEASE one');
        resultados.push({ item: i, ok: false, erro: e.message });
      }
    }
  });
  db.prepare("UPDATE assistant_proposals SET status = 'aplicada', batch_id = ? WHERE id = ?").run(batchId, proposalId);
  return { batchId, alterados: count, resultados };
}
