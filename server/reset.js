// "Limpar o mês": takes a month's statement lines (and, if asked, the card bills that fall
// due that month) out of the app so the files can be imported again from scratch.
// Everything runs as one journaled batch, so it can be undone like an assistant change.
import { tx } from './db.js';
import { applyGoal, unlinkBills } from './features.js';
import { journaled, undoBatch } from './assistant/undo.js';
import { preview } from './importer.js';

const MONTH = /^\d{4}-\d{2}$/;
const NAMES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
export const monthName = (m) => `${NAMES[Number(m.slice(5)) - 1]} de ${m.slice(0, 4)}`;

function range(month) {
  if (!MONTH.test(month || '')) throw Object.assign(new Error('Mês inválido.'), { status: 400 });
  const [y, m] = month.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return [`${month}-01`, `${next}-01`];
}

// What would go: lines per account, card purchases per card, and bills/incomes that the
// statement had marked as paid/received (they go back to open).
export function resetSummary(db, month) {
  const [from, to] = range(month);
  const contas = db.prepare(`SELECT account, COUNT(*) n FROM transactions WHERE date >= ? AND date < ?
    GROUP BY account ORDER BY n DESC`).all(from, to).map((r) => ({ ...r }));
  const cartoes = db.prepare(`SELECT card, COUNT(*) n, ROUND(SUM(amount), 2) total FROM card_items WHERE invoice = ?
    GROUP BY card ORDER BY n DESC`).all(month).map((r) => ({ ...r }));
  const ids = `SELECT id FROM transactions WHERE date >= ? AND date < ?`;
  const contasPagas = db.prepare(`SELECT COUNT(*) n FROM bills WHERE auto = 1 AND tx_id IN (${ids})`).get(from, to).n
    + db.prepare(`SELECT COUNT(*) n FROM incomes WHERE auto = 1 AND tx_id IN (${ids})`).get(from, to).n;
  return {
    month, nome: monthName(month), contas, cartoes, contasPagas,
    lancamentos: contas.reduce((s, c) => s + c.n, 0),
    compras: cartoes.reduce((s, c) => s + c.n, 0),
  };
}

// opts: { extrato = true, faturas = false, accounts = null (all) }
export function resetMonth(db, month, { extrato = true, faturas = false, accounts = null } = {}) {
  const [from, to] = range(month);
  if (!extrato && !faturas) throw Object.assign(new Error('Escolha o que limpar.'), { status: 400 });
  const accts = Array.isArray(accounts) && accounts.length ? accounts.map(String) : null;
  const what = [extrato && 'extrato', faturas && 'faturas'].filter(Boolean).join(' e ');
  const { batchId, result } = journaled(db, { summary: `Limpou ${what} de ${monthName(month)}` }, () => {
    let lancamentos = 0, compras = 0;
    if (extrato) {
      const where = `date >= ? AND date < ?${accts ? ` AND account IN (${accts.map(() => '?').join(',')})` : ''}`;
      const args = [from, to, ...(accts || [])];
      const rows = db.prepare(`SELECT * FROM transactions WHERE ${where}`).all(...args);
      for (const t of rows) applyGoal(db, t, -1); // caixinhas go back to what they were before these lines
      unlinkBills(db, rows.map((t) => t.id)); // bills paid by these lines reopen
      lancamentos = db.prepare(`DELETE FROM transactions WHERE ${where}`).run(...args).changes;
    }
    if (faturas) compras = db.prepare('DELETE FROM card_items WHERE invoice = ?').run(month).changes;
    // Imports left with nothing drop out of the history ("Importados").
    db.exec(`DELETE FROM imports WHERE id NOT IN (SELECT import_id FROM transactions WHERE import_id IS NOT NULL)
      AND id NOT IN (SELECT import_id FROM card_items WHERE import_id IS NOT NULL)`);
    return { lancamentos, compras };
  });
  return { batchId, ...result };
}

export const undoReset = (db, batchId) => undoBatch(db, batchId);

// After a reset, files that already came by e-mail have new lines again: check them anew so
// they show up in "Chegaram por e-mail" ready to confirm. Discarded ones stay discarded.
export async function refreshInbox(db) {
  const rows = db.prepare("SELECT id, filename, data FROM inbox WHERE status IN ('sem novidades', 'importado', 'novo')").all();
  let prontos = 0;
  for (const r of rows) {
    let summary, status;
    try {
      const p = await preview(db, Buffer.from(r.data), r.filename);
      const novos = p.items.filter((i) => !i.duplicate).length;
      summary = { kind: p.kind, account: p.account, total: p.items.length, novos, invoice: p.invoice };
      status = novos ? 'novo' : 'sem novidades';
    } catch (e) {
      summary = { error: e.message };
      status = 'erro';
    }
    if (status === 'novo') prontos++;
    tx(db, () => db.prepare('UPDATE inbox SET status = ?, summary = ? WHERE id = ?').run(status, JSON.stringify(summary), r.id));
  }
  return { prontos };
}
