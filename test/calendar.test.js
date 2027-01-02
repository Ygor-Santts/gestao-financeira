// The calendar: what left and came in on each day, and what is still to come (made-up data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { calendar, overview } from '../server/api.js';
import { now } from '../server/clock.js';

test('past days come from the statement and add up to the month, refunds included', () => {
  const db = openDb(':memory:');
  const ins = db.prepare('INSERT INTO transactions (date, description, amount, type, category) VALUES (?, ?, ?, ?, ?)');
  ins.run('2026-04-01', 'Salário', 5000, 'entrada', 'Salário PJ');
  ins.run('2026-04-02', 'Mercado', -200.1, 'saida', 'Alimentação');
  ins.run('2026-04-02', 'Estorno', 50, 'saida', 'Alimentação');
  ins.run('2026-04-03', 'Aplicação RDB', -1000, 'investimento', 'Caixinhas');
  ins.run('2026-04-04', 'Pix para mim', -300, 'transferencia', 'Transferência');
  ins.run('2026-05-01', 'Outro mês', -70, 'saida', 'Alimentação');
  const c = calendar(db, '2026-04');
  assert.deepEqual(c.itens.map((x) => x.date).sort(), ['2026-04-01', '2026-04-02', '2026-04-02']);
  const { gastou, entrou } = overview(db, '2026-04').mes;
  assert.deepEqual(c.total, { saiu: gastou, vaiSair: 0, entrou, vaiEntrar: 0 });
  assert.equal(c.total.saiu, 150.1);
});

test('days to come show open bills and incomes, by due date, never what was paid or the meal benefit', () => {
  const db = openDb(':memory:');
  const month = now().month;
  db.prepare("INSERT INTO transactions (id, date, description, amount, type, category) VALUES (1, ?, 'Luz', -90, 'saida', 'Contas fixas')").run(`${month}-05`);
  const bill = db.prepare('INSERT INTO bills (month, description, amount, due, paid, tx_id) VALUES (?, ?, ?, ?, ?, ?)');
  bill.run(month, 'Luz', 90, `${month}-05`, 1, 1); // paid and linked: only the bank line shows
  bill.run(month, 'Celular', 20, `${month}-06`, 1, null); // marked by hand
  bill.run(month, 'Condomínio', 400, `${month}-10`, 0, null);
  bill.run(month, 'Obra', 35, null, 0, null);
  bill.run('2020-01', 'Vence neste mês', 10, `${month}-11`, 0, null);
  const income = db.prepare('INSERT INTO incomes (month, description, kind, amount, expected, received) VALUES (?, ?, ?, ?, ?, 0)');
  income.run(month, 'Salário', 'Salário CLT', 1000, `${month}-15`);
  income.run(month, 'VR', 'Alimentação', 700, `${month}-15`);
  const c = calendar(db, month);
  assert.deepEqual(c.itens.map((x) => [x.kind, x.row.description, x.amount]),
    [['tx', 'Luz', -90], ['bill', 'Condomínio', -400], ['bill', 'Vence neste mês', -10], ['income', 'Salário', 1000]]);
  assert.deepEqual(c.semData.map((x) => x.row.description), ['Obra']);
  assert.deepEqual(c.aguardando, { n: 1, total: 20 });
  assert.deepEqual(c.total, { saiu: 90, vaiSair: 410, entrou: 0, vaiEntrar: 1000 });
  assert.throws(() => calendar(db, '2026'), /Mês inválido/);
});
