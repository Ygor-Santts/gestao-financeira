// "Limpar este mês": takes the month's statement lines (and, if chosen, the card bills due
// that month) out of the app, then shows the files that came by e-mail ready to import again.
import { api } from '../api.js';
import { h, sheet, toast, money, monthLabel } from '../util.js';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export async function resetMonthSheet(month, go) {
  let s, changed = false;
  const box = h('div');
  try {
    const r = await api.get(`mes/limpar?month=${month}`);
    box.append(form(r));
    s = sheet(`Limpar ${monthLabel(month)}`, box, { onClose: () => { if (changed) go(); } });
  } catch (e) { toast(e.message, 'err'); return; }

  function form(r) {
    const extrato = h('input', { type: 'checkbox', checked: r.lancamentos > 0 });
    const faturas = h('input', { type: 'checkbox', checked: false });
    const email = h('input', { type: 'checkbox', checked: true });
    const btn = h('button', { type: 'submit', class: 'btn danger' }, 'Limpar');
    const submit = async (e) => {
      e.preventDefault();
      if (!extrato.checked && !faturas.checked) { toast('Escolha o que limpar.', 'err'); return; }
      btn.disabled = true; btn.textContent = 'Limpando…';
      try {
        const out = await api.post('mes/limpar', { month, extrato: extrato.checked, faturas: faturas.checked, buscarEmail: email.checked });
        changed = true;
        box.replaceChildren(done(out));
      } catch (err) { toast(err.message, 'err'); btn.disabled = false; btn.textContent = 'Limpar'; }
    };
    return h('form', { class: 'form', onsubmit: submit },
      h('p', { class: 'muted' }, `Apaga o que foi lançado em ${r.nome} para você importar os extratos de novo, do zero. Contas, caixinhas e metas voltam a como estavam antes desses lançamentos. Dá para desfazer.`),
      h('label', { class: 'check-line' }, extrato, `Extrato das contas: ${plural(r.lancamentos, 'lançamento', 'lançamentos')}`),
      r.contas.length ? h('ul', { class: 'reset-list' }, r.contas.map((c) => h('li', {}, `${c.account}: ${c.n}`))) : null,
      h('label', { class: 'check-line' }, faturas, `Faturas que vencem em ${r.nome}: ${plural(r.compras, 'compra', 'compras')}`),
      r.cartoes.length ? h('ul', { class: 'reset-list' }, r.cartoes.map((c) => h('li', {}, `${c.card}: ${c.n}, ${money(c.total)}`))) : null,
      r.contasPagas ? h('p', { class: 'link-note wait' }, `${plural(r.contasPagas, 'conta ou entrada marcada pelo extrato volta', 'contas ou entradas marcadas pelo extrato voltam')} a ficar em aberto até você importar de novo.`) : null,
      h('label', { class: 'check-line' }, email, 'Buscar os extratos e faturas no Gmail depois'),
      h('div', { class: 'row-btns' },
        h('button', { type: 'button', class: 'btn ghost', onclick: () => s.close() }, 'Cancelar'),
        btn));
  }

  function done(out) {
    const e = out.email || {};
    const lines = [
      `Apaguei ${plural(out.lancamentos, 'lançamento', 'lançamentos')}${out.compras ? ` e ${plural(out.compras, 'compra de cartão', 'compras de cartão')}` : ''}.`,
      e.erro ? `Não consegui buscar no Gmail: ${e.erro}` : null,
      e.prontos != null ? (e.prontos ? `${plural(e.prontos, 'arquivo do e-mail está pronto', 'arquivos do e-mail estão prontos')} para conferir em Importar.` : 'Nenhum arquivo do e-mail tem lançamentos para trazer. Importe o arquivo do banco em Importar.') : null,
    ].filter(Boolean);
    const undo = h('button', {
      type: 'button', class: 'btn ghost', onclick: async () => {
        undo.disabled = true;
        try { await api.post(`mes/limpar/${out.batchId}/desfazer`); toast('Desfeito: o mês voltou como estava.', 'ok'); s.close(); } catch (err) { toast(err.message, 'err'); undo.disabled = false; }
      },
    }, 'Desfazer');
    return h('div', { class: 'form' },
      lines.map((l) => h('p', {}, l)),
      h('div', { class: 'row-btns' }, undo,
        h('a', { class: 'btn primary', href: '#/importar', onclick: () => { changed = false; s.close(); } }, 'Ir para Importar')));
  }
}
