// Assistant: checks, proposals, undo and the Claude loop with a fake client (made-up data, no API calls).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getSetting } from '../server/db.js';
import { findDuplicates, findProblems } from '../server/assistant/checks.js';
import { buildProposal, applyProposal } from '../server/assistant/changes.js';
import { undoBatch } from '../server/assistant/undo.js';
import { readOnlyQuery, sendMessage, conversationView, runTool } from '../server/assistant/index.js';

function setup() {
  const db = openDb(':memory:');
  const t = db.prepare('INSERT INTO transactions (id, date, description, amount, type, category, account, ext_id, import_id, origin, goal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  t.run(1, '2026-12-05', 'Mercado Pão de Açúcar', -230.4, 'saida', 'Alimentação', 'Nubank', 'a1', 1, null, null);
  t.run(2, '2026-12-05', 'MERCADO PAO DE ACUCAR', -230.4, 'saida', 'Alimentação', 'Nubank', 'b7', 2, null, null);
  t.run(3, '2026-12-10', 'Conta de luz', -180, 'saida', 'Moradia', 'Nubank', null, null, 'previsto', null);
  t.run(4, '2026-12-11', 'Pagamento Enel', -180, 'saida', 'Moradia', 'Nubank', 'c3', 3, null, null);
  t.run(5, '2026-12-12', 'Café', -8, 'saida', 'Alimentação', 'Nubank', 'd1', 4, null, null);
  t.run(6, '2026-12-12', 'Café', -8, 'saida', 'Alimentação', 'Nubank', 'd2', 4, null, null); // same file: two real coffees
  t.run(7, '2026-12-01', 'Aplicação caixinha', -500, 'investimento', 'Caixinhas', 'Nubank', 'e1', 5, null, 1);
  db.prepare("INSERT INTO goals (id, name, current, target) VALUES (1, 'Reserva', 1500, 20000)").run();
  db.prepare("INSERT INTO bills (id, month, description, category, amount, due, paid, tx_id) VALUES (1, '2026-12', 'Luz', 'Contas fixas', 180, '2026-12-10', 1, 3)").run();
  const c = db.prepare('INSERT INTO card_items (card, invoice, date, description, amount, category) VALUES (?, ?, ?, ?, ?, ?)');
  c.run('Nubank', '2026-11', '2026-10-20', 'Loja X 1/3', 100, 'Compras');
  c.run('Nubank', '2026-12', '2026-10-20', 'Loja X 2/3', 100, 'Compras');
  c.run('Nubank', '2026-12', '2026-10-20', 'Loja X 3/3', 100, 'Compras'); // should be in 2027-01
  db.prepare("INSERT INTO settings (key, value) VALUES ('anthropic_key', '\"sk-ant-segredo\"')").run();
  return db;
}

test('finds duplicates, keeps two real purchases from the same file apart', () => {
  const db = setup();
  const d = findDuplicates(db, { from: '2026-11-01', to: '2026-12-31' });
  const pairs = d.filter((x) => x.tabela === 'transactions').map((x) => x.itens.map((i) => i.id).join('-'));
  assert.ok(pairs.includes('1-2'));
  assert.ok(pairs.includes('3-4'));
  assert.ok(!pairs.includes('5-6'));
  assert.equal(d.find((x) => x.itens[0].id === 3).chance, 'alta');
});

test('finds an installment in the wrong bill', () => {
  const db = setup();
  const p = findProblems(db);
  assert.ok(p.some((x) => x.tipo === 'parcela_fora_do_mes'));
});

test('finds a transfer between own accounts typed as spending, and a card purchase in the statement', () => {
  const db = setup();
  const t = db.prepare('INSERT INTO transactions (date, description, amount, type, category, account) VALUES (?, ?, ?, ?, ?, ?)');
  t.run('2026-12-08', 'Pix enviado Ygor Teste', -1000, 'saida', 'Pix e outros', 'Nubank');
  t.run('2026-12-08', 'Pix recebido Ygor Teste', 1000, 'entrada', 'Outros recebimentos', 'Caixa');
  t.run('2026-11-02', 'Amazon Marketplace', -89.9, 'saida', 'Compras', 'Nubank');
  db.prepare("INSERT INTO card_items (card, invoice, date, description, amount, category) VALUES ('Nubank', '2026-12', '2026-11-02', 'Amazon Marketplace', 89.9, 'Compras')").run();
  const p = findProblems(db);
  assert.ok(p.some((x) => x.tipo === 'transferencia_entre_contas'));
  assert.ok(p.some((x) => x.tipo === 'compra_do_cartao_no_extrato'));
});

test('finds caixinha round trips and caixinha lines typed as spending', () => {
  const db = setup();
  const t = db.prepare('INSERT INTO transactions (date, description, amount, type, category, account, goal_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
  t.run('2026-12-03', 'Aplicação RDB', -200, 'investimento', 'Caixinhas', 'Nubank', 1);
  t.run('2026-12-04', 'Resgate RDB', 200, 'investimento', 'Caixinhas', 'Nubank', 1);
  t.run('2026-12-06', 'Aplicação RDB', -50, 'saida', 'Outros gastos', 'Nubank', null);
  const p = findProblems(db);
  assert.ok(p.some((x) => x.tipo === 'caixinha_vai_e_volta'));
  assert.ok(p.find((x) => x.tipo === 'caixinha_como_gasto').ids.length === 1);
});

test('read-only query: answers SELECT, refuses writes and private tables', () => {
  const db = setup();
  assert.equal(readOnlyQuery(db, 'SELECT COUNT(*) n FROM transactions').linhas[0].n, 7);
  assert.throws(() => readOnlyQuery(db, 'DELETE FROM transactions'));
  assert.throws(() => readOnlyQuery(db, 'SELECT * FROM settings'));
  assert.throws(() => readOnlyQuery(db, 'WITH x AS (SELECT 1) DELETE FROM transactions'));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions').get().n, 7);
});

test('invalid changes come back as errors', () => {
  const db = setup();
  const { ok, erros } = buildProposal(db, [
    { acao: 'apagar', tabela: 'transactions', id: 99, motivo: 'x' },
    { acao: 'editar', tabela: 'transactions', id: 1, campos: { date: '05/12/2026' }, motivo: 'x' },
    { acao: 'editar', tabela: 'settings', id: 1, campos: {}, motivo: 'x' },
    { acao: 'editar', tabela: 'card_items', id: 3, campos: { invoice: '2027-01' }, motivo: 'parcela 3/3 vai em janeiro' },
  ]);
  assert.equal(ok.length, 1);
  assert.equal(erros.length, 3);
});

function propose(db, mudancas) {
  return runTool(db, null, { id: 'tu1', name: 'propor_mudancas', input: { resumo: 'Teste', mudancas } });
}

test('apply and undo: deleting a duplicate, the provisional line, moving an installment, editing a caixinha line', () => {
  const db = setup();
  const r = propose(db, [
    { acao: 'apagar', tabela: 'transactions', id: 2, motivo: 'duplicata do 1' },
    { acao: 'apagar', tabela: 'transactions', id: 3, motivo: 'previsto; o banco trouxe o 4' },
    { acao: 'editar', tabela: 'card_items', id: 3, campos: { invoice: '2027-01' }, motivo: 'parcela 3/3 vai em janeiro' },
    { acao: 'editar', tabela: 'transactions', id: 7, campos: { amount: -300 }, motivo: 'valor certo' },
  ]);
  assert.ok(r.proposalId);
  const out = applyProposal(db, r.proposalId);
  assert.ok(out.resultados.every((x) => x.ok), JSON.stringify(out.resultados));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions').get().n, 5);
  assert.equal(db.prepare('SELECT paid FROM bills WHERE id = 1').get().paid, 0); // its line was deleted
  assert.equal(db.prepare('SELECT invoice FROM card_items WHERE id = 3').get().invoice, '2027-01');
  assert.equal(db.prepare('SELECT current FROM goals WHERE id = 1').get().current, 1300); // caixinha follows the edit

  undoBatch(db, out.batchId);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions').get().n, 7);
  assert.deepEqual({ ...db.prepare('SELECT paid, tx_id FROM bills WHERE id = 1').get() }, { paid: 1, tx_id: 3 });
  assert.equal(db.prepare('SELECT invoice FROM card_items WHERE id = 3').get().invoice, '2026-12');
  assert.equal(db.prepare('SELECT current FROM goals WHERE id = 1').get().current, 1500);
  assert.equal(db.prepare('SELECT description FROM transactions WHERE id = 2').get().description, 'MERCADO PAO DE ACUCAR');
  assert.throws(() => undoBatch(db, out.batchId), /já foi desfeita/);
});

test('apply skips an item that changed after the suggestion, applies the rest', () => {
  const db = setup();
  const r = propose(db, [
    { acao: 'editar', tabela: 'transactions', id: 1, campos: { category: 'Compras' }, motivo: 'x' },
    { acao: 'apagar', tabela: 'transactions', id: 2, motivo: 'x' },
  ]);
  db.prepare("UPDATE transactions SET description = 'Mudou' WHERE id = 1").run();
  const out = applyProposal(db, r.proposalId);
  assert.equal(out.resultados[0].ok, false);
  assert.equal(out.resultados[1].ok, true);
  assert.equal(db.prepare('SELECT category FROM transactions WHERE id = 1').get().category, 'Alimentação');
});

test('conversation loop with a fake Claude: tools run, a proposal is stored, cost is counted', async () => {
  const db = setup();
  const replies = [
    { stop_reason: 'tool_use', content: [{ type: 'text', text: 'Vou olhar.' }, { type: 'tool_use', id: 't1', name: 'procurar_duplicatas', input: { de: '2026-11-01' } }] },
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't2', name: 'propor_mudancas', input: { resumo: 'Apagar a duplicata do mercado', mudancas: [{ acao: 'apagar', tabela: 'transactions', id: 2, motivo: 'mesma compra do id 1' }] } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Preparei a sugestão para você aplicar.' }] },
  ];
  const seen = [];
  const client = { beta: { messages: { stream: (params) => { seen.push(params); const m = replies.shift(); return { finalMessage: async () => ({ ...m, usage: { input_tokens: 1000, output_tokens: 100 } }) }; } } } };
  const { convId, done } = sendMessage(db, { text: 'tem compra duplicada no mercado' }, { client });
  await done;
  assert.equal(seen.length, 3);
  assert.equal(seen[0].model, 'claude-opus-5-5');
  assert.ok(!JSON.stringify(seen[0]).includes('sk-ant-segredo'));
  const v = conversationView(db, convId);
  assert.deepEqual(v.items.map((i) => i.kind), ['user', 'claude', 'proposta', 'claude']);
  assert.equal(v.items[2].proposta.changes[0].id, 2);
  assert.equal(v.running, null);
  assert.ok(getSetting(db, 'assistente_gasto')[Object.keys(getSetting(db, 'assistente_gasto'))[0]] > 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions').get().n, 7); // nothing applied by Claude
});
