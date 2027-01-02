// The forecast of Minha reserva, kept apart from the screen so it can be tested.
import { addMonths } from './util.js';

// Month by month until the goal. r: answer of /api/reserve; mais: extra saved per month, from next month on.
// Returns { meses: [{ month, guardar, saldo }], pronta: 'YYYY-MM' | null }.
export function prever(r, mais = 0) {
  if (r.total >= r.meta) return { meses: [], pronta: r.month };
  const atual = r.metas.at(-1);
  const meses = [];
  let saldo = atual.inicio;
  for (let i = 0, month = r.month; i < 120 && saldo < r.meta; i++, month = addMonths(month, 1)) {
    const guardar = i === 0 ? atual.guardar : (r.proximos[month] ?? r.conta.guardar) + mais;
    if (i > 6 && guardar <= 0) break;
    saldo = saldo * (1 + r.rendimento) + guardar;
    meses.push({ month, guardar, saldo });
  }
  return { meses, pronta: saldo >= r.meta ? meses.at(-1).month : null };
}

// Today's money after some years, with a real yearly yield (above inflation).
export function futuro(porMes, anos, taxa) {
  const m = (1 + taxa) ** (1 / 12) - 1;
  return porMes * (((1 + m) ** (12 * anos) - 1) / m);
}
