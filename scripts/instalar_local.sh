#!/usr/bin/env bash
# Instala o whatsapp-mcp como serviço de usuário (systemd --user) nesta máquina.
# Idempotente: rodar de novo não troca tokens e regrava o env com o mesmo conteúdo.
# Não imprime segredo. Progresso vai para stderr; só a linha final vai para stdout.
set -euo pipefail
set +x

SERVICE=whatsapp-mcp
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_ROOT="$HOME/.local/lib/$SERVICE"
DATA="$HOME/.local/share/$SERVICE"
CONF="$HOME/.config/$SERVICE"
UNIT_DIR="$HOME/.config/systemd/user"
PORT="${PORT:-3210}"
# Build e npm ci: teto de 1 GiB e prioridade baixa (máquinas com pouca RAM livre).
SCOPE=(systemd-run --user --scope -p MemoryMax=1G --quiet nice -n 10)

log() { echo "$*" >&2; }
die() { echo "instalar_local: $*" >&2; exit 1; }

for cmd in git node npm curl ss sed systemctl systemd-run; do
  command -v "$cmd" >/dev/null || die "falta o comando $cmd"
done
[[ "$PORT" =~ ^[0-9]+$ ]] || die "PORT precisa ser um número"

# A porta pode estar ocupada pelo próprio serviço (ativo). Outro processo na porta: recusa.
active=0
systemctl --user is-active --quiet "$SERVICE" && active=1
if [ -n "$(ss -ltnpH "sport = :$PORT")" ] && [ "$active" -eq 0 ]; then
  die "a porta $PORT já está ocupada por outro processo"
fi

log "build: instalando dependências (npm ci)"
cd "$REPO"
"${SCOPE[@]}" npm ci --no-audit --no-fund >&2
log "build: compilando (npm run build)"
"${SCOPE[@]}" npm run build >&2

# Release: cópia do dist e das dependências de produção. O serviço não depende da árvore de trabalho.
sha="$(git -C "$REPO" rev-parse --short HEAD)"
name="$sha"
[ -e "$APP_ROOT/releases/$name" ] && name="$sha-$(date -u +%Y%m%dT%H%M%S)"
rel="$APP_ROOT/releases/$name"
mkdir -p "$APP_ROOT/releases"
mkdir "$rel" || die "release $name já existe"
cp -R "$REPO/dist" "$rel/dist"
cp "$REPO/package.json" "$REPO/package-lock.json" "$rel/"
log "release: instalando dependências de produção em $name"
(cd "$rel" && "${SCOPE[@]}" npm ci --omit=dev --no-audit --no-fund >&2)

# Troca atômica: o link novo recebe um nome temporário e depois ocupa o nome de current.
ln -sfn "$rel" "$APP_ROOT/current.tmp"
mv -T "$APP_ROOT/current.tmp" "$APP_ROOT/current"
# Mantém só as 2 releases mais novas (a atual e a anterior, para voltar).
find "$APP_ROOT/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' \
  | sort -rn | tail -n +3 | cut -d' ' -f2- \
  | while IFS= read -r old; do rm -rf -- "$old"; done

# Dados e configuração: diretórios 700. Tokens só se faltarem, sempre com umask 077 (arquivos 600).
install -d -m 700 "$DATA" "$CONF"
umask 077
for token in mcp-token link-token; do
  if [ ! -s "$CONF/$token" ]; then
    head -c 48 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "$CONF/$token.tmp"
    mv -f "$CONF/$token.tmp" "$CONF/$token"
    log "token criado: $token"
  fi
done

# Env do serviço, regravado a partir dos arquivos de token (o mesmo conteúdo em toda execução).
# A política de envio sai, nesta ordem: variável de ambiente do instalador, valor já gravado no env,
# padrão (envio ligado para qualquer destino). Reinstalar não desliga mais o envio.
mcp_token="$(<"$CONF/mcp-token")"
link_token="$(<"$CONF/link-token")"
env_atual() { [ -f "$CONF/env" ] && sed -n "s/^$1=//p" "$CONF/env" | tail -n 1; }
allow_send="${ALLOW_SEND:-$(env_atual ALLOW_SEND)}"
send_allowlist="${SEND_ALLOWLIST:-$(env_atual SEND_ALLOWLIST)}"
allow_group_admin="${ALLOW_GROUP_ADMIN:-$(env_atual ALLOW_GROUP_ADMIN)}"
{
  printf 'MCP_TOKEN=%s\n' "$mcp_token"
  printf 'LINK_TOKEN=%s\n' "$link_token"
  printf 'HOST=127.0.0.1\n'
  printf 'PORT=%s\n' "$PORT"
  printf 'DATA_DIR=%s\n' "$DATA"
  printf 'TRUST_PROXY=false\n'
  printf 'ALLOW_SEND=%s\n' "${allow_send:-true}"
  printf 'SEND_ALLOWLIST=%s\n' "${send_allowlist:-*}"
  [ -n "$allow_group_admin" ] && printf 'ALLOW_GROUP_ADMIN=%s\n' "$allow_group_admin"
  printf 'NODE_ENV=production\n'
} > "$CONF/env.tmp"
mv -f "$CONF/env.tmp" "$CONF/env"

# A unit leva o caminho real do node: o node do mise muda de caminho a cada upgrade.
node_bin="$(node -p process.execPath)"
mkdir -p "$UNIT_DIR"
(umask 022 && sed -e "s|@NODE@|$node_bin|g" -e "s|@APP@|$APP_ROOT/current|g" \
  "$REPO/deploy/systemd/$SERVICE.service" > "$UNIT_DIR/$SERVICE.service.tmp")
mv -f "$UNIT_DIR/$SERVICE.service.tmp" "$UNIT_DIR/$SERVICE.service"
systemctl --user daemon-reload

if [ "$active" -eq 1 ]; then
  systemctl --user restart "$SERVICE"
else
  systemctl --user enable --now "$SERVICE"
fi

# Espera o /healthz com teto de 90 s. Sem pgrep: só a resposta HTTP conta.
deadline=$((SECONDS + 90))
until health="$(curl -fsS --max-time 2 "http://127.0.0.1:$PORT/healthz" 2>/dev/null)"; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    die "/healthz não respondeu em 90 s. Veja: journalctl --user -u $SERVICE -n 50"
  fi
  sleep 1
done
state="$(printf '%s' "$health" | sed -n 's/.*"state":"\([a-z_]*\)".*/\1/p')"
echo "instalado: release $name, porta $PORT, estado ${state:-desconhecido}"
