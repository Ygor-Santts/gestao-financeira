// "Limpar o mês": clear a month, see bills/caixinhas go back, undo, and inbox files ready again (made-up data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { commit } from '../server/importer.js';
import { initMail } from '../server/mail/index.js';
import { resetSummary, resetMonth, undoReset, refreshInbox } from '../server/reset.js';

const line = (date, description, amount, type, category, extra = {}) => ({ date, description, amount, type, category, include: true, ...extra });

function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO bills (month, description, category, amount, due, paid) VALUES ('2026-12', 'Contabilidade 2', 'Contabilidade', 320, NULL, 0)").run();
  db.prepare("INSERT INTO goals (id, name, current, target) VALUES (1, 'Reserva', 1000, 20000)").run();
  commit(db, {
    kind: 'account', account: 'Nubank', format: 'ofx', filename: 'nov.ofx', items: [
      line('2026-11-28', 'Mercado', -50, 'saida', 'Alimentação'),
    ],
  });
  commit(db, {
    kind: 'account', account: 'Nubank', format: 'ofx', filename: 'dez.ofx', items: [
      line('2026-12-05', 'Pix enviado - Social Contabilidade', -320, 'saida', 'Contabilidade'),
      line('2026-12-06', 'Mercado', -120.5, 'saida', 'Alimentação'),
      line('2026-12-10', 'Aplicação RDB', -300, 'investimento', 'Caixinhas', { goalId: 1 }),
    ],
  });
  commit(db, { kind: 'card', account: 'Nubank', invoice: '2026-12', format: 'csv', filename: 'fat-dez.csv', items: [line('2026-11-20', 'iFood', 45.6, null, 'Alimentação')] });
  commit(db, { kind: 'card', account: 'Nubank', invoice: '2027-01', format: 'csv', filename: 'fat-jan.csv', items: [line('2026-12-11', 'Obramax', 180.4, null, 'Casa')] });
  return db;
}

test('summary lists what would go', () => {
  const r = resetSummary(setup(), '2026-12');
  assert.equal(r.lancamentos, 3);
  assert.deepEqual(r.contas, [{ account: 'Nubank', n: 3 }]);
  assert.equal(r.compras, 1);
  assert.equal(r.contasPagas, 1);
  assert.equal(r.nome, 'dezembro de 2026');
});

test('clearing a month removes only that month, reopens bills, puts caixinhas back; undo restores it', () => {
  const db = setup();
  const goal = () => db.prepare('SELECT current FROM goals WHERE id = 1').get().current;
  const n = (sql) => db.prepare(sql).get().n;
  assert.equal(goal(), 1300);
  const r = resetMonth(db, '2026-12', { extrato: true, faturas: true });
  assert.deepEqual({ l: r.lancamentos, c: r.compras }, { l: 3, c: 1 });
  assert.equal(n("SELECT COUNT(*) n FROM transactions WHERE date LIKE '2026-12%'"), 0);
  assert.equal(n("SELECT COUNT(*) n FROM transactions WHERE date LIKE '2026-11%'"), 1); // November stays
  assert.equal(n("SELECT COUNT(*) n FROM card_items WHERE invoice = '2027-01'"), 1); // only December's bill goes
  assert.equal(n('SELECT COUNT(*) n FROM bills WHERE paid = 1'), 0);
  assert.equal(goal(), 1000);
  assert.deepEqual(db.prepare('SELECT filename FROM imports ORDER BY id').all().map((i) => i.filename), ['nov.ofx', 'fat-jan.csv']);

  undoReset(db, r.batchId);
  assert.equal(n("SELECT COUNT(*) n FROM transactions WHERE date LIKE '2026-12%'"), 3);
  assert.equal(n("SELECT COUNT(*) n FROM card_items WHERE invoice = '2026-12'"), 1);
  assert.equal(n('SELECT COUNT(*) n FROM bills WHERE paid = 1'), 1);
  assert.equal(goal(), 1300);
});

test('only the statement by default, and accounts can be picked', () => {
  const db = setup();
  commit(db, { kind: 'account', account: 'Caixa', format: 'ofx', items: [line('2026-12-07', 'Padaria', -12, 'saida', 'Alimentação')] });
  const r = resetMonth(db, '2026-12', { accounts: ['Caixa'] });
  assert.deepEqual({ l: r.lancamentos, c: r.compras }, { l: 1, c: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM transactions WHERE date LIKE '2026-12%'").get().n, 3);
  assert.throws(() => resetMonth(db, '2026-12', { extrato: false }), /Escolha/);
  assert.throws(() => resetMonth(db, '12-2026'), /Mês inválido/);
});

test('files that came by e-mail are ready to import again after the reset', async () => {
  const db = setup();
  initMail(db);
  const csv = 'date,title,amount\n2026-11-20,iFood,"45,60"\n';
  db.prepare("INSERT INTO inbox (gm_id, filename, data, status) VALUES ('g1', 'Nubank_2026-12-10.csv', ?, 'importado')").run(Buffer.from(csv));
  db.prepare("INSERT INTO inbox (gm_id, filename, data, status) VALUES ('g2', 'outro.csv', ?, 'descartado')").run(Buffer.from(csv));
  assert.equal((await refreshInbox(db)).prontos, 0); // still there: nothing new
  assert.equal(db.prepare("SELECT status FROM inbox WHERE gm_id = 'g1'").get().status, 'sem novidades');
  resetMonth(db, '2026-12', { extrato: true, faturas: true });
  assert.equal((await refreshInbox(db)).prontos, 1);
  assert.equal(db.prepare("SELECT status FROM inbox WHERE gm_id = 'g1'").get().status, 'novo');
  assert.equal(db.prepare("SELECT status FROM inbox WHERE gm_id = 'g2'").get().status, 'descartado');
});
