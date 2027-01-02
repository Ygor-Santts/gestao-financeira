// Calendário: what leaves and comes in on each day of the month.
// Past days come from the Extrato; what is still to come, from the open items of Contas.
import { api } from '../api.js';
import { h, fill, money, monthSwitcher, monthName, dayLabel, shortDate, today, ICON } from '../util.js';
import { editTransaction } from './extrato.js';
import { editBill, editIncome } from './contas.js';

const WEEK = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const int = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
// A cell is about 44 px wide on a phone: no cents there, and "11mil" from ten thousand on.
const short = (v) => (v >= 9999.5 ? `${int.format(v / 1000)}mil` : v < 1 ? '<1' : int.format(v));
const minus = (v) => `− ${money(v)}`;
const plus = (v) => `+ ${money(v)}`;

let picked = ''; // the chosen day survives a save and coming back to the screen

// Totals of each day. saiu: net spending already in the bank (a refund lowers it); sai/entra also count what is to come.
function byDay(itens) {
  const days = new Map();
  for (const x of itens) {
    const d = days.get(x.date) || { itens: [], saiu: 0, saida: 0, entra: 0, aberta: false };
    d.itens.push(x);
    if (x.type === 'saida') {
      d.saida -= x.amount;
      if (x.kind === 'tx') d.saiu -= x.amount; else d.aberta = true;
    } else d.entra += x.amount;
    days.set(x.date, d);
  }
  for (const d of days.values()) {
    for (const k of ['saiu', 'saida', 'entra']) d[k] = Math.round(d[k] * 100) / 100;
    d.sai = Math.max(0, d.saida);
    if (d.saida < 0) d.entra = Math.round((d.entra - d.saida) * 100) / 100; // only refunds that day
  }
  return days;
}

function firstPick(days, month, now) {
  const keys = [...days.keys()].sort();
  if (month === now.slice(0, 7)) return keys.find((k) => k >= now) || keys.at(-1) || '';
  return keys.reduce((best, k) => (!best || days.get(k).sai > days.get(best).sai ? k : best), '');
}

function itemRow(x, month, now, go) {
  const r = x.row, done = () => go();
  const late = x.kind !== 'tx' && x.date && x.date < now;
  const state = x.kind === 'tx' ? (x.type === 'saida' && x.amount > 0 ? 'estorno' : null)
    : x.kind === 'bill' ? (late ? 'atrasada' : 'a pagar') : late ? 'devia ter entrado' : 'a receber';
  const open = () => (x.kind === 'tx' ? editTransaction(r, done) : x.kind === 'bill' ? editBill(r, month, done, go) : editIncome(r, month, done, go));
  const undefinedValue = x.kind !== 'tx' && !r.amount;
  const label = r.bill_desc || r.income_desc || r.description;
  return h('li', {}, h('button', { class: `tx ${x.amount > 0 ? 'in' : 'out'}`, onclick: open },
    h('span', { class: 'tx-mark', 'aria-hidden': 'true' }),
    h('span', { class: 'tx-main' },
      h('span', { class: 'tx-desc' }, label),
      h('span', { class: 'tx-sub' }, [r.category || r.kind, r.account].filter(Boolean).map((t) => h('span', {}, t)),
        state ? h('span', { class: late ? 'warn' : '' }, state) : null)),
    h('span', { class: 'tx-amt num' }, undefinedValue ? h('small', {}, 'valor a definir') : x.amount > 0 ? plus(x.amount) : minus(-x.amount))));
}

export async function calendarioView(root, state, go) {
  const month = state.month, now = today();
  const c = await api.get(`calendar?month=${month}`);
  const days = byDay(c.itens);
  if (!picked.startsWith(month) || !days.has(picked)) picked = firstPick(days, month, now);
  const top = [...days].reduce((best, [k, d]) => (d.sai > (best?.[1].sai || 0) ? [k, d] : best), null);
  const max = top?.[1].sai || 1;
  const [y, m] = month.split('-').map(Number);
  const count = new Date(y, m, 0).getDate(), lead = new Date(y, m - 1, 1).getDay();

  const detail = h('section', { class: 'block', 'aria-live': 'polite' });
  const showDay = () => {
    const d = days.get(picked);
    if (!d) { fill(detail, h('p', { class: 'muted' }, `Nada com dia marcado em ${monthName(month)}.`)); return; }
    const outs = d.itens.filter((x) => x.type === 'saida').length;
    fill(detail,
      h('h2', {}, picked === now ? `Hoje, ${shortDate(picked)}` : dayLabel(picked)),
      h('div', { class: 'day' }, h('ul', {}, [...d.itens].sort((a, b) => a.amount - b.amount).map((x) => itemRow(x, month, now, go)))),
      d.sai > 0 && outs > 1 ? h('p', { class: 'cal-sum' }, h('span', {}, 'Sai no dia'), h('strong', { class: 'num out' }, minus(d.sai))) : null);
  };

  const cells = Array.from({ length: count }, (_, i) => {
    const key = `${month}-${String(i + 1).padStart(2, '0')}`, d = days.get(key);
    const level = !d || d.saiu <= 0 ? '' : d.saiu > max * 0.5 ? 's3' : d.saiu > max * 0.15 ? 's2' : 's1';
    const words = [`${i + 1} de ${monthName(month)}`, key === now ? 'hoje' : '', d?.sai ? `sai ${money(d.sai)}` : '', d?.entra ? `entra ${money(d.entra)}` : '', d ? '' : 'nada'];
    return h('button', {
      type: 'button', class: ['cal-day', level, d?.aberta ? 'due' : '', key === now ? 'now' : ''].filter(Boolean).join(' '),
      disabled: !d, 'aria-pressed': d ? String(key === picked) : null, 'aria-label': words.filter(Boolean).join(', '),
      onclick: (e) => {
        picked = key;
        grid.querySelectorAll('[aria-pressed="true"]').forEach((b) => b.setAttribute('aria-pressed', 'false'));
        e.currentTarget.setAttribute('aria-pressed', 'true');
        showDay();
      },
    }, h('span', { class: 'cal-n' }, i + 1),
    d?.entra ? h('span', { class: 'cal-v num in' }, `+${short(d.entra)}`) : null,
    d?.sai ? h('span', { class: 'cal-v num out' }, `−${short(d.sai)}`) : null);
  });
  const grid = h('div', { class: 'cal-grid' }, Array.from({ length: lead }, () => h('span')), cells);

  const row = (label, value, cls) => h('div', {}, h('dt', {}, label), h('dd', { class: `num ${cls}` }, value));
  const t = c.total;
  showDay();
  fill(root,
    h('header', { class: 'top plain' }, h('a', { class: 'icon-btn', href: '#/', 'aria-label': 'Voltar', html: ICON.left }), h('h1', {}, 'Calendário')),
    monthSwitcher(month, (v) => go({ month: v })),
    h('dl', { class: 'forecast cal-total' },
      t.saiu || !t.vaiSair ? row('Já saiu', t.saiu < 0 ? plus(-t.saiu) : t.saiu ? minus(t.saiu) : money(0), t.saiu > 0 ? 'out' : '') : null,
      t.vaiSair ? row('Ainda vai sair', minus(t.vaiSair), 'out') : null,
      t.entrou ? row('Já entrou', plus(t.entrou), 'in') : null,
      t.vaiEntrar ? row('Ainda vai entrar', plus(t.vaiEntrar), 'in') : null,
      top ? row(`Dia em que mais sai: ${shortDate(top[0])}`, minus(top[1].sai), 'out') : null),
    h('div', { class: 'cal-week', 'aria-hidden': 'true' }, WEEK.map((s) => h('span', {}, s))),
    grid,
    h('p', { class: 'muted cal-key' }, 'Quanto mais vermelho o dia, mais saiu. Borda tracejada: ainda tem conta para pagar.'),
    detail,
    c.semData.length ? h('section', { class: 'block' }, h('h2', {}, 'Sem dia marcado'),
      h('div', { class: 'day' }, h('ul', {}, c.semData.map((x) => itemRow(x, month, now, go))))) : null,
    c.aguardando.n ? h('p', { class: 'note-box' },
      `${c.aguardando.n === 1 ? 'Uma conta marcada como paga ainda não está' : `${c.aguardando.n} contas marcadas como pagas ainda não estão`} no Extrato (${money(c.aguardando.total)}). Entra no calendário, no dia certo, quando o extrato for importado.`) : null);
}
