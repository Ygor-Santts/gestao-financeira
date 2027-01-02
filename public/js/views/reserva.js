// Minha reserva: what is saved, what fits in the real income and when the reserve is ready.
import { api } from '../api.js';
import { h, fill, money, money0, cap, monthName, monthShort, monthLabel, sheet, field, toast, parseMoneyInput, moneyInputValue, ICON } from '../util.js';
import { prever, futuro } from '../reserva-conta.js';

const pct = (v) => `${Math.max(0, Math.min(100, v * 100))}%`;
const dec = (n) => n.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const when = (ym) => monthLabel(ym).toLowerCase();
const tag = (real) => h('span', { class: `res-tag ${real ? '' : 'prev'}` }, real ? 'real' : 'previsão');
const meter = (share, cls = '') => h('div', { class: `meter res-meter ${cls}`, 'aria-hidden': 'true' }, h('div', { style: { width: pct(share) } }));

// One line: name and value on top, an optional note, and the bar below.
const line = ({ nome, valor, de, nota, share, cls, badge }) => h('div', { class: 'res-line' },
  h('div', { class: 'res-top' }, h('span', {}, nome, badge), h('span', { class: 'num' }, h('strong', {}, valor), de ? ` de ${de}` : '')),
  meter(share, cls), nota ? h('small', { class: 'muted' }, nota) : null);

const topic = (title, side, open, ...children) => h('details', { class: 'block res-topic', open },
  h('summary', {}, h('h2', {}, title), h('span', { class: 'muted' }, side)), children);

function adjust(r, go) {
  const s = r.ajustes, val = (v) => (v == null ? '' : moneyInputValue(v));
  const inp = (v, ph) => h('input', { inputmode: 'decimal', value: val(v), placeholder: ph });
  const renda = inp(s.renda, `Automático: ${money(s.renda == null ? r.conta.renda : r.conta.fontes.reduce((t, f) => t + f.valor, 0))}`);
  const guardar = inp(s.guardar, 'Automático: o que couber');
  const novas = inp(s.novas || null, '0,00'), meta = inp(s.meta, '');
  const box = sheet('Ajustar a reserva', h('form', {
    class: 'form', onsubmit: async (e) => {
      e.preventDefault();
      const body = {};
      for (const [k, el] of Object.entries({ renda, guardar, novas, meta })) {
        const n = parseMoneyInput(el.value);
        if (el.value.trim() && (n == null || n < 0)) { toast('Confira os valores.', 'err'); return; }
        body[k] = n;
      }
      try { await api.put('reserve', body); toast('Reserva ajustada', 'ok'); box.close(); go(); } catch (err) { toast(err.message, 'err'); }
    },
  },
  field('Renda por mês', renda, 'Deixe vazio para usar o que está em Contas, sem o vale alimentação e o 13º.'),
  field('Guardar por mês', guardar, 'Deixe vazio para usar o que sobra da renda.'),
  field('Contas novas que vão começar', novas, 'O que ainda não está em Contas, como luz e internet da casa nova.'),
  field('Meta da reserva', meta),
  h('button', { class: 'btn primary', type: 'submit' }, 'Salvar')));
}

function chart(r, prev) {
  const real = r.evolucao, last = real.length - 1;
  // The dashed line leaves from the start of this month, next to the real one.
  const plan = [{ month: real[last - 1]?.month, saldo: r.metas.at(-1).inicio }, ...prev.meses].slice(last ? 0 : 1);
  const from = last ? last - 1 : 0, n = Math.max(last + 1, from + plan.length);
  const W = 400, H = 200, L = 44, B = 24, T = 20, max = Math.max(r.meta, ...real.map((p) => p.saldo), ...plan.map((p) => p.saldo)) * 1.04;
  const x = (i) => L + ((W - L - 8) * i) / Math.max(1, n - 1), y = (v) => H - B - ((H - B - T) * v) / max;
  const path = (pts, off) => pts.map((p, i) => `${i ? 'L' : 'M'}${x(i + off).toFixed(1)} ${y(p.saldo).toFixed(1)}`).join('');
  const months = [...real.map((p) => p.month), ...plan.slice(last + 1 - from).map((p) => p.month)];
  const step = Math.ceil(n / 6), third = Math.round(r.meta / 3000) * 1000;
  const title = (p, kind) => `<title>${cap(when(p.month))}: ${money0(p.saldo)} (${kind})</title>`;
  return h('div', { html: `<svg viewBox="0 0 ${W} ${H}" class="res-svg" role="img" aria-label="Evolução da reserva">
    ${[0, third, 2 * third].map((v) => `<path class="grid" d="M${L} ${y(v)}H${W - 8}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${Math.round(v / 1000)} mil</text>`).join('')}
    <path class="goal-line" d="M${L} ${y(r.meta)}H${W - 8}"/><text class="strong" x="${L + 4}" y="${y(r.meta) - 6}">meta ${money0(r.meta)}</text>
    ${months.map((m, i) => (i % step || i > n - 1 ? '' : `<text x="${x(i)}" y="${H - 6}" text-anchor="${i > n - 2 ? 'end' : 'middle'}">${monthShort(m)}${m.endsWith('-01') || !i ? ` ${m.slice(2, 4)}` : ''}</text>`)).join('')}
    <path class="area" d="${path(real, 0)}L${x(last)} ${y(0)}L${x(0)} ${y(0)}Z"/><path class="real" d="${path(real, 0)}"/>${plan.length > 1 ? `<path class="plan" d="${path(plan, from)}"/>` : ''}
    <circle class="dot" cx="${x(last)}" cy="${y(real[last].saldo)}" r="4.5"/>
    ${plan.slice(last ? 1 : 0).map((p, i) => `<circle class="hit" cx="${x(i + from + (last ? 1 : 0))}" cy="${y(p.saldo)}" r="9">${title(p, 'previsão')}</circle>`).join('')}
    ${real.map((p, i) => `<circle class="hit" cx="${x(i)}" cy="${y(p.saldo)}" r="9">${title(p, 'real')}</circle>`).join('')}</svg>` });
}

function faster(r) {
  const out = h('p', { 'aria-live': 'polite' }), val = h('output', { class: 'num' });
  const top = r.gastos.filter((g) => ['Compras', 'Lazer e cuidados', 'Alimentação'].includes(g.categoria)).slice(0, 2);
  const input = h('input', { type: 'range', min: 0, max: 2500, step: 100, value: 0, 'aria-label': 'Gastar menos por mês', oninput: () => show() });
  const show = () => {
    const more = Number(input.value), p = prever(r, more);
    val.textContent = money0(more);
    out.textContent = p.pronta ? `Guardando ${money0(r.conta.guardar + more)} por mês, a reserva fica pronta em ${when(p.pronta)}.` : 'Nesse ritmo a reserva não chega à meta.';
  };
  show();
  return [h('p', { class: 'muted' }, 'O plano não depende de cortar nada.', top.length ? ` Você gasta em média ${top.map((g) => `${money0(g.media)} em ${g.categoria}`).join(' e ')} por mês.` : ''),
    h('div', { class: 'res-range' }, h('span', {}, 'Gastar menos por mês'), val, input), out];
}

const SPLIT = [['Renda fixa', 50], ['Ações brasileiras', 15], ['Fundos imobiliários', 15], ['Exterior', 15], ['Bitcoin', 5]];
function after(r) {
  const plan = Math.round((r.conta.guardar * 0.3) / 100) * 100, invest = Math.max(0, r.conta.guardar - plan);
  const out = h('p', { class: 'res-big num', 'aria-live': 'polite' }), va = h('output', { class: 'num' }), vy = h('output', { class: 'num' });
  const a = h('input', { type: 'range', min: 100, max: 5000, step: 100, value: Math.max(100, invest), 'aria-label': 'Investir por mês', oninput: () => show() });
  const y = h('input', { type: 'range', min: 2, max: 30, value: 10, 'aria-label': 'Durante quantos anos', oninput: () => show() });
  const show = () => {
    va.textContent = money0(a.value); vy.textContent = `${y.value} anos`;
    out.textContent = `${money0(Math.round(futuro(+a.value, +y.value, 0.04) / 1000) * 1000)} a ${money0(Math.round(futuro(+a.value, +y.value, 0.06) / 1000) * 1000)}`;
  };
  show();
  return [h('p', { class: 'muted' }, `Com a reserva pronta, os ${money0(r.conta.guardar)} viram ${money0(plan)} para compras planejadas e ${money0(invest)} para investir:`),
    SPLIT.map(([nome, p]) => line({ nome, valor: money0((invest * p) / 100), nota: `${p}%`, share: p / 100 })),
    h('div', { class: 'res-range' }, h('span', {}, 'Investir por mês'), va, a), h('div', { class: 'res-range' }, h('span', {}, 'Durante'), vy, y),
    out, h('p', { class: 'muted' }, 'Em dinheiro de hoje, rendendo de 4% a 6% ao ano acima da inflação, antes do imposto. A divisão é uma sugestão e a simulação não é promessa de rendimento.')];
}

export async function reservaView(root, state, go) {
  const r = await api.get('reserve');
  const c = r.conta, prev = prever(r), cur = r.metas.at(-1), share = r.total / r.meta, done = r.total >= r.meta;
  const missing = cur.alvo - r.total, scale = Math.max(1, ...r.meses.map((m) => Math.max(m.entrou, m.saiu)));
  // Up to 3 months that are over, then the ones to come: 6 lines in all.
  const goals = [...r.metas.slice(-4), ...prev.meses.slice(1).map((m) => ({ month: m.month, guardar: m.guardar, alvo: Math.min(r.meta, Math.floor(m.saldo / 10) * 10) }))].slice(0, 6);
  const spent = r.gastos.reduce((s, g) => s + g.mes, 0);
  const late = Object.entries(r.proximos).filter(([, v]) => v < c.guardar);
  const less = [...(cur.guardar < c.guardar ? [[r.month, cur.guardar]] : []), ...late];

  fill(root,
    h('header', { class: 'top plain' }, h('a', { class: 'icon-btn', href: '#/mais', 'aria-label': 'Voltar', html: ICON.left }), h('h1', {}, 'Minha reserva'),
      h('button', { class: 'btn ghost small res-adjust', onclick: () => adjust(r, go) }, 'Ajustar')),

    h('section', { class: 'have-card small' },
      h('p', { class: 'have-label' }, 'Guardado para emergências'), h('p', { class: 'have-total num' }, money(r.total)),
      h('div', { class: 'res-hero', role: 'progressbar', 'aria-label': 'Reserva', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.min(100, Math.floor(share * 100)) },
        h('div', { style: { width: pct(share) } }), done ? null : h('i', { style: { left: pct(cur.alvo / r.meta) } })),
      h('div', { class: 'res-foot' }, h('strong', {}, `${Math.floor(share * 100)}% de ${money0(r.meta)}`), done ? null : h('span', {}, `meta de ${monthName(r.month)}: ${money0(cur.alvo)}`))),
    h('p', { class: 'verdict res-verdict' }, c.gastoNormal ? `Cobre ${dec(r.total / c.gastoNormal)} ${r.total / c.gastoNormal >= 2 ? 'meses' : 'mês'} do que você gasta hoje. ` : '',
      done ? 'A reserva está completa.' : missing <= 0 ? `A meta de ${monthName(r.month)} foi cumprida.` : `Faltam ${money0(missing)} para a meta de ${monthName(r.month)}.`),

    h('section', { class: 'block' },
      h('div', { class: 'block-head' }, h('h2', {}, c.guardar > 0 ? `Cabe guardar ${money0(c.guardar)} por mês` : 'Hoje não sobra para guardar'), h('button', { class: 'link', onclick: () => adjust(r, go) }, 'Mudar')),
      line({ nome: 'Sua renda', badge: tag(r.ajustes.renda == null), valor: money0(c.renda), share: 1, cls: 'in', nota: r.ajustes.renda == null ? c.fontes.map((f) => `${f.nome} ${money0(f.valor)}`).join(' e ') : 'valor que você informou' }),
      line({ nome: 'Contas fixas', badge: tag(true), valor: `− ${money0(c.fixas)}`, share: c.fixas / (c.renda || 1), cls: 'out', nota: 'o que está em Contas, sem cartão e parcelas' }),
      line({ nome: 'Gastos do dia a dia', badge: tag(true), valor: `− ${money0(c.dia)}`, share: c.dia / (c.renda || 1), cls: 'out', nota: r.meses.length ? `média de ${monthName(r.meses[0].month)} a ${monthName(r.meses.at(-1).month)}, com o cartão` : 'ainda sem meses fechados no Extrato' }),
      c.novas ? line({ nome: 'Contas novas', badge: tag(false), valor: `− ${money0(c.novas)}`, share: c.novas / (c.renda || 1), cls: 'out', nota: 'ainda vão começar' }) : null,
      h('p', { class: 'ir-total' }, h('span', {}, 'Sobra ', tag(false)), h('span', { class: `num ${c.sobra < 0 ? 'out' : 'have'}` }, c.sobra < 0 ? `− ${money0(-c.sobra)}` : money0(c.sobra))),
      c.guardar > 0 && c.renda ? h('p', { class: 'muted' }, `Guardar ${money0(c.guardar)} é ${dec((c.guardar / c.renda) * 100)}% da renda.`) : null,
      r.ajustes.guardar != null && c.guardar > c.sobra ? h('p', { class: 'warn' }, `O valor que você escolheu passa em ${money0(c.guardar - c.sobra)} do que sobra hoje.`) : null,
      less.length ? h('p', { class: 'muted' }, `Cabe menos em alguns meses, por causa de parcelas e gastos extras: ${less.map(([m, v]) => `${money0(v)} em ${monthName(m)}`).join(', ')}.`) : null),

    h('section', { class: 'block' }, h('h2', {}, 'Evolução'), chart(r, prev),
      h('div', { class: 'legend' }, h('span', { class: 'have' }, 'real, aproximado'), h('span', { class: 'warn' }, 'previsão')),
      done ? null : h('p', {}, prev.pronta ? `Nesse ritmo, a reserva fica pronta em ${when(prev.pronta)}.` : 'Sem guardar todo mês, a reserva não chega à meta.')),

    topic('Meta de cada mês', `${r.metas.filter((m) => m.cumprida).length} cumpridas`, true, goals.map((m) => line({
      nome: `${cap(monthName(m.month))}${m.month.slice(0, 4) === r.month.slice(0, 4) ? '' : ` de ${m.month.slice(0, 4)}`}`,
      valor: m.guardou == null ? money0(0) : m.guardou < 0 ? `− ${money0(-m.guardou)}` : money0(m.guardou), de: money0(m.guardar),
      share: m.guardou == null ? 0 : m.cumprida ? 1 : m.guardar ? m.guardou / m.guardar : 0,
      nota: m.cumprida ? `cumprida: chegou a ${money0(m.fim)}` : m.month < r.month ? `não chegou: o alvo era ${money0(m.alvo)}` : `chegar a ${money0(m.alvo)}`,
    }))),
    r.meses.length ? topic('Entrou e saiu', `normal: ${money0(c.gastoNormal)} por mês`, true,
      h('div', { class: 'legend' }, h('span', { class: 'out' }, 'gasto normal'), h('span', { class: 'warn' }, 'obra, móveis e gastos grandes')),
      r.meses.map((m) => h('div', { class: 'res-line' },
        h('div', { class: 'res-top' }, h('span', {}, cap(monthName(m.month))), h('strong', { class: 'num' }, `${m.sobrou < 0 ? 'faltou' : 'sobrou'} ${money0(Math.abs(m.sobrou))}`)),
        h('div', { class: 'res-stack', 'aria-hidden': 'true' }, h('div', { class: 'n', style: { width: pct(m.normal / scale) } }), m.grandes ? h('div', { class: 'g', style: { width: pct(m.grandes / scale) } }) : null, h('i', { style: { left: pct(m.entrou / scale) } })),
        h('small', { class: 'muted' }, `entrou ${money0(m.entrou)}, saiu ${money0(m.saiu)}`))),
      h('p', { class: 'muted' }, 'O traço marca o que entrou. Pagamentos a partir de R$ 2.000 e a categoria Casa e eletrodomésticos não entram no gasto normal.')) : null,
    topic(`Gastos de ${monthName(r.month)}`, `${money0(spent)}, média ${money0(c.dia)}`, false, r.gastos.map((g) => line({
      nome: g.categoria, valor: money0(g.mes), de: money0(g.media), share: g.media > 0 ? g.mes / g.media : g.mes > 0 ? 1 : 0, cls: g.mes > g.media ? 'over' : 'lim' })),
    h('p', { class: 'muted' }, 'Compara com a sua média. As compras no cartão contam no dia em que foram feitas.')),
    topic('Onde está guardado', `${r.caixinhas.length} ${r.caixinhas.length === 1 ? 'caixinha' : 'caixinhas'}`, false,
      r.caixinhas.map((g) => line({ nome: g.name, valor: money0(g.current), share: r.total ? g.current / r.total : 0, nota: r.total ? `${Math.round((g.current / r.total) * 100)}% da reserva` : null })),
      h('p', { class: 'muted' }, 'Soma tudo que está em Caixinhas e metas, menos cripto. Se guardar também em outro banco, crie lá uma caixinha com o nome do lugar: mudar o dinheiro de um para o outro não muda o total.'),
      h('a', { class: 'btn ghost wide', href: '#/metas' }, 'Abrir caixinhas')),
    done ? null : topic('Se quiser ir mais rápido', 'opcional', false, faster(r)),
    c.guardar > 0 ? topic('Depois da reserva', 'previsão', false, after(r)) : null);
}
