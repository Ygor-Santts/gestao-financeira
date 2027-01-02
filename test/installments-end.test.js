// Installments registered ahead stop at the last one when the next months are created (made-up data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createMonth } from '../server/features.js';

const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08'];

function setup() {
  const db = openDb(':memory:');
  const add = (month, description, amount) => db.prepare('INSERT INTO bills (month, description, amount, due) VALUES (?, ?, ?, ?)').run(month, description, amount, `${month}-10`);
  const names = (month) => db.prepare('SELECT description FROM bills WHERE month = ? ORDER BY description').all(month).map((b) => b.description);
  const run = () => MONTHS.slice(1).forEach((to, i) => createMonth(db, MONTHS[i], to));
  return { add, names, run };
}

test('a bill registered until its last month is not copied after it', () => {
  const { add, names, run } = setup();
  add('2026-01', 'Internet', 100);
  for (const m of MONTHS.slice(0, 6)) add(m, 'Entrada do imóvel', 500);
  run();
  for (const m of MONTHS.slice(0, 6)) assert.deepEqual(names(m), ['Entrada do imóvel', 'Internet']);
  assert.deepEqual(names('2026-07'), ['Internet']);
  assert.deepEqual(names('2026-08'), ['Internet']);
});

test('a fixed bill added one month early keeps being copied', () => {
  const { add, names, run } = setup();
  add('2026-01', 'Internet', 100);
  add('2026-02', 'Internet', 110);
  add('2026-03', 'Internet', 110);
  run();
  for (const m of MONTHS) assert.deepEqual(names(m), ['Internet']);
});
