// Assistente: conversa com o Claude para achar e corrigir problemas nos dados.
// O Claude só sugere. Cada sugestão aparece como uma lista para marcar e aplicar,
// e tudo que foi aplicado pode ser desfeito.
import { api } from '../api.js';
import { h, fill, money, toast, field, select, ICON, confirmDialog, shortDate } from '../util.js';

const LABEL = {
  transactions: 'Lançamento', card_items: 'Compra no cartão', bills: 'Conta a pagar',
  incomes: 'Entrada prevista', goals: 'Caixinha', assets: 'Patrimônio',
};
const FIELD = {
  date: 'data', description: 'descrição', amount: 'valor', type: 'tipo', category: 'categoria', account: 'conta',
  note: 'observação', goal_id: 'caixinha', card: 'cartão', invoice: 'fatura', month: 'mês', due: 'vencimento',
  paid: 'paga', kind: 'tipo', expected: 'previsto para', received: 'recebida', name: 'nome', current: 'tem hoje',
  target: 'meta', monthly: 'por mês', value: 'valor', updated: 'atualizado em',
};
const MONEY = new Set(['amount', 'current', 'target', 'monthly', 'value']);
const fmt = (k, v) => {
  if (v == null || v === '') return '—';
  if (MONEY.has(k)) return money(v);
  if (k === 'paid' || k === 'received') return v ? 'sim' : 'não';
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return shortDate(v) + '/' + v.slice(0, 4);
  return String(v);
};

// Claude's text: paragraphs, "- " lists and **bold**, always as text nodes.
function richText(text) {
  const inline = (s) => s.split(/(\*\*[^*]+\*\*)/).map((p) => (/^\*\*.+\*\*$/.test(p) ? h('strong', {}, p.slice(2, -2)) : p));
  const out = [];
  let list = null;
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (m) { if (!list) { list = h('ul', {}); out.push(list); } list.append(h('li', {}, inline(m[1]))); continue; }
    list = null;
    if (line.trim()) out.push(h('p', {}, inline(line.replace(/^#+\s*/, ''))));
  }
  return out;
}

function describe(c) {
  const row = c.antes || c.campos || {};
  const what = row.description || row.name || '';
  const when = row.date ? ` · ${fmt('date', row.date)}` : row.month ? ` · ${row.month}` : '';
  const amt = row.amount != null ? ` · ${money(row.amount)}` : row.value != null ? ` · ${money(row.value)}` : '';
  return `${LABEL[c.tabela] || c.tabela}${c.id ? ` ${c.id}` : ''}: ${what}${when}${amt}`;
}

function proposalCard(p, reload) {
  const open = p.status === 'aberta';
  const picks = p.changes.map(() => true);
  const verb = { apagar: 'Apagar', editar: 'Mudar', criar: 'Criar' };
  const items = p.changes.map((c, i) => {
    const box = h('input', { type: 'checkbox', checked: true, disabled: !open, onchange: (e) => { picks[i] = e.target.checked; } });
    const diffs = c.acao === 'editar'
      ? Object.entries(c.campos).map(([k, v]) => h('div', { class: 'ai-diff' }, h('span', {}, FIELD[k] || k), h('s', {}, fmt(k, c.antes?.[k])), h('span', { 'aria-hidden': 'true' }, '→'), h('strong', {}, fmt(k, v))))
      : c.acao === 'criar' ? Object.entries(c.campos).map(([k, v]) => h('div', { class: 'ai-diff' }, h('span', {}, FIELD[k] || k), h('strong', {}, fmt(k, v)))) : [];
    return h('li', { class: `ai-change ${c.acao}` },
      h('label', {}, box, h('span', {},
        h('strong', {}, `${verb[c.acao]} · `), describe(c),
        diffs.length ? h('div', { class: 'ai-diffs' }, diffs) : null,
        h('small', {}, c.motivo))));
  });
  const status = {
    aplicada: 'Aplicada', desfeita: 'Desfeita', descartada: 'Descartada',
  }[p.status];
  const apply = async (btn) => {
    const itens = picks.map((v, i) => (v ? i : null)).filter((v) => v != null);
    if (!itens.length) { toast('Marque pelo menos uma mudança.', 'err'); return; }
    btn.disabled = true;
    try {
      const r = await api.post(`assistente/sugestoes/${p.id}/aplicar`, { itens });
      const falhas = r.resultados.filter((x) => !x.ok);
      toast(falhas.length ? `Apliquei ${r.resultados.length - falhas.length}. ${falhas.length} não deu: ${falhas[0].erro}` : 'Mudanças aplicadas. Dá para desfazer.', falhas.length ? 'err' : 'ok');
      reload();
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
  };
  const applyBtn = h('button', { class: 'btn primary', onclick: (e) => apply(e.currentTarget) }, 'Aplicar marcadas');
  return h('section', { class: 'ai-proposal', 'aria-label': 'Sugestão do Claude' },
    h('div', { class: 'ai-proposal-head' }, h('strong', {}, p.summary), status ? h('span', { class: 'chip' }, status) : null),
    h('ul', { class: 'ai-changes' }, items),
    open ? h('div', { class: 'row-btns' },
      h('button', { class: 'btn ghost', onclick: async () => { await api.post(`assistente/sugestoes/${p.id}/descartar`); reload(); } }, 'Descartar'),
      applyBtn) : null,
    p.status === 'aplicada' && p.batchId ? h('div', { class: 'row-btns' },
      h('button', { class: 'btn ghost', onclick: () => undo(p.batchId, reload) }, 'Desfazer')) : null);
}

async function undo(batchId, reload) {
  if (!(await confirmDialog('Voltar tudo o que essa sugestão mudou?', 'Desfazer'))) return;
  try { await api.post(`assistente/mudancas/${batchId}/desfazer`); toast('Desfeito.', 'ok'); reload(); } catch (e) { toast(e.message, 'err'); }
}

// Key, model and monthly limit. Also shown in Mais › Ajustes.
export function assistantSettings(cfg, onSaved) {
  const key = h('input', { type: 'password', autocomplete: 'off', placeholder: cfg.configured ? 'Chave salva. Cole outra para trocar.' : 'sk-ant-...' });
  const model = select(cfg.models.map((m) => [m.id, m.label]), cfg.model);
  const limit = h('input', { inputmode: 'decimal', value: String(cfg.limit).replace('.', ',') });
  return h('form', {
    class: 'form block', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api.put('assistente/ajustes', { key: key.value || undefined, model: model.value, limit: Number(limit.value.replace(',', '.')) || 0 });
        toast('Assistente salvo', 'ok'); onSaved?.();
      } catch (err) { toast(err.message, 'err'); }
    },
  },
  h('h2', {}, 'Assistente (Claude)'),
  h('p', { class: 'muted' }, 'O assistente usa a API do Claude, que é paga à parte da assinatura do claude.ai. Crie a chave em ',
    h('a', { href: 'https://platform.claude.com/settings/keys', target: '_blank', rel: 'noopener' }, 'platform.claude.com'),
    ' (precisa de crédito na conta). A chave fica só neste computador e não vai para os backups.'),
  cfg.keyFromEnv ? h('p', { class: 'muted' }, 'A chave está definida no servidor (ANTHROPIC_API_KEY).') : field('Chave da API', key),
  field('Modelo', model),
  field('Limite por mês (US$)', limit, `Gasto este mês: US$ ${cfg.spentThisMonth.toFixed(2)}. Use 0 para sem limite.`),
  h('div', { class: 'row-btns' },
    cfg.configured && !cfg.keyFromEnv ? h('button', { type: 'button', class: 'btn ghost danger-text', onclick: async () => { await api.put('assistente/ajustes', { clearKey: true }); toast('Chave apagada', 'ok'); onSaved?.(); } }, 'Apagar chave') : null,
    h('button', { class: 'btn primary', type: 'submit' }, 'Salvar')));
}

const SUGGESTIONS = [
  'Procure duplicatas e me mostre o que dá para apagar.',
  'Verifique as incoerências nas parcelas dos cartões e nos vencimentos.',
  'Por que o saldo do mês está desse jeito?',
];

export async function assistenteView(root, state, go) {
  const cfg = await api.get('assistente');
  const convId = Number(state.query.get('c')) || null;
  let poll = null;
  const stop = () => { clearTimeout(poll); poll = null; };
  window.addEventListener('hashchange', stop, { once: true });

  const header = h('header', { class: 'top plain' },
    h('a', { class: 'icon-btn', href: '#/mais', 'aria-label': 'Voltar', html: ICON.left }),
    h('h1', {}, 'Assistente'),
    convId ? h('a', { class: 'btn ghost ai-new', href: '#/assistente' }, 'Nova conversa') : null);

  if (!cfg.configured) {
    fill(root, header,
      h('p', { class: 'muted' }, 'Fale ou escreva o que está errado nas suas finanças (uma compra repetida, parcela no mês errado, um valor que não bate) e o Claude procura, explica e prepara a correção. Nada muda sem você aplicar, e tudo pode ser desfeito.'),
      assistantSettings(cfg, () => go()));
    return;
  }

  const chat = h('div', { class: 'ai-chat', 'aria-live': 'polite' });
  const status = h('p', { class: 'ai-status muted', role: 'status' });
  const text = h('textarea', {
    rows: 3, placeholder: 'Ex.: a compra do mercado do dia 5 está duas vezes', 'aria-label': 'Mensagem para o Claude',
    onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } },
  });
  const sendBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Enviar');
  let busy = false;

  async function send(msg) {
    const value = (msg ?? text.value).trim();
    if (!value || busy) return;
    busy = true; sendBtn.disabled = true;
    try {
      const r = await api.post('assistente/mensagem', { convId, text: value });
      text.value = '';
      if (r.convId !== convId) { location.hash = `#/assistente?c=${r.convId}`; return; }
      load();
    } catch (e) { toast(e.message, 'err'); } finally { busy = false; sendBtn.disabled = false; }
  }

  async function load() {
    stop();
    if (!convId) return;
    let v;
    try { v = await api.get(`assistente/conversas/${convId}`); } catch (e) { status.textContent = e.message; return; }
    fill(chat, v.items.map((it) => {
      if (it.kind === 'user') return h('div', { class: 'ai-msg me' }, it.text);
      if (it.kind === 'claude') return h('div', { class: 'ai-msg claude' }, richText(it.text));
      if (it.kind === 'erro') return h('div', { class: 'ai-msg erro' }, it.text);
      return proposalCard(it.proposta, load);
    }));
    status.textContent = v.running ? `${v.running}…` : `Custo desta conversa: US$ ${v.cost.toFixed(2)}`;
    sendBtn.disabled = !!v.running;
    if (v.running) poll = setTimeout(load, 1200);
    else chat.lastElementChild?.scrollIntoView({ block: 'nearest' });
  }

  const composer = h('form', { class: 'ai-composer', onsubmit: (e) => { e.preventDefault(); send(); } },
    text,
    h('div', { class: 'ai-composer-row' },
      h('small', { class: 'muted' }, 'Para falar: no PC aperte Win + H; no celular, o microfone do teclado.'),
      sendBtn));

  if (convId) {
    fill(root, header, chat, status, composer);
    await load();
    text.focus();
    return;
  }

  // Start screen: free check, suggestions, past conversations and applied changes.
  const check = h('div', {});
  const runCheck = async () => {
    fill(check, h('p', { class: 'muted' }, 'Verificando…'));
    const r = await api.get('assistente/verificacao');
    const alta = r.duplicatas.filter((d) => d.chance === 'alta').length;
    fill(check,
      h('p', {}, `${r.duplicatas.length} possíveis duplicatas (${alta} com chance alta) e ${r.problemas.length} incoerências.`),
      r.duplicatas.length || r.problemas.length ? h('button', { class: 'btn primary', onclick: () => send('Verifique as duplicatas e as incoerências que o app encontrou, confira cada uma nos dados e me proponha as correções. Pergunte quando tiver dúvida.') }, 'Pedir ao Claude para resolver') : null);
  };
  fill(root, header,
    h('p', { class: 'muted' }, 'Diga o que está errado ou o que você quer entender. O Claude procura nos seus dados, explica e prepara a correção para você aplicar.'),
    composer,
    h('div', { class: 'chips ai-sugg' }, SUGGESTIONS.map((s) => h('button', { class: 'chip', type: 'button', onclick: () => send(s) }, s))),
    h('section', { class: 'block' }, h('h2', {}, 'Verificação rápida'),
      h('p', { class: 'muted' }, 'O app procura duplicatas e incoerências sozinho, sem custo.'), check,
      h('button', { class: 'btn ghost', onclick: runCheck }, 'Verificar agora')),
    cfg.conversas.length ? h('section', { class: 'block' }, h('h2', {}, 'Conversas'),
      h('ul', { class: 'menu' }, cfg.conversas.map((c) => h('li', {}, h('a', { href: `#/assistente?c=${c.id}` },
        h('span', {}, h('strong', {}, c.title || 'Conversa'), h('small', {}, `${shortDate(c.updated_at.slice(0, 10))} · US$ ${c.cost.toFixed(2)}`)),
        h('span', { html: ICON.chevron })))))) : null,
    cfg.mudancas.length ? h('section', { class: 'block' }, h('h2', {}, 'Mudanças aplicadas'),
      h('ul', { class: 'plain-list' }, cfg.mudancas.map((b) => h('li', { class: 'ai-batch' },
        h('span', {}, h('strong', {}, b.summary || 'Mudanças'), h('small', {}, `${shortDate(b.created_at.slice(0, 10))} · ${b.count} item(ns)${b.undone ? ' · desfeita' : ''}`)),
        b.undone ? null : h('button', { class: 'btn ghost', onclick: () => undo(b.id, () => go()) }, 'Desfazer'))))) : null,
    h('details', { class: 'block' }, h('summary', {}, 'Ajustes do assistente'), assistantSettings(cfg, () => go())));
}
