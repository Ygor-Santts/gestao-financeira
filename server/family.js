// Ajuda à família: how much went to each person. What counts is the category "Família", so changing the
// category of a line in the Extrato is all it takes to add or remove someone. No name lives in the code.
const CATEGORY = 'Família';
const LABEL = /^(transfer|pix |boleto|compra|pagamento|reembolso|nubank$|santander$|caixa$|d[eé]bito$|cr[eé]dito$)/i;
const SMALL = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);
const round2 = (n) => Math.round((n || 0) * 100) / 100;
const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// "Pix enviado – FULANO DE TAL", "Transferência enviada pelo Pix - Fulano de Tal - •••.000.000-•• - BANCO" → Fulano de Tal
export function personName(description) {
  const parts = String(description || '').split(/\s+[-–]\s+/).filter(Boolean);
  const raw = parts.find((p, i) => i === parts.length - 1 || !LABEL.test(p)) || '';
  return raw.replace(/[\d.•/-]{4,}/g, ' ').trim().split(/\s+/).map((w, i) => {
    const low = w.toLowerCase();
    return i && SMALL.has(low) ? low : low.charAt(0).toUpperCase() + low.slice(1);
  }).join(' ');
}

// Something bought for the family (from a shop, not sent to a person): the note says what it was, e.g. "Televisão".
const SHOP = /^(boleto|compra)\b|marketplace|\b(ltda|eireli|s\.?\/?a)\b/i;
const who = (t) => (t.note && SHOP.test(t.description) ? t.note.trim() : personName(t.description));

// Banks shorten middle names ("F" for "Ferreira"): first, second and last names tell who it is.
function personKey(name) {
  const w = plain(name).split(' ').filter((x) => x && !SMALL.has(x));
  return [w[0], w[1], w.at(-1)].join(' ');
}

export function familyReport(db, year) {
  const sent = db.prepare("SELECT * FROM transactions WHERE category = ? AND type = 'saida' ORDER BY date, id").all(CATEGORY)
    .map((t) => ({ ...t, name: who(t) }));
  const keys = new Set(sent.map((t) => personKey(t.name)));
  // Money the same people sent back, whatever its category. It is shown apart and never lowers what went out.
  const back = db.prepare("SELECT * FROM transactions WHERE amount > 0 AND type IN ('entrada', 'saida') AND category <> ? ORDER BY date, id").all(CATEGORY)
    .map((t) => ({ ...t, name: who(t) })).filter((t) => keys.has(personKey(t.name)));
  const years = [...new Set(sent.map((t) => t.date.slice(0, 4)))].sort();
  const y = /^\d{4}$/.test(year || '') ? year : years.at(-1) || null;
  const people = new Map(), months = new Map();
  for (const t of [...sent, ...back].filter((x) => x.date.slice(0, 4) === y)) {
    const k = personKey(t.name), out = t.category === CATEGORY;
    const p = people.get(k) || { nome: t.name, foi: 0, voltou: 0, vezes: 0, lancamentos: [] };
    if (t.name.length > p.nome.length) p.nome = t.name;
    if (out) {
      p.foi -= t.amount;
      if (t.amount < 0) p.vezes++;
      months.set(t.date.slice(0, 7), (months.get(t.date.slice(0, 7)) || 0) - t.amount);
    } else p.voltou += t.amount;
    p.lancamentos.push({ date: t.date, amount: t.amount, account: t.account });
    people.set(k, p);
  }
  const pessoas = [...people.values()].map((p) => ({ ...p, foi: round2(p.foi), voltou: round2(p.voltou), lancamentos: p.lancamentos.sort((a, b) => b.date.localeCompare(a.date)) }))
    .sort((a, b) => b.foi - a.foi);
  const sum = (k) => round2(pessoas.reduce((s, p) => s + p[k], 0));
  return { year: y, years, foi: sum('foi'), voltou: sum('voltou'), pessoas, meses: [...months].sort().map(([month, total]) => ({ month, total: round2(total) })) };
}
