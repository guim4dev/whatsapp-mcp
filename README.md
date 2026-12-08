# whatsapp-mcp

Servidor MCP (Model Context Protocol) para uso pessoal. Ele dá a agentes de IA acesso de **leitura** às suas conversas do WhatsApp. Com permissão explícita, o servidor também envia mensagens.

O servidor entra no WhatsApp como **aparelho vinculado**, pelo mesmo mecanismo do WhatsApp Web. Ele usa a biblioteca [Baileys](https://github.com/WhiskeySockets/Baileys) e roda na sua máquina. Não usa API paga.

- **Transporte:** MCP por Streamable HTTP, no caminho `/mcp`.
- **Dados:** sessão do Baileys e banco SQLite com busca de texto, no diretório `DATA_DIR`.
- **Envio:** desligado por padrão.

> **Risco de banimento.** Baileys não é uma biblioteca oficial do WhatsApp. O WhatsApp pode banir um número que automatiza ações, principalmente envio. Comece só com leitura. Ligue o envio apenas se aceitar esse risco, e com poucos destinos.

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `whatsapp_status` | Mostra o estado da conexão (`awaiting_link`, `connecting`, `open` ou `logged_out`), o número vinculado mascarado, a data da última mensagem e as contagens do banco. |
| `list_chats` | Lista conversas recentes, da mais nova para a mais antiga, com mensagens não lidas e prévia. Filtra por nome ou número (`query`) e por tipo (`kind`). |
| `get_messages` | Lê mensagens de uma conversa, em ordem cronológica. `chat` aceita JID, LID, número ou nome. Pagina com `before` e `after`. |
| `search_messages` | Busca texto nas mensagens guardadas. Ignora acentos e exige todas as palavras. Filtra por conversa e período. |
| `find_contact` | Encontra o JID e o LID de um contato, pelo nome ou pelo número. |
| `list_groups` | Lista os grupos da conta, com assunto e tamanho. Filtra por assunto. |
| `get_group` | Mostra assunto, descrição, participantes e papel de administrador de um grupo. |
| `send_message` | **Travada por padrão.** Envia um texto para um número ou para um grupo permitido. Em grupo, aceita menções. |
| `send_image` | **Travada por padrão.** Envia uma imagem PNG ou JPEG de até 5 MB, com legenda opcional, para um número permitido. Você informa só o nome do arquivo, que deve estar na pasta `outbox`. |

As respostas usam JSON. As datas seguem ISO 8601, no fuso `TZ_OUT` (padrão `America/Sao_Paulo`). A versão atual guarda só metadados de mídia (tipo, tamanho e legenda). O servidor não baixa arquivos de mídia.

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

Rodar o instalador de novo é seguro: os tokens não mudam. Cada execução, porém, regrava `env` com `ALLOW_SEND=false`. Se você ligou o envio nesse arquivo, ligue de novo depois do instalador.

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

Regras do vínculo:

- A primeira conta vinculada fica fixada no banco. Outra conta é desconectada e não é gravada.
- Para trocar de conta, apague o diretório de dados (`DATA_DIR`). Você perde o histórico guardado.
- Se o WhatsApp desvincular o aparelho, `whatsapp_status` mostra `logged_out`. Abra uma nova janela em `/link`.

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

`send_message` e `send_image` só enviam quando todas estas condições valem:

1. `ALLOW_SEND=true` no `env`. O padrão é `false`.
2. O destino está em `SEND_ALLOWLIST`. Aceita:
   - `self`: o número vinculado, para mandar mensagem para você mesmo;
   - um número com DDI;
   - o jid exato de um grupo, no formato `<dígitos>@g.us`.

   Nomes de grupo, LIDs e listas de transmissão são recusados.
3. Os limites de taxa não estouraram: `SEND_RATE_PER_MIN` (padrão 5), `SEND_RATE_PER_HOUR` (20) e `SEND_RATE_PER_DAY` (50). A contagem fica no banco. Um reinício não zera os limites.

Há um envio por vez, com atraso aleatório de 1 a 4 segundos. Não há nova tentativa automática.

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
- **Imagem só de uma pasta.** `send_image` lê um nome de arquivo dentro de `DATA_DIR/outbox`. Recusa caminhos, `..`, links simbólicos e arquivos com mais de 5 MB. Aceita só PNG e JPEG, pelos primeiros bytes.
- **Texto recebido é dado.** Mensagens, nomes e descrições de grupo vêm de terceiros. As ferramentas avisam o modelo de que esse texto não é instrução. Nenhuma ferramenta executa comando, lê arquivo fora de `outbox` ou devolve credencial.
- **Log sem conteúdo.** O log não registra corpo de mensagem, nome, número, JID, QR, código de pareamento, cabeçalho ou token.
- **Arquivos privados.** O processo usa `umask 077`. A sessão e o banco ficam em modo 600.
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
| `SEND_ALLOWLIST` | `self` | destinos permitidos, separados por vírgula: `self`, números com DDI e jids exatos de grupo |
| `SEND_RATE_PER_MIN` / `_HOUR` / `_DAY` | 5 / 20 / 50 | limites de envio |
| `RETENTION_DAYS` | `0` | `0` guarda tudo; `N` apaga mensagens com mais de N dias |
| `TZ_OUT` | `America/Sao_Paulo` | fuso das datas na saída |
| `LOG_LEVEL` | `info` | nível do log |

## Modo com proxy HTTPS

O repositório traz `deploy/nginx-app.conf.ejs` e `scripts/deploy_caprover.py`. Eles publicam o servidor atrás de um proxy HTTPS, em um CapRover próprio. Esse modo usa `TRUST_PROXY=true`, `PUBLIC_HOST` e `PROXY_SECRET`. A instalação local não depende dele.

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

OAuth (uso pelo claude.ai web), várias contas, download de mídia, webhooks, API oficial do WhatsApp Business e `mark_read`.

## Licença

MIT. Veja o arquivo [LICENSE](LICENSE).
