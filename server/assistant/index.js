// The assistant: a conversation with Claude that can look at the data and propose fixes.
// Claude works through the tools below. It reads with SELECT queries and the built-in checks,
// and it can only *propose* changes; the person applies them in the app (changes.js).
import Anthropic from '@anthropic-ai/sdk';
import { getSetting, setSetting } from '../db.js';
import { now } from '../clock.js';
import { findDuplicates, findProblems, ignorePairs } from './checks.js';
import { buildProposal, TABLES } from './changes.js';

export const MODELS = {
  'claude-opus-5-5': { label: 'Claude Opus 5.5 (mais cuidadoso)', input: 4, output: 20 },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5 (metade do preço)', input: 2, output: 10 },
};
export const DEFAULT_MODEL = 'claude-opus-5-5';
const MAX_STEPS = 20;
const BLOCKED = /\b(settings|push_\w*|inbox|undo_log|assistant_\w+|sqlite_\w+)\b/i;

export function assistantKey(db) {
  return process.env.ANTHROPIC_API_KEY || getSetting(db, 'anthropic_key', '') || '';
}
export function assistantConfig(db) {
  const month = now().month;
  const spent = getSetting(db, 'assistente_gasto', {});
  const model = getSetting(db, 'assistente_modelo', DEFAULT_MODEL);
  return {
    configured: !!assistantKey(db),
    keyFromEnv: !!process.env.ANTHROPIC_API_KEY,
    model: MODELS[model] ? model : DEFAULT_MODEL,
    models: Object.entries(MODELS).map(([id, m]) => ({ id, label: m.label })),
    limit: getSetting(db, 'assistente_limite', 10),
    spentThisMonth: Math.round((spent[month] || 0) * 100) / 100,
  };
}

// ---------- read-only SQL ----------
export function readOnlyQuery(db, sql) {
  const q = String(sql || '').trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(q)) throw new Error('Só consultas SELECT.');
  if (BLOCKED.test(q)) throw new Error('Essa tabela não pode ser lida pelo assistente.');
  db.exec('PRAGMA query_only = ON');
  const auth = typeof db.setAuthorizer === 'function';
  if (auth) {
    // SQLITE_READ = 20: refuse reading private tables, even through a view or a trick in the text.
    db.setAuthorizer((action, table) => (action === 20 && table && BLOCKED.test(table) ? 1 : 0));
  }
  try {
    const rows = db.prepare(q).all();
    return { linhas: rows.slice(0, 200), total: rows.length, cortado: rows.length > 200 };
  } finally {
    if (auth) db.setAuthorizer(null);
    db.exec('PRAGMA query_only = OFF');
  }
}

function schemaText(db) {
  return Object.keys(TABLES).concat(['categories', 'imports', 'budgets'])
    .map((t) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)?.sql)
    .filter(Boolean).join(';\n') + ';';
}

function systemPrompt(db) {
  return `Você é o assistente do Finanças, o app de controle financeiro pessoal do usuário, no Brasil (valores em reais). Você conversa em português simples e direto, como um amigo que entende de finanças e é organizado. O usuário pode falar por voz, então o texto pode vir com erros de transcrição: entenda a intenção.

Seu trabalho: achar e corrigir problemas nos dados (duplicatas, valores errados, parcelas no mês errado, vencimentos, categorias, contas que não batem) e explicar a situação financeira quando perguntado.

Como o app organiza os dados:
- transactions = o extrato das contas bancárias. amount negativo = saiu dinheiro, positivo = entrou. type: entrada (entrou), saida (gasto de verdade, inclui a fatura do cartão paga), investimento (caixinha; não é gasto), transferencia (entre as contas da própria pessoa; não é gasto). O extrato é a realidade: a tela Contas nunca escreve aqui (linhas antigas com origin='previsto' foram removidas). goal_id liga um investimento à caixinha (goals), cujo saldo (current) o app atualiza sozinho.
- card_items = as compras de cada fatura do cartão. amount positivo = compra. invoice = o mês da fatura (AAAA-MM), que é o mês em que a fatura é paga. Parcelas aparecem como "Loja 3/10": a parcela k fica na fatura (mês da 1ª parcela + k - 1).
- bills = contas a pagar da tela Contas. month = o mês em que a conta é paga; due = data de vencimento; paid = paga; tx_id = o lançamento do extrato que pagou (vazio com paid=1 = marcada à mão, aguardando o extrato); auto = 1 se foi o extrato que marcou. A conta do cartão de um mês é a fatura daquele mês.
- incomes = entradas previstas (salário etc.), com received, tx_id e auto como em bills. amount é o valor previsto; o que entrou de verdade é o amount do lançamento ligado.
- Extrato x fatura: o extrato (transactions) é o dinheiro que já entrou ou saiu da conta. A fatura (card_items) é o que vai ser pago no mês da fatura. Uma compra no cartão NÃO deve aparecer em transactions; o que aparece no extrato é só o pagamento da fatura (type saida, categoria "Cartões de crédito"). Se a mesma compra estiver nos dois, o gasto conta duas vezes.
- Transferência entre contas da própria pessoa (Pix da Nubank para a Caixa, por exemplo) aparece duas vezes: saindo de uma conta e entrando na outra. As duas linhas são corretas, mas ambas devem ter type "transferencia" (categoria "Transferência própria"); senão contam como gasto e como entrada. Não apague nenhuma das duas: corrija o tipo. Os nomes da pessoa e da empresa estão em verificar_problemas e nas descrições.
- Caixinhas: aplicação (amount negativo) e resgate (positivo) têm type "investimento" e não são gasto nem entrada. Se aparecerem como saida/entrada, corrija o tipo e ligue à caixinha certa (goal_id). Idas e voltas do mesmo valor em poucos dias se anulam; o usuário acha isso redundante: proponha apagar os pares só se ele pedir, explicando que o total não muda e que o saldo da caixinha é ajustado junto.
- goals = caixinhas e metas. assets = patrimônio (kind 'Conta' = saldo de conta corrente).

Esquema do banco:
${schemaText(db)}

Ferramentas:
- consultar: SELECT no banco (só leitura). Use para procurar o que o usuário mencionar antes de concluir qualquer coisa.
- procurar_duplicatas e verificar_problemas: verificações prontas do app. Use como ponto de partida, mas confira cada caso.
- propor_mudancas: monta uma lista de mudanças que o usuário revisa e aplica com um clique. Você NUNCA altera os dados direto, e nada muda até o usuário aplicar. Não diga que mudou algo; diga que preparou a sugestão para ele aplicar.
- marcar_nao_duplicata: quando o usuário disser que dois itens não são duplicata.

Regras:
- Confira os dados antes de propor. Prefira poucas mudanças certeiras a muitas duvidosas.
- Quando houver dúvida real (qual dos dois apagar, qual o valor certo), pergunte em vez de adivinhar.
- Em duplicatas do extrato, mantenha a linha que veio do banco (ext_id preenchido ou origin vazio) e apague a outra.
- Cada mudança precisa de um motivo curto e concreto.
- Respostas curtas: o que você achou, o que sugere e o que precisa do usuário. Valores como R$ 1.234,56 e datas como 15/12/2026.`;
}

const TOOLS = [
  {
    name: 'consultar',
    description: 'Roda uma consulta SELECT (somente leitura) no banco SQLite do app e devolve até 200 linhas. Use para buscar lançamentos, faturas, contas, caixinhas e somas.',
    input_schema: { type: 'object', properties: { sql: { type: 'string', description: 'Uma consulta SELECT ou WITH.' } }, required: ['sql'], additionalProperties: false },
    strict: true,
  },
  {
    name: 'procurar_duplicatas',
    description: 'Lista pares de lançamentos ou compras no cartão que parecem duplicados (mesmo valor e conta em datas próximas), com a chance (alta, media, baixa) e o motivo. Pares já marcados como "não é duplicata" não aparecem.',
    input_schema: { type: 'object', properties: { de: { type: 'string', description: 'Data inicial AAAA-MM-DD (padrão: 6 meses atrás).' }, ate: { type: 'string', description: 'Data final AAAA-MM-DD.' } }, additionalProperties: false },
  },
  {
    name: 'verificar_problemas',
    description: 'Lista incoerências que o app encontra sozinho: parcelas repetidas ou fora do mês, compras em fatura anterior à compra, lançamentos previstos que o banco nunca trouxe, contas pagas sem lançamento, vencimento fora do mês, transferências entre contas próprias contadas como gasto ou entrada, caixinha que vai e volta e caixinha marcada como gasto ou entrada, compras do cartão que também estão no extrato, datas no futuro, lançamentos "A confirmar", caixinhas negativas.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'propor_mudancas',
    description: 'Prepara uma lista de mudanças para o usuário revisar e aplicar. Nada é alterado agora. Cada item: acao (editar, apagar, criar), tabela (transactions, card_items, bills, incomes, goals, assets), id (para editar e apagar), campos (para editar e criar; só os campos que mudam) e motivo. Itens inválidos voltam em "erros" para você corrigir.',
    input_schema: {
      type: 'object',
      properties: {
        resumo: { type: 'string', description: 'Uma frase dizendo o que essas mudanças resolvem.' },
        mudancas: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              acao: { type: 'string', enum: ['editar', 'apagar', 'criar'] },
              tabela: { type: 'string', enum: Object.keys(TABLES) },
              id: { type: 'integer' },
              campos: { type: 'object', description: 'Campo: novo valor. Datas AAAA-MM-DD, meses AAAA-MM, valores em número (ex.: -120.5).' },
              motivo: { type: 'string' },
            },
            required: ['acao', 'tabela', 'motivo'],
          },
        },
      },
      required: ['resumo', 'mudancas'],
    },
  },
  {
    name: 'marcar_nao_duplicata',
    description: 'Marca itens como "não é duplicata" para que não apareçam mais em procurar_duplicatas.',
    input_schema: { type: 'object', properties: { tabela: { type: 'string', enum: ['transactions', 'card_items'] }, ids: { type: 'array', items: { type: 'integer' } } }, required: ['tabela', 'ids'], additionalProperties: false },
    strict: true,
  },
];

// Runs one tool call. Returns { content, label, proposalId? }.
export function runTool(db, convId, toolUse) {
  const input = toolUse.input || {};
  switch (toolUse.name) {
    case 'consultar':
      return { label: 'Consultando os dados', content: JSON.stringify(readOnlyQuery(db, input.sql)) };
    case 'procurar_duplicatas':
      return { label: 'Procurando duplicatas', content: JSON.stringify(findDuplicates(db, { from: input.de, to: input.ate })) };
    case 'verificar_problemas':
      return { label: 'Verificando incoerências', content: JSON.stringify(findProblems(db)) };
    case 'marcar_nao_duplicata': {
      const ids = (input.ids || []).map(Number).filter(Number.isInteger);
      if (ids.length < 2) throw new Error('Informe pelo menos dois ids.');
      ignorePairs(db, input.tabela, ids);
      return { label: 'Marcando como não duplicata', content: JSON.stringify({ ok: true }) };
    }
    case 'propor_mudancas': {
      const { ok, erros } = buildProposal(db, input.mudancas);
      let proposalId = null;
      if (ok.length) {
        proposalId = Number(db.prepare('INSERT INTO assistant_proposals (conv_id, summary, changes, tool_use_id) VALUES (?, ?, ?, ?)')
          .run(convId, String(input.resumo || 'Mudanças sugeridas').slice(0, 300), JSON.stringify(ok), toolUse.id).lastInsertRowid);
      }
      return {
        label: 'Preparando a sugestão', proposalId,
        content: JSON.stringify({ sugestao: proposalId, itens_validos: ok.length, erros, aviso: 'Nada foi alterado ainda. O usuário vai revisar e aplicar.' }),
      };
    }
    default:
      throw new Error(`Ferramenta desconhecida: ${toolUse.name}`);
  }
}

function costOf(model, usage) {
  const p = MODELS[model] || MODELS[DEFAULT_MODEL];
  const u = usage || {};
  return ((u.input_tokens || 0) * p.input + (u.cache_creation_input_tokens || 0) * p.input * 1.25
    + (u.cache_read_input_tokens || 0) * p.input * 0.05 + (u.output_tokens || 0) * p.output) / 1e6;
}

function addSpend(db, usd) {
  const month = now().month;
  const spent = getSetting(db, 'assistente_gasto', {});
  spent[month] = (spent[month] || 0) + usd;
  setSetting(db, 'assistente_gasto', spent);
}

// ---------- conversations ----------
const running = new Map(); // convId -> { status, error }

export function makeClient(db) {
  const apiKey = assistantKey(db);
  if (!apiKey) throw Object.assign(new Error('Coloque a chave da API do Claude em Mais › Ajustes › Assistente.'), { status: 400 });
  return new Anthropic({ apiKey });
}

// Adds the person's message and starts Claude in the background. Returns the conversation id.
export function sendMessage(db, { convId, text }, { client } = {}) {
  const msg = String(text || '').trim().slice(0, 8000);
  if (!msg) throw Object.assign(new Error('Escreva o que você quer.'), { status: 400 });
  const cfg = assistantConfig(db);
  if (cfg.limit > 0 && cfg.spentThisMonth >= cfg.limit) {
    throw Object.assign(new Error(`O limite do mês (US$ ${cfg.limit}) foi atingido. Aumente em Mais › Ajustes › Assistente.`), { status: 400 });
  }
  const c = client || makeClient(db);
  let conv = convId ? db.prepare('SELECT * FROM assistant_convs WHERE id = ?').get(Number(convId)) : null;
  if (convId && !conv) throw Object.assign(new Error('Conversa não encontrada.'), { status: 404 });
  if (conv && running.has(conv.id)) throw Object.assign(new Error('O Claude ainda está respondendo.'), { status: 409 });
  if (!conv) {
    const id = Number(db.prepare('INSERT INTO assistant_convs (title) VALUES (?)').run(msg.slice(0, 80)).lastInsertRowid);
    conv = db.prepare('SELECT * FROM assistant_convs WHERE id = ?').get(id);
  }
  const messages = JSON.parse(conv.messages);
  messages.push({ role: 'user', content: [{ type: 'text', text: `[Hoje é ${now().date}]\n${msg}` }] });
  save(db, conv.id, messages, 0);
  const state = { status: 'Pensando', error: null };
  running.set(conv.id, state);
  const done = runLoop(db, c, conv.id, messages, cfg.model, state)
    .catch((e) => { state.error = friendlyError(e); console.error('assistente:', e.message); })
    .finally(() => {
      if (state.error) {
        db.prepare("UPDATE assistant_convs SET messages = json_insert(messages, '$[#]', json(?)) WHERE id = ?").run(JSON.stringify({ role: 'erro', text: state.error }), conv.id);
      }
      running.delete(conv.id);
    });
  return { convId: conv.id, done };
}

function save(db, id, messages, cost) {
  db.prepare("UPDATE assistant_convs SET messages = ?, cost = cost + ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(messages), cost, id);
}

function friendlyError(e) {
  if (e instanceof Anthropic.AuthenticationError) return 'A chave da API do Claude não funcionou. Confira em Mais › Ajustes › Assistente.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'A chave não tem permissão para usar esse modelo.';
  if (e instanceof Anthropic.RateLimitError) return 'Muitos pedidos ao Claude agora. Espere um minuto e tente de novo.';
  if (e instanceof Anthropic.BadRequestError && /credit|billing/i.test(e.message)) return 'Acabou o crédito da API do Claude. Adicione crédito em platform.claude.com.';
  if (e instanceof Anthropic.APIConnectionError) return 'Sem conexão com o Claude. Confira a internet.';
  if (e instanceof Anthropic.APIError) return `O Claude respondeu com erro (${e.status}). Tente de novo.`;
  return e.message || 'Erro no assistente.';
}

async function runLoop(db, client, convId, messages, model, state) {
  const system = systemPrompt(db);
  // The API only takes user/assistant turns: drop the app's own error notes.
  const forApi = () => messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  for (let step = 0; step < MAX_STEPS; step++) {
    state.status = step === 0 ? 'Pensando' : state.status;
    const stream = client.beta.messages.stream({
      model,
      max_tokens: 32000,
      system,
      tools: TOOLS,
      messages: forApi(),
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    const message = await stream.finalMessage();
    const cost = costOf(model, message.usage);
    addSpend(db, cost);
    messages.push({ role: 'assistant', content: message.content });
    save(db, convId, messages, cost);

    if (message.stop_reason === 'refusal') {
      messages.push({ role: 'erro', text: 'O Claude não quis responder esse pedido. Tente explicar de outro jeito.' });
      save(db, convId, messages, 0);
      return;
    }
    if (message.stop_reason === 'pause_turn') continue;
    const uses = message.content.filter((b) => b.type === 'tool_use');
    if (message.stop_reason !== 'tool_use' || !uses.length) return;

    const results = [];
    for (const u of uses) {
      try {
        const r = runTool(db, convId, u);
        state.status = r.label;
        results.push({ type: 'tool_result', tool_use_id: u.id, content: r.content });
      } catch (e) {
        results.push({ type: 'tool_result', tool_use_id: u.id, content: e.message, is_error: true });
      }
    }
    messages.push({ role: 'user', content: results });
    save(db, convId, messages, 0);
  }
  messages.push({ role: 'erro', text: 'O Claude usou muitos passos nessa resposta e parou. Peça para ele continuar.' });
  save(db, convId, messages, 0);
}

// What the screen shows: the person's messages, Claude's text and the proposals, in order.
export function conversationView(db, id) {
  const conv = db.prepare('SELECT * FROM assistant_convs WHERE id = ?').get(id);
  if (!conv) return null;
  const proposals = new Map(db.prepare('SELECT * FROM assistant_proposals WHERE conv_id = ?').all(id).map((p) => [p.tool_use_id, p]));
  const items = [];
  for (const m of JSON.parse(conv.messages)) {
    if (m.role === 'erro') { items.push({ kind: 'erro', text: m.text }); continue; }
    for (const b of m.content || []) {
      if (m.role === 'user' && b.type === 'text') items.push({ kind: 'user', text: b.text.replace(/^\[Hoje é [^\]]+\]\n/, '') });
      if (m.role === 'assistant' && b.type === 'text' && b.text.trim()) items.push({ kind: 'claude', text: b.text });
      if (m.role === 'assistant' && b.type === 'tool_use' && proposals.has(b.id)) items.push({ kind: 'proposta', proposta: proposalView(db, proposals.get(b.id)) });
    }
  }
  const r = running.get(conv.id);
  return { id: conv.id, title: conv.title, cost: Math.round(conv.cost * 1000) / 1000, items, running: r ? r.status : null };
}

export function proposalView(db, p) {
  const changes = JSON.parse(p.changes);
  const batch = p.batch_id ? db.prepare('SELECT id, undone FROM assistant_batches WHERE id = ?').get(p.batch_id) : null;
  return { id: p.id, summary: p.summary, status: batch?.undone ? 'desfeita' : p.status, batchId: batch?.id ?? null, changes };
}

export const isRunning = (id) => running.has(id);
