#!/usr/bin/env bash
# Estado do whatsapp-mcp local: serviço, ExecStart, /healthz, whatsapp_status e memória.
# Mostra só campos de estado e contagens. Nunca imprime o JSON cru nem segredo.
set -euo pipefail
set +x

SERVICE=whatsapp-mcp
APP_ROOT="$HOME/.local/lib/$SERVICE"
CONF="$HOME/.config/$SERVICE"
UNIT="$HOME/.config/systemd/user/$SERVICE.service"
PORT="${PORT:-3210}"
BASE="http://127.0.0.1:$PORT"
RT="${XDG_RUNTIME_DIR:-/tmp}"

echo "serviço: $(systemctl --user is-active "$SERVICE" 2>/dev/null || true)"

# Depois de um upgrade do mise, o node da unit pode sumir. Nesse caso o serviço não sobe.
node_bin="$(sed -n 's/^ExecStart=\([^ ]*\).*/\1/p' "$UNIT" 2>/dev/null | head -n 1 || true)"
if [ -z "$node_bin" ]; then
  echo "unit: não encontrada. Rode scripts/instalar_local.sh"
elif [ ! -x "$node_bin" ]; then
  echo "unit: o node do ExecStart não existe mais (upgrade do mise?). Rode scripts/instalar_local.sh"
elif [ ! -f "$APP_ROOT/current/dist/index.js" ]; then
  echo "unit: a release atual não existe. Rode scripts/instalar_local.sh"
else
  echo "unit: ExecStart e release ok"
fi

health="$(curl -fsS --max-time 3 "$BASE/healthz" 2>/dev/null || true)"
state="$(printf '%s' "$health" | sed -n 's/.*"state":"\([a-z_]*\)".*/\1/p')"
echo "healthz: ${state:-sem resposta}"

# whatsapp_status pelo MCP. O Bearer vai num arquivo -K de 600, nunca na linha de comando.
if [ -r "$CONF/mcp-token" ]; then
  kf=""
  trap '[ -n "$kf" ] && rm -f -- "$kf"' EXIT
  kf="$(mktemp -p "$RT")"
  printf 'header = "Authorization: Bearer %s"\n' "$(<"$CONF/mcp-token")" > "$kf"
  mcp_post() {
    curl -fsS --max-time 10 -K "$kf" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data-binary "$1" "$BASE/mcp"
  }
  init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"status_local","version":"1"}}}'
  call='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"whatsapp_status","arguments":{}}}'
  if mcp_post "$init" >/dev/null && resp="$(mcp_post "$call")"; then
    printf '%s' "$resp" | node -e '
      let s = ""
      process.stdin.on("data", (d) => (s += d))
      process.stdin.on("end", () => {
        try {
          const r = JSON.parse(s).result
          if (!r || r.isError) {
            console.log("whatsapp_status: a ferramenta devolveu erro")
            process.exit(1)
          }
          const d = JSON.parse(r.content[0].text)
          console.log(`whatsapp_status: estado=${d.state} envio=${d.send_enabled ? "ligado" : "desligado"} contagens=${JSON.stringify(d.counts)}`)
          const rc = d.receiving
          console.log(rc
            ? `recebimento: last_inbound_at=${rc.last_inbound_at ?? "n/d"} minutes_since_inbound=${rc.minutes_since_inbound ?? "n/d"} minutes_since_message=${rc.minutes_since_message ?? "n/d"} undecrypted_pending=${rc.undecrypted_pending ?? "n/d"} last_undecrypted_at=${rc.last_undecrypted_at ?? "n/d"} counting_since=${rc.counting_since ?? "n/d"} backlog=${rc.backlog ?? "n/d"}`
            : "recebimento: n/d (versão antiga sem o campo)")
          const a = d.antiban
          console.log(a ? `antiban: risco=${a.risk} pontuação=${a.score} desconexões_1h=${a.disconnects_last_hour} falhas_1h=${a.failed_last_hour} reconexão_retida=${a.reconnect_held ? "sim" : "não"} aquecimento=${a.warmup.phase} dia=${a.warmup.day}/${a.warmup.total_days} enviadas_hoje=${a.warmup.today_sent}/${a.warmup.today_limit}` : "antiban: sem dados")
        } catch {
          console.log("whatsapp_status: resposta inesperada")
          process.exit(1)
        }
      })
    ' || true
  else
    echo "whatsapp_status: o MCP não respondeu"
  fi
else
  echo "whatsapp_status: falta o arquivo de token do MCP"
fi

# Memória da unit: atual e pico desde o último start (MiB). [not set] ou valor enorme vira n/d.
mem="$(systemctl --user show "$SERVICE" -p MemoryCurrent -p MemoryPeak 2>/dev/null || true)"
cur="$(printf '%s\n' "$mem" | sed -n 's/^MemoryCurrent=//p')"
peak="$(printf '%s\n' "$mem" | sed -n 's/^MemoryPeak=//p')"
mib() {
  if [[ "$1" =~ ^[0-9]{1,15}$ ]]; then echo "$(( $1 / 1048576 )) MiB"; else echo "n/d"; fi
}
echo "memória: atual $(mib "$cur"), pico $(mib "$peak")"
