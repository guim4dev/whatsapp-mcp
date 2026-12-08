# Conectar o MCP nos clientes

O bridge fala MCP (streamable HTTP) em `http://127.0.0.1:3210/mcp` e exige `Authorization: Bearer <token>`.
O token fica em `~/.config/whatsapp-mcp/env` (`MCP_TOKEN`), nunca no repositório.

```sh
TOKEN=$(sed -n 's/^MCP_TOKEN=//p' ~/.config/whatsapp-mcp/env)
```

## Hermes (rei e ministro)

```sh
hermes config set mcp_servers.whatsapp.url http://127.0.0.1:3210/mcp
hermes config set mcp_servers.whatsapp.headers.Authorization "Bearer $TOKEN"
```

Vale no próximo start do Hermes. Perfil do ministro: rode com `HERMES_HOME=~/.hermes/profiles/ministro-pessoal`.
Conferir: `hermes mcp test whatsapp` (deve conectar e listar 8 tools).

## Claude Code

Na máquina do servidor:

```sh
claude mcp add --transport http --scope user whatsapp http://127.0.0.1:3210/mcp \
  --header "Authorization: Bearer $TOKEN"
```

No Mac ou em outra máquina da tailnet, use o proxy (abaixo) e a URL `http://<ip-da-tailnet>:3211/mcp`.

## Codex

```sh
codex mcp add whatsapp --url http://127.0.0.1:3210/mcp
```

Depois, no `~/.codex/config.toml`:

```toml
[mcp_servers.whatsapp]
url = "http://127.0.0.1:3210/mcp"
bearer_token_env_var = "WHATSAPP_MCP_TOKEN"
```

E exporte `WHATSAPP_MCP_TOKEN` no ambiente (na máquina do servidor: `~/.config/environment.d/50-whatsapp-mcp.conf`,
modo 600, e `systemctl --user set-environment WHATSAPP_MCP_TOKEN=...` para os terminais já abertos).

## Proxy da tailnet (Mac e outras máquinas)

O bridge só escuta loopback e recusa Host que não seja local. O proxy em `scripts/proxy-tailnet.py`
escuta no endereço de `PROXY_BIND`, por exemplo `<ip-da-tailnet>:3211`, reescreve o Host e repassa o `Authorization` para `UPSTREAM` (padrão `http://127.0.0.1:3210`).
O Bearer do MCP continua obrigatório. Sem `PROXY_BIND`, o proxy não sobe. Nunca use `0.0.0.0` nem `::`, e não exponha o proxy fora da tailnet.

Copie o script para o caminho que a unit usa:

```sh
install -D -m 644 scripts/proxy-tailnet.py ~/.local/lib/whatsapp-mcp/proxy-tailnet.py
```

Unit de usuário (`~/.config/systemd/user/whatsapp-mcp-proxy.service`):

```ini
[Unit]
Description=Proxy tailnet do MCP do WhatsApp (<ip-da-tailnet>:3211 -> 127.0.0.1:3210)
After=network-online.target whatsapp-mcp.service
Wants=whatsapp-mcp.service

[Service]
Type=simple
Environment=PROXY_BIND=<ip-da-tailnet>:3211
ExecStart=/usr/bin/python3 %h/.local/lib/whatsapp-mcp/proxy-tailnet.py
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable --now whatsapp-mcp-proxy.service
```

## Envio

`ALLOW_SEND` no `~/.config/whatsapp-mcp/env` liga o envio; `SEND_ALLOWLIST` lista os números que o
MCP pode mandar (separados por vírgula) e `self` cobre o próprio dono. Mensagem a terceiro é decisão do
Guima: só entra na allowlist quem ele autorizar. Depois de editar o env, reinicie o serviço:

```sh
systemctl --user restart whatsapp-mcp
```

O pareamento pode ser segurado pelo antiban logo depois de um vínculo (proteção contra ban): abra a
janela de vínculo (`POST /link/open`) que o bridge reconecta sozinho com a sessão salva.
