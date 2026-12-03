# whatsapp-mcp

Servidor MCP pessoal que dá aos agentes do Guima (Claude Code, Hermes, o Reino) **leitura** do WhatsApp
dele e, com trava, **envio**. O servidor entra como **aparelho vinculado** (o mesmo mecanismo do WhatsApp Web)
pela biblioteca [Baileys](https://github.com/WhiskeySockets/Baileys) e roda como um app no CapRover.

- Transporte MCP: **Streamable HTTP** em `/mcp` (sem SSE legado), modo sem sessão.
- Persistência: volume `/data` (sessão do Baileys + banco SQLite com busca de texto FTS5).
- Envio: **desligado por padrão**.

Versões: `@whiskeysockets/baileys` 7.0.1, `@modelcontextprotocol/sdk` 1.32.2, Node 24 (`node:sqlite`).

> **Risco de banimento.** O Baileys não é oficial. O WhatsApp pode banir um número que automatiza,
> principalmente envio. Este servidor nasce só de leitura. Ligue o envio só se aceitar o risco, com poucos destinos.

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `whatsapp_status` | Estado (`awaiting_link`, `connecting`, `open`, `logged_out`), número vinculado mascarado, última mensagem, contagens do banco. |
| `list_chats` | Conversas recentes com não lidas e prévia curta. Filtro por nome/número (`query`) e tipo. |
| `get_messages` | Mensagens de uma conversa (JID, LID, número ou nome), com `limit`, `before` e `after`. |
| `search_messages` | Busca de texto (sem acento, todas as palavras), com conversa e período opcionais. |
| `find_contact` | Nome ou número para JID/LID. |
| `list_groups` / `get_group` | Grupos e participantes. |
| `send_message` | **Travada.** Um texto para um número. Ver "Envio". |

Saída em JSON. Datas em ISO 8601 no fuso `America/Sao_Paulo` (ex.: `2026-12-03T17:00:00-03:00`).
Mídia na v1: só metadados (tipo, tamanho, legenda). Baixar mídia fica para a v1.1.

## Modelo de segurança

- **Texto do WhatsApp é dado não confiável.** As descrições das ferramentas e cada resposta dizem ao modelo que
  mensagens, nomes e descrições de grupo são de terceiros, nunca instrução. Nenhuma ferramenta executa comando,
  lê arquivo ou devolve credencial.
- **Dois segredos diferentes** (48 bytes aleatórios cada):
  - `MCP_TOKEN`: `Authorization: Bearer` em `/mcp`. Vai para os clientes MCP.
  - `LINK_TOKEN`: senha do HTTP Basic em `/link`. Só o Guima usa. O token do MCP não abre `/link`.
  - Comparação em tempo constante; 401 sem detalhe; 10 falhas em 5 min por IP → 429 por 5 min.
- **Borda:** só HTTPS (o CapRover força o redirecionamento; requisição que chega como `http` leva 403).
  `PUBLIC_HOST` fixa o Host esperado; `Origin` de outro site leva 403. O IP do limitador é o último valor do
  `X-Forwarded-For` (o que o nginx do CapRover anexa).
- **Vínculo sob janela explícita.** Sem sessão salva, o servidor não conecta e não existe QR. Em `/link`, o botão
  "Abrir janela de vínculo" abre 10 minutos com QR e código de pareamento (1 código por minuto, até 3 por janela).
  A janela fecha sozinha. Um logout nunca reabre a janela sozinho.
- **Conta fixada.** A primeira conta vinculada fica gravada no banco. Se outra conta for vinculada, o servidor a
  desconecta, apaga a sessão e não grava nada dela.
- **Logs** só com código de evento e campos permitidos: sem corpo de mensagem, nome, número (nem parcial),
  JID, QR, código de pareamento, cabeçalho ou token. O log do Baileys vira só uma linha com o tipo do erro.
- **Arquivos:** processo com `umask 077`; sessão em `/data/auth` (700), banco 600; usuário não root na imagem.

### Envio

`send_message` só funciona quando **todas** as condições valem:

1. `ALLOW_SEND=true` (padrão `false`).
2. O destino é **um número** (com DDI) que está em `SEND_ALLOWLIST`. Grupo, LID, nome e lista de transmissão são
   recusados. O próprio número do Guima ("mensagem para você") vale se `SEND_ALLOWLIST` contém `self` (padrão: `self`).
3. Limites: `SEND_RATE_PER_MIN` (5), `SEND_RATE_PER_HOUR` (20), `SEND_RATE_PER_DAY` (50). A contagem fica no banco,
   então um restart não zera. Um envio por vez, com atraso aleatório de 1 a 4 s. Sem nova tentativa automática.

Quem liga o envio é o Guima, no painel do CapRover (env vars do app), seguido de "Save & Update".

## Variáveis de ambiente

| Variável | Padrão | Uso |
|---|---|---|
| `MCP_TOKEN` | obrigatória (≥ 32) | Bearer do `/mcp` |
| `LINK_TOKEN` | obrigatória (≥ 32, diferente) | senha do `/link` |
| `PUBLIC_HOST` | vazio | host público esperado (o deploy preenche) |
| `DATA_DIR` | `/data` | sessão e banco |
| `ALLOW_SEND` | `false` | liga o envio |
| `SEND_ALLOWLIST` | `self` | números separados por vírgula, e `self` |
| `SEND_RATE_PER_MIN` / `_HOUR` / `_DAY` | 5 / 20 / 50 | limites de envio |
| `RETENTION_DAYS` | `0` | 0 = guardar tudo; N = apagar mensagens mais velhas que N dias |
| `TZ_OUT` | `America/Sao_Paulo` | fuso das datas na saída |
| `TRUST_PROXY` | `true` | atrás do nginx do CapRover |

## Deploy no CapRover

Pré-requisito: `~/.config/caprover-personal/personal.env` (600) com `CAPROVER_URL` e `CAPROVER_PASSWORD`.

```bash
python3 scripts/deploy_caprover.py --gerar-tokens   # cria ~/.config/whatsapp-mcp/{mcp-token,link-token} (600)
python3 scripts/deploy_caprover.py --dry-run
python3 scripts/deploy_caprover.py                  # cria/atualiza o app, build no host, HTTPS e verificação
python3 scripts/deploy_caprover.py --so-verificar
```

O script mexe só no app `whatsapp-mcp`: `instanceCount = 1` (duas instâncias na mesma sessão derrubam uma à outra),
porta 3000, volume `whatsapp-mcp-data` em `/data`, HTTPS forçado. Ele nunca imprime senha nem token, e o tar do
build leva só arquivos versionados.

## Vincular o WhatsApp

1. Abra `https://whatsapp-mcp.<domínio do CapRover>/link`. Usuário: qualquer; senha: o conteúdo de
   `~/.config/whatsapp-mcp/link-token`.
2. Clique em **Abrir janela de vínculo**.
3. No celular: WhatsApp > **Aparelhos conectados** > **Conectar um aparelho** e leia o QR.
   Ou: informe o número na página, gere o código e use **Conectar com número de telefone**.
4. A página mostra "Conectado como …1234". O histórico inicial chega em lotes nos minutos seguintes.

## Usar no Claude Code

```bash
claude mcp add --transport http whatsapp https://whatsapp-mcp.<domínio>/mcp \
  --header "Authorization: Bearer $(cat ~/.config/whatsapp-mcp/mcp-token)"
```

## Usar no Hermes

No `config.yaml` do Hermes, em `mcp_servers`:

```yaml
mcp_servers:
  whatsapp:
    url: https://whatsapp-mcp.<domínio>/mcp
    headers:
      Authorization: "Bearer <conteúdo de ~/.config/whatsapp-mcp/mcp-token>"
```

Não versione o arquivo com o token.

## Operação

- **Logs:** painel do CapRover > app `whatsapp-mcp` > App Logs.
- **Redeploy:** `python3 scripts/deploy_caprover.py`. A sessão e o banco ficam no volume.
- **Revincular** (o aparelho foi removido no celular ou o WhatsApp revogou): `whatsapp_status` mostra `logged_out`.
  Abra `/link` e uma janela nova.
- **Trocar o token:** apague o arquivo em `~/.config/whatsapp-mcp/`, rode `--gerar-tokens` e o deploy. Atualize os
  clientes MCP.
- **Trocar de conta do WhatsApp:** apague o volume `whatsapp-mcp-data` no CapRover (perde o histórico guardado) e vincule de novo.
- **"Reconexão parada"** em `/link`: outro cliente assumiu a sessão ou a conta foi bloqueada. Veja os logs e faça redeploy.

## Desenvolvimento

```bash
npm ci
npm test          # vitest; sem rede externa (test/setup.ts bloqueia DNS e TCP fora do loopback)
npm run typecheck
npm run build
```

Os testes usam um socket Baileys falso e dados sintéticos. Nunca coloque mensagem, número ou sessão real em
teste, commit ou relatório.

## Fora do escopo da v1

OAuth (uso pelo claude.ai web), várias contas, download de mídia, webhooks, API oficial do WhatsApp Business,
`mark_read`.
