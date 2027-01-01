// Bills paid by the statement, installments, limits, caixinhas and IR summary (made-up data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { commit, undoImport } from '../server/importer.js';
import { parseInstallment, futureInstallments, createMonth, budgetStatus, irReport, matchBills } from '../server/features.js';

function setup() {
  const db = openDb(':memory:');
  const bill = db.prepare('INSERT INTO bills (month, description, category, amount, due, paid) VALUES (?, ?, ?, ?, ?, 0)');
  bill.run('2026-12', 'Cartão Caixa', 'Cartão', 1668.04, '2026-12-16');
  bill.run('2026-12', 'Contabilidade 2', 'Contabilidade', 320, null);
  bill.run('2026-12', 'Celular (TIM)', 'Contas fixas', 128.43, '2026-12-09');
  bill.run('2026-12', 'Geladeira', 'Gastos extras', 999, null);
  db.prepare("INSERT INTO goals (id, name, current, target) VALUES (1, 'Reserva de emergência', 1000, 20000), (2, 'Caixinhas turbo', 500, 15000)").run();
  return db;
}

const line = (date, description, amount, type, category, extra = {}) => ({ date, description, amount, type, category, include: true, ...extra });

test('a payment in the statement marks its bill as paid; undoing the import reopens it', () => {
  const db = setup();
  const r = commit(db, {
    kind: 'account', account: 'Caixa', format: 'ofx', items: [
      line('2026-12-15', 'PAG FATURA CARTOES CAIXA', -1702.10, 'saida', 'Cartões de crédito'),
      line('2026-12-05', 'Pix enviado - Social Contabilidade', -320, 'saida', 'Contabilidade'),
      line('2026-12-06', 'Mercado', -320.5, 'saida', 'Alimentação'),
    ],
  });
  assert.deepEqual(r.paidBills.map((b) => b.description).sort(), ['Cartão Caixa', 'Contabilidade 2']);
  const card = db.prepare("SELECT paid, amount FROM bills WHERE description = 'Cartão Caixa'").get();
  assert.deepEqual({ ...card }, { paid: 1, amount: 1702.1 }); // estimate replaced by the real value
  assert.equal(db.prepare("SELECT paid FROM bills WHERE description LIKE 'Celular%'").get().paid, 0);
  undoImport(db, r.importId);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM bills WHERE paid = 1').get().n, 0);
});

test('caixinhas move with applications and withdrawals, and back on undo', () => {
  const db = setup();
  const r = commit(db, {
    kind: 'account', account: 'Nubank', format: 'ofx', items: [
      line('2026-12-10', 'Aplicação RDB', -300, 'investimento', 'Caixinhas', { goalId: 1 }),
      line('2026-12-11', 'Resgate RDB', 100, 'investimento', 'Caixinhas', { goalId: 2 }),
    ],
  });
  const g = () => db.prepare('SELECT id, current FROM goals ORDER BY id').all().map((x) => x.current);
  assert.deepEqual(g(), [1300, 400]);
  undoImport(db, r.importId);
  assert.deepEqual(g(), [1000, 500]);
});

test('installments: parsing and the months still to come', () => {
  assert.deepEqual(parseInstallment('REI DO CAPACETE 03/06'), { k: 3, n: 6, base: 'REI DO CAPACETE' });
  assert.deepEqual(parseInstallment('Loja X - Parcela 2/3'), { k: 2, n: 3, base: 'Loja X' });
  assert.equal(parseInstallment('Mercado'), null);
  assert.equal(parseInstallment('Loja 3/2'), null);
  const db = setup();
  const ins = db.prepare('INSERT INTO card_items (card, invoice, date, description, amount, category) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('Caixa', '2026-11', '2026-08-07', 'REI DO CAPACETE 04/06', 266.33, 'Veículo');
  ins.run('Caixa', '2026-11', '2026-10-01', 'TENIS 01/02', 100, 'Compras');
  ins.run('Caixa', '2026-11', '2026-10-02', 'Mercado', 50, 'Alimentação');
  ins.run('Caixa', '2026-10', '2026-08-07', 'REI DO CAPACETE 03/06', 266.33, 'Veículo'); // older bill: ignored
  const f = futureInstallments(db);
  assert.deepEqual(f.map((x) => [x.invoice, x.total]), [['2026-12', 366.33], ['2027-01', 266.33]]);
  assert.equal(f[0].items.find((i) => i.description === 'REI DO CAPACETE').parcela, '5/6');

  // The new month's card bill has only the committed installments, never last month's value.
  db.exec("DELETE FROM bills; INSERT INTO bills (month, description, category, amount, due, paid) VALUES ('2026-11', 'Cartão Caixa', 'Cartão', 200, '2026-11-16', 1), ('2026-11', 'Geladeira', 'Gastos extras', 999, NULL, 1)");
  assert.equal(createMonth(db, '2026-11', '2026-12').bills, 1);
  const dec = db.prepare("SELECT description, amount, due, paid FROM bills WHERE month = '2026-12'").all().map((b) => ({ ...b }));
  assert.deepEqual(dec, [{ description: 'Cartão Caixa', amount: 366.33, due: '2026-12-16', paid: 0 }]);
  assert.equal(createMonth(db, '2026-11', '2026-12').exists, true);
});

test('a new month gets the missing fixed bills once, without estimates or duplicates', () => {
  const db = openDb(':memory:');
  const ins = db.prepare('INSERT INTO bills (month, description, category, amount, due, paid) VALUES (?, ?, ?, ?, ?, 0)');
  ins.run('2027-02', 'Celular (TIM)', 'Contas fixas', 84.99, '2027-02-09');
  ins.run('2027-02', 'Condomínio', 'Apartamento', 300, '2027-02-10');
  ins.run('2027-02', 'Cartão Nubank', 'Cartão', 600, '2027-02-10');
  ins.run('2027-02', 'Imposto da PJ', 'Contabilidade', 489.01, '2027-02-20');
  ins.run('2027-02', 'Mercado Livre – compra de R$ 465,48 – parcela 2/3', 'Contas fixas', 155.16, '2027-02-11');
  ins.run('2027-03', 'Mercado Livre – compra de R$ 465,48 – parcela 3/3', 'Contas fixas', 155.16, '2027-03-11');
  ins.run('2027-03', 'condominio', 'Apartamento', 310, '2027-03-10');
  const march = () => db.prepare("SELECT description, amount, due FROM bills WHERE month = '2027-03' ORDER BY id").all().map((b) => [b.description, b.amount, b.due]);
  assert.equal(createMonth(db, '2027-02', '2027-03').bills, 2);
  assert.deepEqual(march(), [
    ['Mercado Livre – compra de R$ 465,48 – parcela 3/3', 155.16, '2027-03-11'],
    ['condominio', 310, '2027-03-10'],
    ['Celular (TIM)', 84.99, '2027-03-09'],
    ['Cartão Nubank', 0, '2027-03-10'],
  ]);
  // Deleted by the person afterwards: it stays deleted.
  db.exec("DELETE FROM bills WHERE month = '2027-03' AND description = 'Celular (TIM)'");
  assert.equal(createMonth(db, '2027-02', '2027-03').exists, true);
  assert.equal(march().length, 3);
  // April gets the fixed bills, not the last installment.
  createMonth(db, '2027-03', '2027-04');
  assert.deepEqual(db.prepare("SELECT description FROM bills WHERE month = '2027-04' ORDER BY id").all().map((b) => b.description), ['condominio', 'Cartão Nubank']);
});

test('limits count account spending and card purchases of the month', () => {
  const db = setup();
  db.prepare("INSERT INTO budgets (category, monthly) VALUES ('Alimentação', 800)").run();
  db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES ('2026-12-05', 'Padaria', -100, 'saida', 'Alimentação')").run();
  db.prepare("INSERT INTO card_items (card, invoice, date, description, amount, category) VALUES ('Nubank', '2026-12', '2026-11-20', 'iFood', 560, 'Alimentação')").run();
  const [b] = budgetStatus(db, '2026-12');
  assert.equal(b.used, 660);
  assert.ok(Math.abs(b.pct - 0.825) < 1e-9);
});

test('income tax summary: income by category, health from account and card, assets and debts', () => {
  const db = setup();
  const t = db.prepare('INSERT INTO transactions (date, description, amount, type, category) VALUES (?, ?, ?, ?, ?)');
  t.run('2026-03-15', 'Salário', 8150, 'entrada', 'Salário PJ');
  t.run('2026-03-30', 'Salário', 2960, 'entrada', 'Salário CLT');
  t.run('2026-04-02', 'Clínica', -250, 'saida', 'Saúde');
  t.run('2025-12-31', 'Fora do ano', 999, 'entrada', 'Salário PJ');
  db.prepare("INSERT INTO card_items (card, invoice, date, description, amount, category) VALUES ('Nubank', '2026-05', '2026-04-20', 'Drogaria', 80, 'Saúde')").run();
  db.prepare("INSERT INTO assets (name, kind, value) VALUES ('Apartamento', 'Bem', 300000), ('Financiamento', 'Dívida', -142019.99)").run();
  const r = irReport(db, '2026');
  assert.deepEqual(r.rendimentos.map((x) => [x.category, x.total]), [['Salário PJ', 8150], ['Salário CLT', 2960]]);
  assert.equal(r.saude.total, 330);
  assert.equal(r.saude.itens.length, 2);
  assert.deepEqual(r.dividas, [{ name: 'Financiamento', value: 142019.99, updated: null }]);
  assert.ok(r.bens.some((b) => b.name === 'Caixinha: Reserva de emergência' && b.value === 1000));
});

test('the same bill is never matched twice', () => {
  const db = setup();
  const ins = db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES ('2026-12-05', 'Pix', -320, 'saida', 'Contabilidade')");
  const a = Number(ins.run().lastInsertRowid), b = Number(ins.run().lastInsertRowid);
  assert.equal(matchBills(db, [a, b]).length, 1);
});

import { syncBill, syncIncome } from '../server/features.js';

test('Contas ↔ Extrato: marking never writes in the Extrato; the statement links and marks', () => {
  const db = setup();
  const inc = Number(db.prepare("INSERT INTO incomes (month, description, kind, amount, expected, received) VALUES ('2026-12', 'Salário PJ', 'Salário PJ', 8150, '2026-12-15', 0)").run().lastInsertRowid);
  const get = () => db.prepare('SELECT * FROM incomes WHERE id = ?').get(inc);
  const count = () => db.prepare('SELECT COUNT(*) n FROM transactions').get().n;

  // Marked by hand before the statement: nothing goes to the Extrato, it waits for the bank.
  let before = get();
  db.prepare('UPDATE incomes SET received = 1 WHERE id = ?').run(inc);
  assert.equal(syncIncome(db, before, get()), 'aguardando');
  assert.equal(count(), 0);

  // The statement arrives: one line (the bank's), linked to the income that was marked.
  const r = commit(db, { kind: 'account', account: 'Nubank', format: 'ofx', items: [line('2026-12-12', 'Transferência recebida - EMPRESA', 8150, 'entrada', 'Salário PJ', { extId: 'b1' })] });
  assert.equal(r.receivedIncomes.length, 1);
  assert.equal(count(), 1);
  assert.equal(get().received, 1);
  assert.equal(db.prepare('SELECT ext_id FROM transactions WHERE id = ?').get(get().tx_id).ext_id, 'b1');
  // Undoing the import: it was marked by hand, so it stays marked, waiting again.
  undoImport(db, r.importId);
  assert.deepEqual({ received: get().received, tx_id: get().tx_id }, { received: 1, tx_id: null });

  // Unmarked, the statement marks it by itself; undoing the import reopens it.
  before = get();
  db.prepare('UPDATE incomes SET received = 0 WHERE id = ?').run(inc);
  assert.equal(syncIncome(db, before, get()), null);
  const r2 = commit(db, { kind: 'account', account: 'Nubank', format: 'ofx', items: [line('2026-12-12', 'Transferência recebida - EMPRESA', 8150, 'entrada', 'Salário PJ', { extId: 'b1' })] });
  assert.equal(get().received, 1);
  undoImport(db, r2.importId);
  assert.equal(get().received, 0);

  // A bill whose payment is already in the statement is linked, not added twice.
  const bill = db.prepare("SELECT * FROM bills WHERE description = 'Contabilidade 2'").get();
  db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES ('2026-12-04', 'Pix contabilidade', -320, 'saida', 'Contabilidade')").run();
  db.prepare('UPDATE bills SET paid = 1 WHERE id = ?').run(bill.id);
  assert.equal(syncBill(db, bill, db.prepare('SELECT * FROM bills WHERE id = ?').get(bill.id)), 'ligado');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM transactions WHERE type = 'saida'").get().n, 1);
  // Unmarking a bill linked to a bank line keeps the bank line.
  const b2 = db.prepare('SELECT * FROM bills WHERE id = ?').get(bill.id);
  db.prepare('UPDATE bills SET paid = 0 WHERE id = ?').run(bill.id);
  assert.equal(syncBill(db, b2, db.prepare('SELECT * FROM bills WHERE id = ?').get(bill.id)), 'desligado');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM transactions WHERE type = 'saida'").get().n, 1);

  // Benefit card income never enters the account.
  const va = db.prepare("INSERT INTO incomes (month, description, kind, amount, received) VALUES ('2026-12', 'Vale alimentação', 'Alimentação', 682, 1)").run();
  assert.equal(syncIncome(db, { received: 0 }, db.prepare('SELECT * FROM incomes WHERE id = ?').get(va.lastInsertRowid)), null);
  assert.equal(count(), 1);
});

test('a salary that came with a different value is still that salary; two parts go to the right one', () => {
  const db = openDb(':memory:');
  const ins = db.prepare("INSERT INTO incomes (id, month, description, kind, amount, expected, received) VALUES (?, '2026-12', ?, ?, ?, ?, 0)");
  ins.run(1, 'Salário PJ', 'Salário PJ', 8150, '2026-12-15');
  ins.run(2, 'Salário CLT – 1ª parte', 'Salário CLT', 3000, '2026-12-15');
  ins.run(3, 'Salário CLT – 2ª parte', 'Salário CLT', 2960, '2026-12-30');
  ins.run(4, '13º salário (CLT)', 'Salário CLT', 0, '2026-12-20'); // value still unknown: never guessed
  const r = commit(db, { kind: 'account', account: 'Nubank', format: 'csv', items: [
    line('2026-12-13', 'Transferência Recebida - SANTOS DEVELOPERS', 6150, 'entrada', 'Salário PJ'),
    line('2026-12-15', 'Transferência recebida pelo Pix - minha conta BTG', 3012.4, 'entrada', 'Salário CLT'),
    line('2026-12-29', 'Transferência recebida pelo Pix - minha conta BTG', 2960, 'entrada', 'Salário CLT'),
    line('2026-12-20', 'Pix recebido - Fulano', 50, 'entrada', 'Outros recebimentos'),
  ] });
  const linked = Object.fromEntries(db.prepare('SELECT i.id, t.amount FROM incomes i LEFT JOIN transactions t ON t.id = i.tx_id').all().map((x) => [x.id, x.amount]));
  assert.deepEqual(linked, { 1: 6150, 2: 3012.4, 3: 2960, 4: null });
  assert.equal(r.receivedIncomes.length, 3);
  // The expectation is kept; what came in is the bank line.
  assert.equal(db.prepare('SELECT amount FROM incomes WHERE id = 1').get().amount, 8150);
  // Money between my own accounts or in the wrong direction never marks anything.
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions').get().n, 4);
});

test('linking by hand, and the lines old versions wrote from Contas', async () => {
  const { candidatesFor, linkByHand, dropProvisional } = await import('../server/features.js');
  const db = openDb(':memory:');
  db.prepare("INSERT INTO bills (id, month, description, category, amount, paid) VALUES (1, '2026-12', 'Aluguel', 'Apartamento', 1500, 0)").run();
  const ins = db.prepare("INSERT INTO transactions (date, description, amount, type, category, origin) VALUES (?, ?, ?, ?, ?, ?)");
  const pix = Number(ins.run('2026-12-05', 'Pix enviado - Maria', -1450, 'saida', 'Pix e outros', null).lastInsertRowid);
  ins.run('2026-12-06', 'Mercado', -80, 'saida', 'Alimentação', null);
  const c = candidatesFor(db, 'bill', db.prepare('SELECT * FROM bills WHERE id = 1').get());
  assert.equal(c[0].id, pix); // closest value first, even without a name match
  assert.equal(c[0].sugerido, false);
  linkByHand(db, 'bill', 1, pix);
  assert.deepEqual({ ...db.prepare('SELECT paid, tx_id, amount FROM bills WHERE id = 1').get() }, { paid: 1, tx_id: pix, amount: 1500 });
  db.prepare("INSERT INTO bills (id, month, description, amount, paid) VALUES (2, '2026-12', 'Outra', 1450, 0)").run();
  assert.throws(() => linkByHand(db, 'bill', 2, pix), /já está ligado/);

  // An old "previsto" line: removed, the income stays received and finds the bank line.
  const prev = Number(ins.run('2026-12-15', 'Salário CLT', 3000, 'entrada', 'Salário CLT', 'previsto').lastInsertRowid);
  const bank = Number(ins.run('2026-12-15', 'Pix recebido - BTG', 3012.4, 'entrada', 'Salário CLT', null).lastInsertRowid);
  db.prepare("INSERT INTO incomes (id, month, description, kind, amount, received, tx_id) VALUES (1, '2026-12', 'Salário CLT', 'Salário CLT', 3000, 1, ?)").run(prev);
  assert.deepEqual(dropProvisional(db), { removed: 1, linked: 1 });
  assert.deepEqual({ ...db.prepare('SELECT received, tx_id FROM incomes WHERE id = 1').get() }, { received: 1, tx_id: bank });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM transactions WHERE origin = 'previsto'").get().n, 0);
});

test('a bill is only paid by a line with the same value to the cent', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO bills (month, description, category, amount, due, paid) VALUES ('2026-12', 'Celular (TIM)', 'Contas fixas', 85, '2026-12-09', 0)").run();
  const ins = db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES (?, ?, ?, 'saida', ?)");
  const ifood = Number(ins.run('2026-12-06', 'Compra no débito via NuPay - iFood', -84.95, 'Alimentação').lastInsertRowid);
  assert.equal(matchBills(db, [ifood]).length, 0);
  const tim = Number(ins.run('2026-12-08', 'Pagamento de boleto - TIM', -85, 'Celular').lastInsertRowid);
  assert.deepEqual(matchBills(db, [tim]).map((b) => b.description), ['Celular (TIM)']);
});

import { backup, restore } from '../server/api.js';

test('restoring a backup keeps the links between Contas and Extrato', () => {
  const db = openDb(':memory:');
  const t = Number(db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES ('2026-12-05', 'Pix', -320, 'saida', 'Contabilidade')").run().lastInsertRowid);
  db.prepare("INSERT INTO incomes (id, month, description, amount, received) VALUES (7, '2026-12', 'Salário', 3000, 1)").run();
  db.prepare("INSERT INTO bills (id, month, description, amount, paid) VALUES (9, '2026-12', 'Contabilidade', 320, 1)").run();
  syncIncome(db, { received: 0 }, db.prepare('SELECT * FROM incomes WHERE id = 7').get());
  syncBill(db, { paid: 0 }, db.prepare('SELECT * FROM bills WHERE id = 9').get());
  assert.equal(db.prepare('SELECT tx_id FROM bills WHERE id = 9').get().tx_id, t);
  const before = backup(db);
  const db2 = openDb(':memory:');
  restore(db2, JSON.parse(JSON.stringify(before)));
  const after = backup(db2);
  for (const k of ['transactions', 'bills', 'incomes']) {
    const strip = (rows) => rows.map(({ created_at, updated_at, ...r }) => r);
    assert.deepEqual(strip(after[k]), strip(before[k]));
  }
});

test('bill names: the bank line with the same name pays the bill even with a different value', async () => {
  const { namesMatch } = await import('../server/features.js');
  assert.ok(namesMatch('Faculdade (Cruzeiro do Sul)', 'Transferência enviada pelo Pix - CRUZEIRO DO SUL EDUCACIONAL'));
  assert.ok(namesMatch('Celular (TIM)', 'Transferência enviada pelo Pix - TIM S A - 02.421.421/0001-11'));
  assert.ok(namesMatch('Contabilidade 2', 'Pix enviado – SOCIAL CONTABILIDADE SS'));
  assert.ok(!namesMatch('Celular (TIM)', 'Compra no débito - ESTIMATIVA LTDA'));
  assert.ok(!namesMatch('Cartão Nubank', 'Pagamento de boleto - CONTA DE LUZ'));

  // Marked as paid in Contas, then the statement arrives with a discount: one line, the bank's.
  // (Weeks later too: the bill waits for its line however long the statement takes.)
  const db = openDb(':memory:');
  db.prepare("INSERT INTO bills (id, month, description, category, amount, paid) VALUES (1, '2026-12', 'Faculdade (Cruzeiro do Sul)', 'Educação', 154.05, 0)").run();
  db.prepare('UPDATE bills SET paid = 1 WHERE id = 1').run();
  syncBill(db, { paid: 0 }, db.prepare('SELECT * FROM bills WHERE id = 1').get());
  commit(db, { kind: 'account', account: 'Nubank', format: 'csv', items: [
    line('2026-12-06', 'Transferência enviada pelo Pix - CRUZEIRO DO SUL EDUCACIONAL', -135.93, 'saida', 'Educação'),
  ] });
  const rows = db.prepare("SELECT amount, origin FROM transactions WHERE date LIKE '2026-12%'").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ amount: -135.93, origin: null }]);
  assert.equal(db.prepare('SELECT amount FROM bills WHERE id = 1').get().amount, 135.93);

  // The bank line is already there when the bill is marked as paid: it is linked, nothing is added.
  db.prepare("INSERT INTO bills (id, month, description, category, amount, paid) VALUES (2, '2026-12', 'Celular (TIM)', 'Contas fixas', 85, 0)").run();
  const tim = Number(db.prepare("INSERT INTO transactions (date, description, amount, type, category) VALUES ('2026-12-14', 'Transferência enviada pelo Pix - TIM S A', -84.99, 'saida', 'Celular')").run().lastInsertRowid);
  db.prepare('UPDATE bills SET paid = 1 WHERE id = 2').run();
  assert.equal(syncBill(db, { paid: 0 }, db.prepare('SELECT * FROM bills WHERE id = 2').get()), 'ligado');
  assert.deepEqual({ ...db.prepare('SELECT tx_id, amount FROM bills WHERE id = 2').get() }, { tx_id: tim, amount: 84.99 });
});

import { overview } from '../server/api.js';

test('overview keeps what went into the caixinhas apart from what came out, and neither is income or spending', () => {
  const db = openDb(':memory:');
  const ins = db.prepare('INSERT INTO transactions (date, description, amount, type, category) VALUES (?, ?, ?, ?, ?)');
  ins.run('2026-12-01', 'Salário', 5000, 'entrada', 'Salário PJ');
  ins.run('2026-12-02', 'Mercado', -200, 'saida', 'Alimentação');
  ins.run('2026-12-03', 'Aplicação RDB', -1000, 'investimento', 'Caixinhas');
  ins.run('2026-12-04', 'Resgate RDB', 1300.5, 'investimento', 'Caixinhas');
  ins.run('2027-01-01', 'Aplicação RDB', -70, 'investimento', 'Caixinhas'); // another month
  const { entrou, gastou, caixinhas, caixinhasEntrou, caixinhasSaiu } = overview(db, '2026-12').mes;
  assert.deepEqual({ entrou, gastou, caixinhas, caixinhasEntrou, caixinhasSaiu },
    { entrou: 5000, gastou: 200, caixinhas: -300.5, caixinhasEntrou: 1000, caixinhasSaiu: 1300.5 });
});

test('the end of month balance is accounts + to receive - to pay, without caixinhas or meal benefit', () => {
  const db = openDb(':memory:');
  db.exec(`INSERT INTO assets (name, kind, value) VALUES ('Conta A', 'Conta', 100), ('Conta B', 'Conta', 50), ('Moto', 'Bem', 9000);
    INSERT INTO goals (name, current) VALUES ('Reserva', 5000);
    INSERT INTO bills (month, description, amount, paid) VALUES ('2027-01', 'Luz', 30, 0), ('2027-01', 'Celular', 20, 1), ('2027-02', 'Luz', 30, 0);
    INSERT INTO incomes (month, description, kind, amount, received) VALUES ('2027-01', 'Salário', 'Salário CLT', 1000, 0), ('2027-01', 'VR', 'Alimentação', 700, 0), ('2027-01', 'Extra', 'Outros', 60, 1);`);
  const o = overview(db, '2027-01');
  assert.equal(o.agora.naConta, 150);
  assert.deepEqual(o.previsao, { faltaPagar: 30, aReceber: 1000, fimDoMes: 1120 });
});
