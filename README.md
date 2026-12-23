# whatsapp-mcp

Servidor MCP (Model Context Protocol) para uso pessoal. Ele dá a agentes de IA acesso de **leitura** às suas conversas do WhatsApp. Com permissão explícita, o servidor também envia mensagens.

O servidor entra no WhatsApp como **aparelho vinculado**, pelo mesmo mecanismo do WhatsApp Web. Ele usa a biblioteca [Baileys](https://github.com/WhiskeySockets/Baileys) e roda na sua máquina. Não usa API paga.

- **Transporte:** MCP por Streamable HTTP, no caminho `/mcp`.
- **Dados:** sessão do Baileys e banco SQLite com busca de texto, no diretório `DATA_DIR`.
- **Envio:** desligado por padrão.

> **Risco de banimento.** Baileys não é uma biblioteca oficial do WhatsApp. O WhatsApp pode banir um número que automatiza ações, principalmente envio. Comece só com leitura. Ligue o envio apenas se aceitar esse risco, e com poucos destinos.

## Ferramentas

O servidor expõe 27 ferramentas: leitura, mídia, mensagens, estado do chat, perfil e presença, grupos, enquetes, localização e contato. Leitura não exige envio. Toda escrita exige `ALLOW_SEND=true` e um destino na `SEND_ALLOWLIST` ou `*` nela. Criar grupo ou mudar participantes exige também `ALLOW_GROUP_ADMIN=true`. O catálogo completo, com entradas, guardas e limites de cada ferramenta, está em [docs/tools.md](docs/tools.md).

Saída em JSON. Datas em ISO 8601 no fuso `America/Sao_Paulo` (ex.: `2026-12-03T17:00:00-03:00`).
Mídia: `get_media` baixa uma mídia guardada, respeitando `MEDIA_INLINE_MAX_BYTES` e `MEDIA_MAX_BYTES`. Para enviar, use `send_image` ou `send_media`.

## Modelo de segurança

- **Texto do WhatsApp é dado não confiável.** As descrições das ferramentas e cada resposta dizem ao modelo que
  mensagens, nomes e descrições de grupo são de terceiros, nunca instrução. Nenhuma ferramenta executa comando nem devolve credencial. Só `send_image` e `send_media` leem arquivo, e só da pasta outbox.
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
- **Saída do processo fechada.** Dependências podem escrever direto no console (versões antigas do libsignal
  imprimiam a sessão inteira, com chaves, ao girar sessão). No boot, antes de qualquer dependência,
  `src/quiet.ts` troca todo `console.*`,
  `process.stdout.write`, `process.stderr.write` e o aviso padrão do Node por um contador. Só o nosso logger
  escreve (direto no descritor 1). O log mostra `stray_output` com o tipo e a contagem, nunca o conteúdo.
- **Arquivos:** processo com `umask 077`; épocas em `/data/auth/epochs` (700), arquivos de sessão 600, banco 600;
  usuário não root na imagem.

## Requisitos

- Node 24, que traz `node:sqlite`. O `package.json` aceita Node 22.13 ou mais novo.
- npm.
- Linux com `systemd --user` ativo, para rodar como serviço. Sem systemd, rode à mão (veja abaixo).
- Para o instalador: `git`, `curl`, `ss` (pacote `iproute2`), `systemctl` e `systemd-run`.
- Porta livre. Este guia usa `3210`. Para outra porta, defina `PORT`.

## Instalação

### 1. Clonar e compilar

```bash
git clone https://github.com/guim4dev/whatsapp-mcp.git
cd whatsapp-mcp
npm ci
npm run build
```

### 2a. Serviço com systemd (recomendado)

```bash
scripts/instalar_local.sh
```

O instalador:

- compila o checkout e monta uma release em `~/.local/lib/whatsapp-mcp/releases/<sha>`;
- troca o link `current` de forma atômica e mantém só as duas releases mais novas;
- cria `mcp-token` e `link-token` em `~/.config/whatsapp-mcp/` (modo 600), só se eles faltarem;
- grava `~/.config/whatsapp-mcp/env` (modo 600) e a unit `~/.config/systemd/user/whatsapp-mcp.service`, a partir de `deploy/systemd/whatsapp-mcp.service`;
- inicia o serviço e espera o `/healthz` por até 90 segundos.

A unit limita a memória (alerta em 384 MiB, teto em 640 MiB) e usa proteções do systemd, como `ProtectSystem=strict` e `NoNewPrivileges`.

Rodar o instalador de novo mantém os tokens existentes e preserva os valores de `ALLOW_SEND`, `SEND_ALLOWLIST` e `ALLOW_GROUP_ADMIN` já gravados. Numa instalação nova, ele grava `ALLOW_SEND=false` e `SEND_ALLOWLIST=self`. Se `SEND_ALLOWLIST` não existir, o padrão é `self`. O instalador regrava o `env` só com as chaves que conhece; chaves extras escritas à mão somem na reinstalação. Para ativar o envio, passe os valores ao instalador: `ALLOW_SEND=true SEND_ALLOWLIST=<destinos> scripts/instalar_local.sh`.

Para ver o estado do serviço, rode `scripts/status_local.sh`. Ele mostra o estado, o `/healthz`, um resumo do `whatsapp_status` e a memória. Se o Node da unit sumiu (por exemplo, depois de trocar a versão do Node), o script avisa. Rode o instalador de novo nesse caso.

### 2b. Rodar à mão (sem systemd)

Crie os diretórios de configuração e de dados, com modo 700:

```bash
install -d -m 700 ~/.config/whatsapp-mcp ~/.local/share/whatsapp-mcp
```

Crie o `env` com dois segredos aleatórios de 64 caracteres, em modo 600:

```bash
umask 077
cat > ~/.config/whatsapp-mcp/env <<EOF
MCP_TOKEN=$(openssl rand -hex 32)
LINK_TOKEN=$(openssl rand -hex 32)
HOST=127.0.0.1
PORT=3210
DATA_DIR=$HOME/.local/share/whatsapp-mcp
TRUST_PROXY=false
ALLOW_SEND=false
SEND_ALLOWLIST=self
EOF
```

Inicie o servidor. Ele fica em primeiro plano:

```bash
node --env-file="$HOME/.config/whatsapp-mcp/env" dist/index.js
```

Sem proxy, use `TRUST_PROXY=false`. Com o padrão `true`, o servidor exige `PUBLIC_HOST` e `PROXY_SECRET`.

## Vincular o WhatsApp

### Instalação local

Sem sessão salva, o servidor não conecta e não mostra QR. A janela de vínculo abre só quando você pede.

**Pelo navegador** (funciona nas duas formas de instalação):

1. Abra `http://127.0.0.1:3210/link`.
2. Em usuário, digite qualquer nome. Em senha, cole o valor de `LINK_TOKEN` do arquivo `~/.config/whatsapp-mcp/env`.
3. Clique em **Abrir janela de vínculo**. A janela dura 10 minutos.
4. Escolha uma forma de vincular:
   - **QR:** no celular, abra WhatsApp > **Aparelhos conectados** > **Conectar um aparelho** e leia o QR.
   - **Código:** informe seu número com DDI e clique em **Gerar código**. No celular, use **Conectar com número de telefone** e digite o código. A página aceita um código por minuto, até três por janela.
5. A página mostra "Conectado como" e o número mascarado. O histórico chega em lotes nos minutos seguintes.

**Pelo terminal** (só com o serviço do systemd): `scripts/parear_local.sh` pede o número com DDI pelo teclado, sem eco, e imprime só o código de pareamento. Depois, use **Conectar com número de telefone** no celular, dentro da janela de 10 minutos.

Regras do vínculo local:

- A primeira conta vinculada fica fixada no banco. Outra conta é desconectada e não é gravada.
- Para trocar de conta, apague o diretório de dados (`DATA_DIR`). Você perde o histórico guardado.
- Se o WhatsApp desvincular o aparelho, `whatsapp_status` mostra `logged_out`. Abra uma nova janela em `/link`.
- O bloco `receiving` de `whatsapp_status` mostra se as mensagens estão chegando: `open` não prova entrega; `last_inbound_at` conta qualquer evento recebido (inclusive reações e status@broadcast), enquanto `last_message_at` só muda com mensagem guardada; `undecrypted_pending` são as mensagens que falharam a decifragem e ainda não voltaram, um teto porque um novo envio pode ser decifrado. `open` com recebimento antigo e zero pendentes é inconclusivo (confira no celular); pendentes subindo indica problema de decifragem. O `backlog` é o sinal de fila do socket aberto: `pending` enquanto espera, `done` quando o servidor confirmou o fim da entrega, `stalled` quando o socket ficou 2 min aberto sem o sinal (o servidor não terminou de entregar a fila; pode haver mensagem faltando; o log grava o aviso `backlog_stalled` uma vez por conexão). Quando faltam chaves (MISSING_KEYS) o Baileys não emite evento e a falha não aparece aqui.

### CapRover

1. Abra `https://whatsapp-mcp.<domínio do CapRover>/link`. Use qualquer nome e o conteúdo de `LINK_TOKEN` como senha.
2. Clique em **Abrir janela de vínculo**.
3. Leia o QR com WhatsApp > **Aparelhos conectados** > **Conectar um aparelho**. Ou gere um código na página e use **Conectar com número de telefone**.
4. A página mostra a conta vinculada. O histórico inicial chega em lotes nos minutos seguintes.

## Conectar aos clientes MCP

Os clientes usam o `MCP_TOKEN`. Guarde esse valor só no `env` e na configuração do cliente. Não o escreva em arquivos versionados.

Guarde o token numa variável do shell, sem exibi-lo:

```bash
TOKEN=$(sed -n 's/^MCP_TOKEN=//p' ~/.config/whatsapp-mcp/env)
```

**Claude Code:**

```bash
claude mcp add --transport http --scope user whatsapp http://127.0.0.1:3210/mcp \
  --header "Authorization: Bearer $TOKEN"
```

**Codex:**

```bash
codex mcp add whatsapp --url http://127.0.0.1:3210/mcp
```

Depois, no `~/.codex/config.toml`:

```toml
[mcp_servers.whatsapp]
url = "http://127.0.0.1:3210/mcp"
bearer_token_env_var = "WHATSAPP_MCP_TOKEN"
```

Exporte a variável no ambiente em que o Codex roda:

```bash
export WHATSAPP_MCP_TOKEN="$TOKEN"
```

**Hermes:** no `config.yaml`, em `mcp_servers`:

```yaml
mcp_servers:
  whatsapp:
    url: http://127.0.0.1:3210/mcp
    headers:
      Authorization: "Bearer <MCP_TOKEN>"
```

Troque `<MCP_TOKEN>` pelo valor de `MCP_TOKEN`. Não versione esse arquivo.

Para outras opções, e para usar o servidor de outra máquina pela sua rede privada (tailnet), veja [docs/mcp-clientes.md](docs/mcp-clientes.md). O proxy para a tailnet é opcional.

## Envio

As ferramentas de escrita, incluindo `send_message`, `send_image` e `send_media`, só funcionam quando todas estas condições valem:

1. `ALLOW_SEND=true` no `env`. O padrão é `false`.
2. O destino está em `SEND_ALLOWLIST`. Aceita:
   - `self`: o número vinculado, para mandar mensagem para você mesmo;
   - um número com DDI;
   - o jid exato de um grupo, no formato `<dígitos>@g.us`;
   - `*`: qualquer número ou grupo válido. Os limites de taxa continuam valendo.

   Nomes de grupo, LIDs e listas de transmissão são recusados.
3. Os limites de taxa não estouraram: `SEND_RATE_PER_MIN` (padrão 5), `SEND_RATE_PER_HOUR` (20) e `SEND_RATE_PER_DAY` (50). A contagem fica no banco. Um reinício não zera os limites.

Para `create_group` e `update_group_participants`, também é preciso definir `ALLOW_GROUP_ADMIN=true`. Há um envio por vez, com atraso aleatório de 1 a 4 segundos. Não há nova tentativa automática.

Em grupo, `mentions` marca até 5 membros. Cada menção é o jid de um membro atual do grupo. O texto precisa conter `@<dígitos>` de cada um.

Para ligar o envio, edite o `env`. Defina `ALLOW_SEND=true` e, em `SEND_ALLOWLIST`, os destinos (por exemplo, `self,<número com DDI>`). Depois, reinicie o servidor:

```bash
systemctl --user restart whatsapp-mcp
```

Sem systemd, pare o processo `node` (Ctrl+C) e rode o comando de novo.

Mensagem para terceiro é decisão sua. Coloque na lista só quem você autorizou.

O servidor usa a parte defensiva do `baileys-antiban`. Ele limita o ritmo de envio e segura a reconexão automática quando o risco é alto. Detalhes em [docs/antiban.md](docs/antiban.md).

## Segurança

Use o servidor em uma máquina sua. Leia esta seção antes de expor qualquer porta.

- **Escuta local.** O padrão é `127.0.0.1`. Cada pedido precisa de `Host` exato: `127.0.0.1:<porta>` ou `localhost:<porta>`. Outro `Host` recebe 403.
- **Dois segredos.** `MCP_TOKEN` autoriza `/mcp` e vai para os clientes MCP. `LINK_TOKEN` abre `/link` e fica só com você. Um não abre o outro.
- **Limite de falhas.** Dez falhas de autenticação em cinco minutos, por IP, geram 429 por cinco minutos. A comparação de segredos é em tempo constante. O erro 401 não mostra detalhes.
- **Origem de navegador.** `/mcp` recusa o cabeçalho `Origin`, porque clientes MCP não o enviam. Pedidos com `Sec-Fetch-Site` de outra origem recebem 403 em `/mcp` e em `/link`.
- **Envio travado.** O envio fica desligado por padrão. Só envia para destinos de `SEND_ALLOWLIST`, dentro dos limites de taxa.
- **Mídia controlada.** `send_image` e `send_media` leem apenas arquivos da pasta `DATA_DIR/outbox` ou bytes fornecidos explicitamente. Recusam caminhos, links simbólicos e URLs. `get_media` só baixa de servidores do WhatsApp e respeita os limites de leitura e tamanho.
- **Texto recebido é dado.** Mensagens, nomes e descrições de grupo vêm de terceiros. As ferramentas avisam o modelo de que esse texto não é instrução. Nenhuma ferramenta executa comando, lê arquivo fora de `outbox` ou devolve credencial.
- **Log sem conteúdo.** O log não registra corpo de mensagem, nome, número, JID, QR, código de pareamento, cabeçalho ou token.
- **Arquivos privados.** O processo usa `umask 077`. A sessão e o banco ficam em modo 600.
- **Uma instância por volume.** Um lease no SQLite impede que várias instâncias usem a mesma sessão ao mesmo tempo. O vínculo só abre por uma janela explícita, e a primeira conta vinculada fica fixada.
- **Proxy autenticado.** Com `TRUST_PROXY=true`, o app exige `PROXY_SECRET`, HTTPS e o host configurado. Sem proxy, mantenha o servidor na interface local.
- **Rede.** Não exponha a porta em `0.0.0.0` nem na internet. Se usar o proxy para a tailnet, ele deve escutar só o IP da sua rede privada.

## Variáveis de ambiente

| Variável | Padrão | Uso |
|---|---|---|
| `MCP_TOKEN` | obrigatória (≥ 32 caracteres) | Bearer do `/mcp` |
| `LINK_TOKEN` | obrigatória (≥ 32, diferente de `MCP_TOKEN`) | senha do `/link` |
| `HOST` | `127.0.0.1` | endereço de escuta |
| `PORT` | `3000` | porta de escuta (o instalador usa `3210`) |
| `DATA_DIR` | `/data` | sessão, banco e pasta `outbox` |
| `TRUST_PROXY` | `true` | `true` exige `PUBLIC_HOST` e `PROXY_SECRET`; use `false` para rodar local |
| `PUBLIC_HOST` | vazio | host público esperado (só com `TRUST_PROXY=true`) |
| `PROXY_SECRET` | vazio | segredo que o proxy envia em `X-WA-Proxy-Auth` (≥ 32 caracteres; só com `TRUST_PROXY=true`) |
| `ALLOW_SEND` | `false` | liga o envio |
| `SEND_ALLOWLIST` | `self` | destinos permitidos, separados por vírgula: `self`, números com DDI, jids exatos de grupo, ou `*` para qualquer destino válido |
| `SEND_RATE_PER_MIN` / `_HOUR` / `_DAY` | 5 / 20 / 50 | limites de envio |
| `ALLOW_GROUP_ADMIN` | `false` no servidor; o instalador omite a chave | liga `create_group` e `update_group_participants` (também exige `ALLOW_SEND`) |
| `MEDIA_MAX_BYTES` | `20971520` (20 MiB) | tamanho máximo de arquivo em `send_media` e teto de `get_media` |
| `MEDIA_INLINE_MAX_BYTES` | `5242880` (5 MiB) | tamanho máximo de mídia em base64 (`data_base64` e resposta de `get_media`) |
| `RETENTION_DAYS` | `0` | 0 = guardar tudo; N = apagar mensagens mais velhas que N dias |
| `TZ_OUT` | `America/Sao_Paulo` | fuso das datas na saída |
| `LOG_LEVEL` | `info` | nível do log |

## Modo com proxy HTTPS

Caminho antigo, mantido como referência. Hoje o servidor roda na omarchy.

Pré-requisito: `~/.config/caprover-personal/personal.env` (600) com `CAPROVER_URL` e `CAPROVER_PASSWORD`.

```bash
python3 scripts/deploy_caprover.py --gerar-tokens   # cria ~/.config/whatsapp-mcp/{mcp-token,link-token,proxy-secret} (600)
python3 scripts/deploy_caprover.py --dry-run
python3 scripts/deploy_caprover.py                  # cria/atualiza o app, build no host, HTTPS e verificação
python3 scripts/deploy_caprover.py --so-verificar   # --sem-xff pula a prova que bloqueia o seu IP por 5 min
```

A verificação prova, sem vínculo: `/healthz` 200, http→https, `/mcp` 401 sem token / com token errado / com o
token do `/link`, `initialize` e `tools/list` (27) com o token, `whatsapp_status = awaiting_link` e envio desligado,
`/link` 401/200 e sem QR, `Origin http://` 403, cabeçalho de proxy forjado de fora sobrescrito, XFF forjado não
muda a chave do limitador (o seu IP leva 429 por 5 min), e os logs do app sem nenhum segredo nem o canário enviado.

O script mexe só no app `whatsapp-mcp`: `instanceCount = 1` (duas instâncias na mesma sessão derrubam uma à outra),
porta 3000, volume `whatsapp-mcp-data` em `/data`, HTTPS forçado, nginx próprio do app com o segredo do proxy. Ele nunca imprime senha nem token, e o tar do
build leva só arquivos versionados.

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

- **Estado:** `scripts/status_local.sh`.
- **Logs do serviço:** `journalctl --user -u whatsapp-mcp -n 50`.
- **Atualizar:** `git pull` e depois `scripts/instalar_local.sh`.
- **Remover:**

  ```bash
  systemctl --user disable --now whatsapp-mcp
  rm -rf ~/.local/share/whatsapp-mcp
  ```

  Isso apaga a sessão, o banco, o estado do antiban (`antiban.json`) e a pasta `outbox`. Os tokens e o `env` ficam em `~/.config/whatsapp-mcp`. Apague essa pasta para zerar tudo. O aparelho segue listado no celular até você removê-lo em **Aparelhos conectados**.

## Desenvolvimento

```bash
npm ci
npm test
npm run typecheck
npm run build
```

Os testes não acessam a rede. `test/net-guard.mjs` bloqueia DNS e conexões fora do loopback. Os testes usam um socket Baileys falso e dados sintéticos. Não coloque mensagem, número ou sessão real em teste, commit ou relatório.

## Fora do escopo da v1

OAuth (uso pelo claude.ai web), várias contas, webhooks e API oficial do WhatsApp Business. A lista do que o MCP não faz está em [docs/tools.md](docs/tools.md).

## Licença

MIT. Veja o arquivo [LICENSE](LICENSE).
