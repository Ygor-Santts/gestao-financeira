// Ajuda à família (made-up names).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { familyReport, personName } from '../server/family.js';

test('names come out of each bank format', () => {
  for (const d of ['Pix enviado – FULANO DE TAL SILVA', 'Santander – Pix enviado – Fulano de Tal Silva', 'Pix enviado – FULANO DE TAL SILVA 12345678901',
    'Transferência enviada pelo Pix - Fulano de Tal Silva - •••.123.456-•• - BANCO X (0001) Agência: 1 Conta: 2']) assert.equal(personName(d), 'Fulano de Tal Silva');
});

test('adds up by person and month; what came back is shown apart', () => {
  const db = openDb(':memory:');
  const ins = db.prepare('INSERT INTO transactions (date, description, amount, type, category) VALUES (?, ?, ?, ?, ?)');
  ins.run('2026-01-05', 'Pix enviado – FULANO ALVES PEREIRA COSTA', -100, 'saida', 'Família');
  ins.run('2026-02-05', 'Pix enviado – Fulano Alves Pereira Costa', -50.5, 'saida', 'Família');
  ins.run('2026-02-06', 'Pix enviado – Beltrana Alves Costa', -30, 'saida', 'Família');
  ins.run('2026-02-07', 'Pix recebido – FULANO ALVES P COSTA', 40, 'entrada', 'Outros recebimentos');
  ins.run('2026-02-08', 'Pix enviado – Fulano Souza', -9, 'saida', 'Pix e outros'); // same first name, someone else
  ins.run('2026-02-09', 'Pix recebido – Fulano Souza', 9, 'entrada', 'Outros recebimentos');
  const r = familyReport(db);
  assert.deepEqual([r.year, r.foi, r.voltou], ['2026', 180.5, 40]);
  assert.deepEqual(r.pessoas.map((p) => [p.nome, p.foi, p.voltou, p.vezes]), [['Fulano Alves Pereira Costa', 150.5, 40, 2], ['Beltrana Alves Costa', 30, 0, 1]]);
  assert.deepEqual(r.pessoas[0].lancamentos.map((t) => t.date), ['2026-02-07', '2026-02-05', '2026-01-05']);
  assert.deepEqual(r.meses, [{ month: '2026-01', total: 100 }, { month: '2026-02', total: 80.5 }]);
  assert.deepEqual(familyReport(openDb(':memory:')).pessoas, []);
});

test('a purchase for the family shows up by its note, apart from the people', () => {
  const db = openDb(':memory:');
  const ins = db.prepare("INSERT INTO transactions (date, description, amount, type, category, note) VALUES (?, ?, ?, 'saida', 'Família', ?)");
  ins.run('2026-03-01', 'Boleto – LOJA DE EXEMPLO LTDA', -900, 'Geladeira');
  ins.run('2026-03-02', 'Pix enviado – PIX Marketplace', -700, 'Televisão');
  ins.run('2026-03-03', 'Pix enviado – Fulano Alves Costa', -50, 'Aniversário');
  ins.run('2026-03-04', 'Pix enviado – Fulano Alves Costa', -20, null);
  assert.deepEqual(familyReport(db).pessoas.map((p) => [p.nome, p.foi]), [['Geladeira', 900], ['Televisão', 700], ['Fulano Alves Costa', 70]]);
});
