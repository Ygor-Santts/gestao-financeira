// Minha reserva (made-up numbers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getSetting } from '../server/db.js';
import { backup, restore } from '../server/api.js';
import { now, prevMonth } from '../server/clock.js';
import { reserveReport, saveReserve } from '../server/reserve.js';
import { prever } from '../public/js/reserva-conta.js';

function seed(month) {
  const db = openDb(':memory:');
  const t = db.prepare('INSERT INTO transactions (date, description, amount, type, category) VALUES (?, ?, ?, ?, ?)');
  const bill = db.prepare('INSERT INTO bills (month, description, category, amount) VALUES (?, ?, ?, ?)');
  const inc = db.prepare('INSERT INTO incomes (month, description, kind, amount) VALUES (?, ?, ?, ?)');
  const last = prevMonth(month), before = prevMonth(last);
  for (const m of [before, last]) {
    t.run(`${m}-05`, 'Salário', 5000, 'entrada', 'Salário CLT');
    t.run(`${m}-06`, 'Aluguel', -1000, 'saida', 'Moradia');
    t.run(`${m}-07`, 'Fatura', -800, 'saida', 'Cartões de crédito');
    t.run(`${m}-08`, 'Mercado', -1200, 'saida', 'Alimentação');
    t.run(`${m}-09`, 'Caixinha', -500, 'investimento', 'Caixinhas');
  }
  t.run(`${last}-10`, 'Geladeira', -3000, 'saida', 'Compras'); // big: not a normal month
  t.run(`${last}-11`, 'Cortina', -400, 'saida', 'Casa e eletrodomésticos');
  t.run(`${last}-12`, 'Cripto', -700, 'investimento', 'Cripto');
  bill.run(month, 'Aluguel', 'Apartamento', 1000);
  bill.run(last, 'Internet', 'Contas fixas', 100); // not in this month yet: still counts
  inc.run(month, 'Salário', 'Salário CLT', 5000);
  inc.run(month, 'VR', 'Alimentação', 600);
  inc.run(last, '13º salário', 'Salário CLT', 2000);
  const g = db.prepare('INSERT INTO goals (name, current, target) VALUES (?, ?, ?)');
  g.run('Caixinha A', 1000, 0);
  g.run('Btc', 9000, 0);
  return { db, bill, last, before };
}

test('what fits comes from the real income and the real average', () => {
  const { db, last } = seed('2026-05');
  const r = reserveReport(db, '2026-05');
  assert.deepEqual([r.conta.renda, r.conta.fixas, r.conta.dia, r.conta.sobra, r.conta.guardar, r.conta.gastoNormal], [5000, 1100, 2000, 1900, 1900, 3000]);
  assert.deepEqual(r.meses.find((m) => m.month === last), { month: last, entrou: 5000, saiu: 6400, grandes: 3400, normal: 3000, sobrou: -1400 });
  assert.equal(r.total, 1000); // crypto is not a reserve
  assert.deepEqual(r.evolucao.map((e) => e.saldo), [500, 1000, 1000]);
  assert.equal(Math.round(r.gastos.reduce((s, g) => s + g.media, 0)), 2000);
});

test('one-time bills and installments lower only their own months', () => {
  const { db, bill } = seed('2026-05');
  bill.run('2026-05', 'Obra', 'Gastos extras', 1500);
  bill.run('2026-06', 'Loja – parcela 2/3', 'Contas fixas', 300);
  const r = reserveReport(db, '2026-05');
  assert.equal(r.conta.fixas, 1100);
  assert.deepEqual([r.metas[0].guardar, r.proximos['2026-06'], r.proximos['2026-07']], [400, 1600, 1900]);
  assert.equal(r.metas[0].alvo, 1400); // 1000 + yield + 400, rounded down
});

test('an invoice paid before the month began does not count again', () => {
  const { db } = seed('2026-05');
  const tx = db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES ('2026-04-30', 'Fatura B', -1500, 'saida', 'Cartões de crédito')").run().lastInsertRowid;
  db.prepare("INSERT INTO bills (month, description, category, amount, paid, tx_id) VALUES ('2026-05', 'Cartão B', 'Cartão', 1500, 1, ?)").run(tx);
  const r = reserveReport(db, '2026-05');
  assert.equal(r.metas[0].guardar, r.conta.guardar);
});

test('money can sit in more than one place: moving it changes neither the total nor the spending', () => {
  const { db } = seed('2026-05');
  const a = reserveReport(db, '2026-05');
  const t = db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES ('2026-05-03', ?, ?, ?, ?)");
  t.run('Resgate', 500, 'investimento', 'Caixinhas');
  t.run('Pix para outro banco meu', -500, 'transferencia', 'Transferência própria');
  db.exec("UPDATE goals SET current = 500 WHERE name = 'Caixinha A'; INSERT INTO goals (name, current, target) VALUES ('Outro banco', 500, 0)");
  const b = reserveReport(db, '2026-05');
  assert.deepEqual([b.total, b.caixinhas.length, b.conta, b.metas, b.evolucao, b.gastos], [1000, 2, a.conta, a.metas, a.evolucao, a.gastos]);
});

test('a month keeps its target, and is judged by where the next one started', () => {
  const { db } = seed('2026-05');
  const may = reserveReport(db, '2026-05').metas[0];
  db.exec("UPDATE goals SET current = 2950 WHERE name = 'Caixinha A'");
  db.exec("INSERT INTO incomes (month, description, kind, amount) VALUES ('2026-06', 'Salário', 'Salário CLT', 4000)");
  const r = reserveReport(db, '2026-06');
  assert.deepEqual([r.metas[0].alvo, r.metas[0].guardou, r.metas[0].cumprida], [may.alvo, 1950, true]);
  assert.equal(r.metas[1].inicio, 2950);
  assert.equal(r.conta.renda, 4000);
});

test('income and amount can be set by hand, go to the backup and back to automatic', () => {
  const { db } = seed(now().month);
  let r = saveReserve(db, { renda: 4000, novas: 300, meta: 10000 });
  assert.deepEqual([r.conta.sobra, r.conta.guardar, r.meta], [600, 600, 10000]);
  r = saveReserve(db, { guardar: 250 });
  assert.deepEqual([r.conta.renda, r.conta.guardar, r.metas.at(-1).guardar], [4000, 250, 250]);
  const copy = openDb(':memory:');
  restore(copy, JSON.parse(JSON.stringify(backup(db))));
  assert.deepEqual(getSetting(copy, 'reserva'), getSetting(db, 'reserva'));
  assert.deepEqual(reserveReport(copy).metas, r.metas);
  r = saveReserve(db, { renda: null, guardar: null });
  assert.deepEqual([r.conta.renda, r.conta.guardar], [5000, 1600]);
});

test('the forecast stops at the goal, and never ends when nothing is saved', () => {
  const r = { month: '2026-05', total: 1000, meta: 3000, rendimento: 0, metas: [{ inicio: 1000, guardar: 0 }], proximos: { '2026-06': 500 }, conta: { guardar: 1000 } };
  assert.equal(prever(r).pronta, '2026-08');
  assert.equal(prever(r, 500).pronta, '2026-07');
  assert.equal(prever({ ...r, conta: { guardar: 0 }, proximos: {} }).pronta, null);
  assert.equal(prever({ ...r, total: 3000 }).pronta, '2026-05');
  assert.deepEqual(reserveReport(openDb(':memory:'), '2026-05').conta.guardar, 0);
});
