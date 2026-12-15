// Undo for whatever the assistant applies. While a batch runs, temporary triggers copy
// every row it inserts, changes or deletes (side effects included: caixinha balances,
// bills linked to the statement) into undo_log. Undo plays the log backwards.
import { tx } from '../db.js';

export const TRACKED = ['transactions', 'card_items', 'bills', 'incomes', 'goals', 'assets'];
const installed = new WeakSet();

const columns = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);

export function installJournal(db) {
  if (installed.has(db)) return;
  db.exec('CREATE TEMP TABLE IF NOT EXISTS undo_ctx (batch INTEGER)');
  for (const t of TRACKED) {
    const obj = (alias) => `json_object(${columns(db, t).map((c) => `'${c}', ${alias}."${c}"`).join(', ')})`;
    const when = 'WHEN (SELECT batch FROM temp.undo_ctx) IS NOT NULL';
    const log = (op, id, old) => `INSERT INTO main.undo_log (batch_id, tbl, op, row_id, old) VALUES ((SELECT batch FROM temp.undo_ctx), '${t}', '${op}', ${id}, ${old});`;
    db.exec(`
      DROP TRIGGER IF EXISTS temp.j_${t}_i; DROP TRIGGER IF EXISTS temp.j_${t}_u; DROP TRIGGER IF EXISTS temp.j_${t}_d;
      CREATE TEMP TRIGGER j_${t}_i AFTER INSERT ON main.${t} ${when} BEGIN ${log('I', 'NEW.id', 'NULL')} END;
      CREATE TEMP TRIGGER j_${t}_u AFTER UPDATE ON main.${t} ${when} BEGIN ${log('U', 'OLD.id', obj('OLD'))} END;
      CREATE TEMP TRIGGER j_${t}_d AFTER DELETE ON main.${t} ${when} BEGIN ${log('D', 'OLD.id', obj('OLD'))} END;`);
  }
  installed.add(db);
}

// Runs fn with every change recorded under a new batch. Returns { batchId, count, result }.
export function journaled(db, { summary, proposalId = null }, fn) {
  installJournal(db);
  return tx(db, () => {
    const batchId = Number(db.prepare('INSERT INTO assistant_batches (proposal_id, summary) VALUES (?, ?)').run(proposalId, summary).lastInsertRowid);
    db.prepare('INSERT INTO temp.undo_ctx (batch) VALUES (?)').run(batchId);
    let result;
    try {
      result = fn();
    } finally {
      db.exec('DELETE FROM temp.undo_ctx');
    }
    const count = db.prepare('SELECT COUNT(DISTINCT tbl || row_id) n FROM undo_log WHERE batch_id = ?').get(batchId).n;
    db.prepare('UPDATE assistant_batches SET count = ? WHERE id = ?').run(count, batchId);
    return { batchId, count, result };
  });
}

export function undoBatch(db, batchId) {
  const batch = db.prepare('SELECT * FROM assistant_batches WHERE id = ?').get(batchId);
  if (!batch) throw Object.assign(new Error('Mudança não encontrada.'), { status: 404 });
  if (batch.undone) throw Object.assign(new Error('Essa mudança já foi desfeita.'), { status: 400 });
  const rows = db.prepare('SELECT * FROM undo_log WHERE batch_id = ? ORDER BY seq DESC').all(batchId);
  // A later batch that is still applied and touched the same rows has to be undone first.
  const later = db.prepare(`SELECT DISTINCT b.id FROM undo_log l JOIN assistant_batches b ON b.id = l.batch_id
    WHERE b.id > ? AND b.undone = 0 AND EXISTS (SELECT 1 FROM undo_log m WHERE m.batch_id = ? AND m.tbl = l.tbl AND m.row_id = l.row_id)`).all(batchId, batchId);
  if (later.length) throw Object.assign(new Error('Uma mudança mais nova mexeu nos mesmos lançamentos. Desfaça ela primeiro.'), { status: 409 });
  return tx(db, () => {
    for (const r of rows) {
      if (!TRACKED.includes(r.tbl)) continue;
      if (r.op === 'I') {
        db.prepare(`DELETE FROM ${r.tbl} WHERE id = ?`).run(r.row_id);
        continue;
      }
      const old = JSON.parse(r.old);
      const cols = columns(db, r.tbl).filter((c) => c in old);
      if (r.op === 'U') {
        const set = cols.filter((c) => c !== 'id');
        db.prepare(`UPDATE ${r.tbl} SET ${set.map((c) => `"${c}" = ?`).join(', ')} WHERE id = ?`).run(...set.map((c) => old[c]), r.row_id);
      } else {
        db.prepare(`INSERT OR REPLACE INTO ${r.tbl} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => old[c]));
      }
    }
    db.prepare('UPDATE assistant_batches SET undone = 1 WHERE id = ?').run(batchId);
    return { undone: rows.length };
  });
}
