// Ajuda à família: how much went to each person in a year, and in each month.
import { api } from '../api.js';
import { h, fill, money, cap, monthName, shortDate, sheet, ICON } from '../util.js';

const minus = (v) => `− ${money(v)}`;

function personSheet(p) {
  sheet(p.nome, h('ul', { class: 'plain-list' }, p.lancamentos.map((t) => h('li', { class: 'plain-row' },
    h('span', {}, shortDate(t.date), h('small', {}, t.amount > 0 ? `${t.account}, voltou para você` : t.account)),
    h('span', { class: `num ${t.amount > 0 ? 'in' : 'out'}` }, t.amount > 0 ? `+ ${money(t.amount)}` : minus(-t.amount))))));
}

export async function familiaView(root, state, go) {
  const d = await api.get(`family?year=${state.query.get('ano') || ''}`);
  const max = Math.max(...d.meses.map((m) => m.total), 1);
  const i = d.years.indexOf(d.year), step = (n, label, icon) => {
    const y = i < 0 ? null : d.years[i + n];
    return h('button', { class: 'icon-btn', 'aria-label': label, disabled: !y, onclick: () => { location.hash = `#/familia?ano=${y}`; }, html: icon });
  };
  fill(root,
    h('header', { class: 'top plain' }, h('a', { class: 'icon-btn', href: '#/mais', 'aria-label': 'Voltar', html: ICON.left }), h('h1', {}, 'Ajuda à família')),
    d.pessoas.length ? [
      d.years.length > 1 ? h('div', { class: 'month-switch' }, step(-1, 'Ano anterior', ICON.left), h('span', { class: 'month-label' }, d.year), step(1, 'Próximo ano', ICON.right)) : null,
      h('dl', { class: 'forecast' },
        h('div', {}, h('dt', {}, `Foi para a família em ${d.year}`), h('dd', { class: 'num out' }, minus(d.foi))),
        d.voltou ? h('div', {}, h('dt', {}, 'Voltou para você'), h('dd', { class: 'num in' }, `+ ${money(d.voltou)}`)) : null),
      h('section', { class: 'block' }, h('h2', {}, 'Para quem ou para o quê'),
        h('ul', { class: 'plain-list fam-list' }, d.pessoas.map((p) => h('li', {}, h('button', { onclick: () => personSheet(p) },
          h('span', {}, h('span', {}, p.nome), h('small', {}, `${p.vezes} ${p.vezes === 1 ? 'vez' : 'vezes'}${p.voltou ? `, voltou ${money(p.voltou)}` : ''}`)),
          h('span', { class: 'num out' }, minus(p.foi))))))),
      h('section', { class: 'block' }, h('h2', {}, 'Por mês'),
        h('ul', { class: 'cats' }, d.meses.slice().reverse().map((m) => h('li', {},
          h('a', { class: 'cat-row', href: `#/extrato?cat=${encodeURIComponent('Família')}`, onclick: () => go({ month: m.month }) },
            h('span', {}, cap(monthName(m.month))), h('span', { class: 'num' }, minus(m.total)),
            h('span', { class: 'cat-bar', style: { width: `${(Math.max(0, m.total) / max) * 100}%` } })))))),
    ] : h('p', { class: 'empty' }, 'Nenhum lançamento na categoria Família ainda.'),
    h('p', { class: 'note-box' }, 'Conta tudo o que está na categoria Família. Para incluir ou tirar alguém, abra o lançamento no Extrato e troque a categoria. Em uma compra, a observação do lançamento vira o nome dela aqui.'));
}
