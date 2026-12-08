# whatsapp-mcp

Servidor MCP pessoal que dá aos agentes do Guima (Claude Code, Hermes, o Reino) **leitura** do WhatsApp
dele e, com trava, **envio**. O servidor entra como **aparelho vinculado** (o mesmo mecanismo do WhatsApp Web)
pela biblioteca [Baileys](https://github.com/WhiskeySockets/Baileys) e roda nesta máquina como serviço do systemd (seção "Rodar na omarchy (local)").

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
| `send_message` | **Travada.** Um texto para um número ou um grupo da allowlist, com menção opcional. Ver "Envio". |
| `send_image` | **Travada.** Uma imagem PNG ou JPEG (até 5 MB), com legenda opcional, para um número. Lê só um nome de arquivo da pasta `<DATA_DIR>/outbox` (sem caminho, sem symlink). Mesma trava, allowlist e limites do `send_message`. |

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
- **Borda (nginx próprio do app).** O deploy instala no app um template nginx (`deploy/nginx-app.conf.ejs`, o
  padrão do CapRover 1.16.0 com 3 mudanças): sobrescreve `X-Forwarded-For` com o IP real, define
  `X-Forwarded-Proto` e acrescenta `X-WA-Proxy-Auth` com um terceiro segredo (`PROXY_SECRET`). O app recusa (403)
  qualquer requisição a `/mcp` e `/link` sem esse segredo: outro container da rede do CapRover que fale direto com
  o app não passa. Só HTTPS (`X-Forwarded-Proto` diferente de `https` → 403). `PUBLIC_HOST` fixa o Host; `Origin`
  diferente de `https://PUBLIC_HOST` → 403. Corpo máximo 1 MB.
- **Borda local (sem `PUBLIC_HOST`).** O servidor escuta em `HOST` (padrão `127.0.0.1`). Cada pedido precisa de Host
  exato `127.0.0.1:<PORT>` ou `localhost:<PORT>` (minúsculas), em qualquer rota. Sem Host, ou com outro, sai 403.
  Na borda local, `/mcp` recusa qualquer cabeçalho `Origin`, porque cliente MCP não envia `Origin`. Cabeçalho
  `Sec-Fetch-Site` diferente de `same-origin` e de `none` gera 403 em `/mcp` e `/link`. Essas recusas saem antes da
  autenticação e não contam no limitador de falhas.
- **Dona única do volume.** Um lease no SQLite garante que só uma instância cria socket, lê, grava ou apaga a
  sessão, pede código de pareamento e envia. Um único ponto do código cria socket, e ele exige o lease antes e
  depois de cada espera. Sem o lease, `/link/open` e `/link/pair` respondem 409. Numa troca de deploy a nova
  instância espera a antiga soltar (ou o lease vencer em 30 s).
- **Vínculo sob janela explícita.** Sem sessão salva, o servidor não conecta e não existe QR. Em `/link`, o botão
  "Abrir janela de vínculo" abre 10 minutos com QR e código de pareamento (1 código por minuto, até 3 por janela).
  A janela fecha sozinha. Um logout nunca reabre a janela sozinho.
- **Vínculo provisório não é sessão.** Ao pedir um código, o Baileys grava o número antes da confirmação no
  celular. Só o `pair-success` (identidade do aparelho assinada) torna a sessão confirmada. Se a janela vence,
  ou o processo reinicia, sem confirmação, o servidor fecha o socket e apaga esses dados provisórios.
- **Conta fixada.** A primeira conta vinculada fica gravada no banco. Se outra conta for vinculada, o servidor a
  desconecta, revoga a época ativa e não grava nada dela. A sessão usa `/data/auth/epochs/<id>`; `CURRENT` aponta
  para a época ativa. A revogação grava `REVOKED` antes de trocar `CURRENT`. Falhas ao remover épocas antigas
  deixam lixo inacessível e geram `auth_gc_failed`.
- **Volume de autenticação sem escrita.** Se o volume não aceitar nem o marcador `REVOKED` nem a troca atômica de
  `CURRENT`, o processo bloqueia novas conexões e registra `auth_revoke_failed`. Ele tenta revogar de novo no
  próximo início ou na abertura de uma janela. Se o volume continuar sem escrita e o processo reiniciar, o ponteiro
  antigo pode continuar apontando para a sessão anterior; restaure a escrita do volume antes de reiniciar.
- **Logs** só com código de evento e campos permitidos: sem corpo de mensagem, nome, número (nem parcial),
  JID, QR, código de pareamento, cabeçalho ou token. O log do Baileys vira só uma linha com o tipo do erro.
- **Saída do processo fechada.** Dependências escrevem direto no console (o libsignal imprime a sessão inteira,
  com chaves, ao girar sessão). No boot, antes de qualquer dependência, `src/quiet.ts` troca todo `console.*`,
  `process.stdout.write`, `process.stderr.write` e o aviso padrão do Node por um contador. Só o nosso logger
  escreve (direto no descritor 1). O log mostra `stray_output` com o tipo e a contagem, nunca o conteúdo.
- **Arquivos:** processo com `umask 077`; épocas em `/data/auth/epochs` (700), arquivos de sessão 600, banco 600;
  usuário não root na imagem.

### Envio

`send_message` só funciona quando **todas** as condições valem:

1. `ALLOW_SEND=true` (padrão `false`).
2. O destino é **um número** (com DDI) ou **o jid exato de um grupo** (`<dígitos>@g.us`) que está em `SEND_ALLOWLIST`.
   LID, nome de grupo e lista de transmissão são recusados. O próprio número do Guima ("mensagem para você") vale se
   `SEND_ALLOWLIST` contém `self` (padrão: `self`).
   Num grupo, `mentions` marca até 5 membros: cada um é um jid de membro (`@s.whatsapp.net` ou `@lid`), lido na hora
   do grupo, e o texto contém `@<dígitos>` de cada um. Menção fora de grupo ou de quem não é membro é recusada.
3. Limites: `SEND_RATE_PER_MIN` (5), `SEND_RATE_PER_HOUR` (20), `SEND_RATE_PER_DAY` (50). A contagem fica no banco,
   então um restart não zera. Um envio por vez, com atraso aleatório de 1 a 4 s. Sem nova tentativa automática.

Quem liga o envio é o Guima, no painel do CapRover (env vars do app), seguido de "Save & Update".

### Antiban (risco de bloqueio)

O servidor usa a parte defensiva do `baileys-antiban` 3.8.1, em versão exata. Ele segura a reconexão automática com risco alto.
Ele limita o ritmo do envio. Não usa proxy nem webhook. Detalhes, limites e auditoria: [docs/antiban.md](docs/antiban.md).

## Rodar na omarchy (local)

O servidor também roda nesta máquina, como serviço de usuário do systemd. Este caminho não usa o CapRover.

**Requisitos:** Linux com `systemd --user` ativo; Node 22.13 ou mais novo no PATH; `git`, `npm`, `curl`, `ss`
(iproute2) e `systemd-run`. A porta 3210 precisa estar livre. Use `PORT=<porta>` para outra.

**Instalar:**

```bash
scripts/instalar_local.sh
```

O script compila o checkout e monta a release em `~/.local/lib/whatsapp-mcp/releases/<sha>`. Depois troca o link
`current` de forma atômica e mantém só as duas releases mais novas. Cria os tokens em `~/.config/whatsapp-mcp/`
(modo 600) só se faltarem. Grava o env do serviço e a unit em `~/.config/systemd/user/whatsapp-mcp.service`. Espera
o `/healthz` por até 90 s. Rodar de novo é seguro: os tokens não mudam e o serviço só reinicia.

**Status:**

```bash
scripts/status_local.sh
```

Mostra o estado do serviço, o `/healthz`, o `whatsapp_status` (só estado, envio e contagens) e a memória atual e o
pico. Acusa quando o node da unit sumiu, por exemplo depois de um upgrade do mise. Nesse caso, rode o instalador de novo.

**Parear (o dono roda):**

```bash
scripts/parear_local.sh
```

O script confere se o serviço está em `awaiting_link`, abre a janela de vínculo e pede o número com DDI pelo teclado,
sem eco. A saída é só o código de 8 caracteres. No celular: WhatsApp > **Aparelhos conectados** > **Conectar um
aparelho** > **Conectar com número de telefone**. A janela dura 10 minutos.

**Registrar nos clientes MCP:** o endereço é local e o token vem do arquivo. Não cole o token no comando.

```bash
claude mcp add --transport http whatsapp http://127.0.0.1:3210/mcp \
  --header "Authorization: Bearer $(cat ~/.config/whatsapp-mcp/mcp-token)"
```

No Hermes, use `url: http://127.0.0.1:3210/mcp` e, em `headers`, `Authorization: "Bearer <conteúdo de ~/.config/whatsapp-mcp/mcp-token>"`.

**Reverter:**

```bash
systemctl --user disable --now whatsapp-mcp
rm -rf ~/.local/share/whatsapp-mcp
```

`rm -rf ~/.local/share/whatsapp-mcp` apaga também o `antiban.json` (estado do antiban, com os chats conhecidos), além da sessão e do banco. Os tokens ficam em `~/.config/whatsapp-mcp`. Apague essa pasta também se quiser zerar tudo.

Isso desvincula só no servidor. O aparelho segue listado no celular até você removê-lo em **Aparelhos conectados**.

## Variáveis de ambiente

| Variável | Padrão | Uso |
|---|---|---|
| `MCP_TOKEN` | obrigatória (≥ 32) | Bearer do `/mcp` |
| `LINK_TOKEN` | obrigatória (≥ 32, diferente) | senha do `/link` |
| `PUBLIC_HOST` | obrigatória com proxy | host público esperado (o deploy preenche) |
| `PROXY_SECRET` | obrigatória com proxy (≥ 32) | segredo que só o nginx do app envia (o deploy preenche) |
| `HOST` | `127.0.0.1` | endereço de escuta; com `PUBLIC_HOST` vazio, a borda local (Host exato) vale |
| `PORT` | `3000` | porta de escuta (a instalação local usa `3210`) |
| `DATA_DIR` | `/data` | sessão e banco |
| `ALLOW_SEND` | `false` | liga o envio |
| `SEND_ALLOWLIST` | `self` | números e jids de grupo separados por vírgula, e `self` |
| `SEND_RATE_PER_MIN` / `_HOUR` / `_DAY` | 5 / 20 / 50 | limites de envio |
| `RETENTION_DAYS` | `0` | 0 = guardar tudo; N = apagar mensagens mais velhas que N dias |
| `TZ_OUT` | `America/Sao_Paulo` | fuso das datas na saída |
| `TRUST_PROXY` | `true` | atrás do nginx do app; `false` só para rodar local |

## Alternativa: CapRover (não usada)

Caminho antigo, mantido como referência. Hoje o servidor roda na omarchy.

Pré-requisito: `~/.config/caprover-personal/personal.env` (600) com `CAPROVER_URL` e `CAPROVER_PASSWORD`.

```bash
python3 scripts/deploy_caprover.py --gerar-tokens   # cria ~/.config/whatsapp-mcp/{mcp-token,link-token,proxy-secret} (600)
python3 scripts/deploy_caprover.py --dry-run
python3 scripts/deploy_caprover.py                  # cria/atualiza o app, build no host, HTTPS e verificação
python3 scripts/deploy_caprover.py --so-verificar   # --sem-xff pula a prova que bloqueia o seu IP por 5 min
```

A verificação prova, sem vínculo: `/healthz` 200, http→https, `/mcp` 401 sem token / com token errado / com o
token do `/link`, `initialize` e `tools/list` (8) com o token, `whatsapp_status = awaiting_link` e envio desligado,
`/link` 401/200 e sem QR, `Origin http://` 403, cabeçalho de proxy forjado de fora sobrescrito, XFF forjado não
muda a chave do limitador (o seu IP leva 429 por 5 min), e os logs do app sem nenhum segredo nem o canário enviado.

O script mexe só no app `whatsapp-mcp`: `instanceCount = 1` (duas instâncias na mesma sessão derrubam uma à outra),
porta 3000, volume `whatsapp-mcp-data` em `/data`, HTTPS forçado, nginx próprio do app com o segredo do proxy. Ele nunca imprime senha nem token, e o tar do
build leva só arquivos versionados.

## Vincular o WhatsApp

Na instalação local, use `scripts/parear_local.sh` (seção "Rodar na omarchy (local)"). Os passos abaixo são do CapRover.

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
- **Trocar um segredo:** apague o arquivo em `~/.config/whatsapp-mcp/`, rode `--gerar-tokens` e o deploy. Se for o
  `mcp-token`, atualize os clientes MCP.
- **Trocar de conta do WhatsApp:** apague o volume `whatsapp-mcp-data` no CapRover (perde o histórico guardado) e vincule de novo.
- **"Reconexão parada"** em `/link`: outro cliente assumiu a sessão ou a conta foi bloqueada. Veja os logs e faça redeploy.

## Desenvolvimento

```bash
npm ci
npm test          # vitest; sem rede externa (test/net-guard.mjs bloqueia DNS e TCP fora do loopback,
                  # inclusive no processo real que test/process.test.ts sobe a partir de dist/)
npm run typecheck
npm run build
```

Os testes usam um socket Baileys falso e dados sintéticos. Nunca coloque mensagem, número ou sessão real em
teste, commit ou relatório.

## Fora do escopo da v1

OAuth (uso pelo claude.ai web), várias contas, download de mídia, webhooks, API oficial do WhatsApp Business,
`mark_read`.
