# Finanças

Controle financeiro pessoal: um app para o celular (PWA) que mostra o que entrou, o que foi gasto de verdade e o que está guardado. Ele lê extratos e faturas em OFX, CSV e PDF.

A regra central do app: **dinheiro que vai para a caixinha ou para outra conta sua não é gasto**. Cada lançamento tem um destes tipos:

| Tipo | Exemplo | Conta como gasto? |
| --- | --- | --- |
| Entrou | salário, Pix recebido de outra pessoa | não (é entrada) |
| Gastou | compras, contas, fatura do cartão paga | **sim** |
| Caixinha | aplicação ou resgate de caixinha/RDB, Nu Reserva, cripto | não |
| Entre minhas contas | Pix da Nubank para a Caixa, da Nu Empresas para a conta pessoal | não |

## O que tem

- **Início**: quanto você tem hoje (conta + caixinhas), um resumo do mês em uma frase, previsão até o fim do mês, o que entrou e o que saiu das caixinhas (com o saldo de cada uma), gastos por categoria e o ano.
- **Calendário** (em Início e em Mais): o mês em dias, com o que saiu em vermelho e o que entrou em verde. O que já passou vem do Extrato; o que ainda vai sair ou entrar vem de Contas, com a borda tracejada. Toque em um dia para ver cada valor. Caixinhas, transferências entre suas contas e vale alimentação ficam de fora.
- **Ajuda à família** (em Início e em Mais): quanto foi para cada pessoa, por mês e no ano, e o que voltou. Conta o que está na categoria Família.
- **Minha reserva** (em Início e em Mais): quanto já está guardado, a meta de cada mês e quando a reserva fica pronta. O valor que cabe guardar sai da renda em Contas menos as contas fixas e a média real dos últimos 7 meses fechados, sem contar obra, móveis e pagamentos a partir de R$ 2.000. Em **Ajustar** dá para mudar a renda, o valor por mês, a meta e contas novas previstas. Cripto fica de fora.
- **Extrato**: lançamentos do mês por dia, com busca e filtros. Toque em um lançamento para corrigir tipo, categoria, valor ou data. No fim da lista, **Limpar este mês e importar de novo** apaga os lançamentos do mês (e, se você marcar, as faturas que vencem nele), reabre as contas que o extrato tinha marcado, devolve as caixinhas e busca de novo no Gmail. Dá para desfazer.
- **Importar**: envie o arquivo do banco (ou compartilhe direto do app do banco pelo Android). O app sugere tipo e categoria, aprende com as suas correções e deixa de fora o que já foi lançado. Cada importação pode ser desfeita.
- **Contas**: o que você espera pagar e receber no mês (a previsão). O Extrato é o que aconteceu: ao importar o extrato, o app liga cada pagamento e cada entrada à conta ou ao salário previsto e marca como pago/recebido, sem lançar nada duas vezes. Marcar à mão não escreve no Extrato: a conta fica aguardando o extrato, ou você escolhe o lançamento que a pagou. Três dias antes de o mês começar, o app cria as contas fixas dele, sem repetir as que já estão lá. Gastos extras, parcelas e impostos ficam de fora, e a fatura do cartão entra só com as parcelas já compradas (ou "valor a definir").
- **Assistente (Claude)**: diga, escrevendo ou falando, o que está errado ("essa compra está duas vezes", "a parcela do carro está no mês errado") e o Claude procura nos dados, explica e prepara a correção. Nada muda sem você aplicar, e cada aplicação pode ser desfeita.
- **Mais**: caixinhas e metas, patrimônio, faturas dos cartões por categoria, mês a mês, backup e ajustes.

Formatos lidos:

- **OFX** de qualquer banco (conta ou cartão), incluindo Nubank, Nu Empresas, Caixa, Santander e BTG.
- **CSV** do Nubank: conta (`Data,Valor,Identificador,Descrição`) e cartão (`date,title,amount`). Outros CSV com colunas de data e valor também funcionam.
- **PDF** com texto: faturas da Caixa e do Santander e extratos com linhas de data e valor. PDF escaneado (imagem) não tem texto e é recusado com uma mensagem.

## Como é feito

Quase sem dependências: Node 22 com o SQLite embutido (`node:sqlite`), um servidor HTTP próprio e a interface em JavaScript puro (módulos ES), com service worker e manifest para instalar no celular. O único pacote do servidor é o SDK do Claude (`@anthropic-ai/sdk`), para o assistente; o Electron só entra no app de PC.

```
server/           API, login e banco
  importers/      leitura de OFX, CSV e PDF + sugestão de categoria
  assistant/      assistente: conversa com o Claude, verificações, sugestões e desfazer
desktop/          app de PC (Electron)
public/           o app (HTML, CSS, JS, service worker, ícones)
test/             testes com dados inventados
```

O banco fica em `data/financas.db` (ou em `DB_FILE`). Extratos, backups, o banco e o `.env` estão no `.gitignore`: **nenhum dado financeiro vai para o repositório**.

## App de PC (Windows)

O Finanças também é um programa de PC (Electron): abre numa janela própria, fica na bandeja do Windows e pode iniciar junto com o PC.

- **Instalar:** baixe `Financas-Setup-1.0.N.exe` da última versão em [Releases](https://github.com/Ygor-Santts/gestao-financeira/releases/latest) e abra.
- **Começa com o Windows** (escondido na bandeja), para receber atualizações e manter o celular funcionando. Dá para desligar em **Iniciar com o Windows** na bandeja.
- **Atualização automática:** cada mudança que entra no `main` vira uma versão nova em Releases (workflow **App de PC**). O app confere a cada 30 minutos, baixa sozinho e pergunta se pode reiniciar; com a janela fechada, ele se atualiza sem perguntar. Na bandeja: **Procurar atualização**.
- **Seus dados:** ao abrir, o app procura o Finanças que já roda neste PC (o Docker, em `http://localhost:8080`). Se achar, mostra ele, com os mesmos dados. Se não achar, roda o servidor dentro do próprio app, com o banco em `%APPDATA%\Finanças\dados`. Na bandeja, **Abrir pasta de dados** mostra onde fica. Para trazer os dados do Docker, baixe um backup lá (**Mais › Backup**) e restaure no app.
- **Celular:** com o servidor dentro do app, ele atende na porta 8080 como o Docker. A senha para entrar pelo celular aparece na bandeja, em **Usar no celular…**. No PC, a janela entra sozinha.
- **Ajustes do app de PC:** o arquivo `config.json` na pasta de dados tem `modo` (`auto`, `interno` ou `externo`), `endereco` do Docker, `porta` e `senha`. Um `.env` na mesma pasta (com `GMAIL_EMAIL`, `GMAIL_SENHA_APP`…) liga o Gmail no modo interno.
- O instalador já traz o `pdftotext`, para ler faturas em PDF.

Para rodar a partir do código: `npm install` e `npm run desktop`. Para gerar o instalador num Windows: `npm run dist:win`.

## Assistente (Claude)

Em **Mais › Assistente**. O Claude consulta os dados (só leitura), usa as verificações do app (duplicatas, parcelas fora do mês, transferências entre suas contas contadas como gasto, compras do cartão que também caíram no extrato, contas pagas sem lançamento…) e devolve uma lista de mudanças com o antes e o depois. Você desmarca o que não quiser e aplica. Antes de aplicar, o app faz um backup; depois, **Desfazer** volta tudo como estava.

- **Verificação rápida** roda as verificações do app sem chamar o Claude, sem custo.
- **Chave:** o assistente usa a API do Claude, cobrada à parte da assinatura do claude.ai. Crie uma chave em <https://platform.claude.com/settings/keys> (com crédito na conta) e cole em **Mais › Ajustes › Assistente**. Ela fica só no banco deste computador e é apagada das cópias de backup. Também dá para usar a variável `ANTHROPIC_API_KEY`.
- **Custo:** cada conversa mostra quanto custou. Há um limite por mês (US$ 10 por padrão) e a escolha entre Claude Opus 5.5 e Claude Sonnet 5.5 (metade do preço).
- **Voz:** no PC, aperte **Win + H** na caixa de mensagem e fale. No celular, use o microfone do teclado.
- O que vai para a Anthropic: o que o Claude pede para ver (datas, descrições, valores, contas, categorias). Senhas, a chave e os e-mails não vão.

## Rodar no seu computador

O app roda inteiro numa máquina sua: um processo (ou um container) e um arquivo de banco. Ele não depende de nenhum outro sistema.

### Com Docker (recomendado para deixar ligado)

```bash
cp .env.example .env        # e troque a senha
docker compose up -d --build
```

Abra `http://localhost:8080`. O container volta sozinho quando o PC reinicia (`restart: unless-stopped`) e o banco fica no volume `financas_data`.

```bash
docker compose logs -f      # ver o log
docker compose restart      # reiniciar
docker compose down         # parar (os dados ficam no volume)
git pull && docker compose up -d --build   # atualizar
```

### Sem Docker

Precisa do Node 22.13 ou mais novo e, para ler faturas em PDF, do `pdftotext` (pacote `poppler-utils` no Linux, `brew install poppler` no Mac).

```bash
npm install --omit=dev                # uma vez (o SDK do Claude)
FINANCAS_SENHA=uma-senha npm start     # http://localhost:8080
npm run dev                            # recarrega ao salvar
npm test
```

## Usar no celular

- **Na mesma rede Wi-Fi:** abra `http://IP-DO-PC:8080` no navegador do celular (o IP aparece com `ip addr` no Linux ou `ipconfig` no Windows). Já dá para usar tudo.
- **Para instalar como app e usar fora de casa:** o celular só instala o PWA (ícone na tela inicial, abrir offline, compartilhar extrato direto do app do banco) num endereço **HTTPS**. O jeito mais simples é o [Tailscale](https://tailscale.com), de graça para uso pessoal:
  1. instale o Tailscale no PC e no celular, com a mesma conta;
  2. no PC: `tailscale serve --bg 8080`;
  3. ele mostra um endereço `https://NOME-DO-PC.SEU-TAILNET.ts.net`, que só os seus aparelhos acessam. Abra-o no celular e use **Adicionar à tela inicial**.

  Assim nenhuma porta fica aberta para a internet.

## Primeiro uso

Entre com a senha, vá em **Mais › Backup › Restaurar** e escolha o arquivo de dados inicial (exportado da planilha). Depois é só importar os extratos novos em **Importar**.

## Extratos direto do Gmail

O app confere o Gmail a cada 30 minutos e traz os anexos OFX, CSV ou PDF:

- dos remetentes cadastrados em **Mais › Ajustes** (por padrão, o Nubank: `todomundo@nubank.com.br`);
- dos e-mails que **você manda para você mesmo** com o arquivo anexo. Isso serve para faturas do Santander e da Caixa: encaminhe ou envie o PDF para o seu próprio e-mail.

Eles aparecem em **Importar › Chegaram por e-mail**, prontos para conferir e confirmar. Nada é lançado sem você confirmar. O app só lê os e-mails: não apaga e não marca nada como lido.

Para ligar:

1. A conta Google precisa ter a **verificação em duas etapas** ativa.
2. Crie uma **senha de app** em <https://myaccount.google.com/apppasswords> (nome: "Finanças"). O Google mostra 16 letras.
3. No `.env`, preencha `GMAIL_EMAIL` com o seu e-mail e `GMAIL_SENHA_APP` com essas 16 letras (com ou sem espaços).
4. Rode `docker compose up -d`. Em **Importar**, use **Buscar agora** para testar.

Faturas em PDF com senha: cadastre a senha em **Mais › Ajustes › Senhas de PDF**.

## Avisos no celular

Em **Mais › Ajustes › Ligar avisos neste aparelho** (com o app aberto pelo endereço `https://…ts.net`). Chegam:

- às 9h, as contas que vencem em até 3 dias ou estão atrasadas;
- quando chega um extrato novo pelo Gmail;
- no dia 1, o resumo do mês que fechou.

No iPhone, os avisos só funcionam com o app instalado na tela de início.

## Backup

- **Automático:** todo dia às 3h o app grava na pasta `backups` do projeto um JSON (que pode ser restaurado no app) e uma cópia do banco. Ficam os últimos 30 dias. Também dá para baixar pela tela **Mais › Backup**.
- **Na nuvem:** preencha `PASTA_BACKUP_NUVEM` no `.env` com uma pasta sincronizada (por exemplo, uma pasta do Google Drive para computador). O script de atualização automática copia os backups para lá.
- **Manual:** **Mais › Backup › Baixar backup**.

## Atualização automática

Uma tarefa confere o GitHub a cada 10 minutos. Quando há versão nova **que passou nos testes**, ela faz um backup, atualiza e confere se o app voltou. Se não voltar, retorna sozinha para a versão anterior e não tenta mais aquela versão. Ela também sobe o app se ele estiver parado, por exemplo depois de reiniciar o PC.

Para ligar, uma vez, **no terminal do Ubuntu (WSL)**, dentro da pasta do projeto:

```bash
cd ~/workspace/gestao-financeira      # a pasta onde está o projeto
bash scripts/instalar-atualizacao.sh
```

- **No Windows com WSL:** cria a tarefa "Financas - atualizar" no Agendador de Tarefas do Windows. Ela chama o script dentro do Ubuntu sem abrir janela e funciona com o terminal fechado. No Docker Desktop, deixe ligados **Start Docker Desktop when you sign in** e a integração com o Ubuntu (**Settings › Resources › WSL integration**).
- **Em um Linux comum:** usa o cron.

O que a tarefa fez fica em `logs/atualizar.log`. Para desligar: `bash scripts/desinstalar-atualizacao.sh`.

Para a cópia na nuvem (`PASTA_BACKUP_NUVEM`), use o caminho da pasta como o Ubuntu a vê, por exemplo `/mnt/c/Users/SEU_USUARIO/Google Drive/Financas`.

## Segurança

- Uma senha só, verificada com scrypt; depois de 5 erros o login espera cada vez mais.
- Sessão em cookie `HttpOnly`, `Secure` e `SameSite=Lax`, assinado com uma chave gerada no primeiro uso.
- Cabeçalhos de segurança (CSP sem scripts de terceiros, `X-Frame-Options: DENY`) e `noindex` para buscadores.
