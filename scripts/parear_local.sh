#!/usr/bin/env bash
# Pareia o WhatsApp por código de 8 caracteres, rodado pelo dono na máquina local.
# O número entra pelo teclado (read -rs), nunca por argumento nem variável de ambiente.
# A senha e o número vão para arquivos 600 que o trap apaga. A saída é só o código.
# Nunca imprime HTML, QR, número nem senha.
set -euo pipefail
set +x

SERVICE=whatsapp-mcp
CONF="$HOME/.config/$SERVICE"
PORT="${PORT:-3210}"
BASE="http://127.0.0.1:$PORT"
RT="${XDG_RUNTIME_DIR:-/tmp}"

fail() {
  echo "parear_local: $*" >&2
  exit 1
}

systemctl --user is-active --quiet "$SERVICE" || fail "o serviço $SERVICE não está ativo (rode scripts/instalar_local.sh)"
health="$(curl -fsS --max-time 5 "$BASE/healthz" 2>/dev/null || true)"
case "$health" in
  *'"state":"awaiting_link"'*) ;;
  *) fail "o servidor não está em awaiting_link (já vinculado ou ainda subindo)" ;;
esac
[ -r "$CONF/link-token" ] || fail "falta $CONF/link-token"

read -rsp "Número com DDI (ex.: 55 21 9xxxx-xxxx): " phone || fail "número não informado"
echo >&2
phone="${phone//[^0-9]/}"
[[ "$phone" =~ ^[0-9]{10,15}$ ]] || fail "número inválido (DDI, DDD e número)"

kf=""
nf=""
cleanup() {
  rm -f -- ${kf:+"$kf"} ${nf:+"$nf"}
}
trap cleanup EXIT
kf="$(mktemp -p "$RT")"
nf="$(mktemp -p "$RT")"
umask 077
# Config do curl: Basic com usuário vazio (o servidor lê a senha depois do primeiro ':').
link="$(<"$CONF/link-token")"
printf 'user = ":%s"\n' "$link" > "$kf"
printf '%s' "$phone" > "$nf"
unset link phone

page="$(curl -fsS --max-time 10 -K "$kf" "$BASE/link")" || fail "não consegui abrir /link (senha recusada?)"
csrf="$(printf '%s\n' "$page" | sed -n 's/.*name="csrf" value="\([^"]*\)".*/\1/p')"
csrf="${csrf%%$'\n'*}"
[ -n "$csrf" ] || fail "não achei o formulário em /link (o servidor pode estar conectando)"

curl -fsS --max-time 10 -K "$kf" -H "Origin: http://127.0.0.1:$PORT" \
  --data-urlencode "csrf=$csrf" -o /dev/null "$BASE/link/open" \
  || fail "não consegui abrir a janela de vínculo"

html="$(curl -fsS --max-time 20 -K "$kf" -H "Origin: http://127.0.0.1:$PORT" \
  --data-urlencode "csrf=$csrf" --data-urlencode "phone@$nf" "$BASE/link/pair")" \
  || fail "o pedido de código foi recusado (janela fechada, limite por minuto ou número inválido)"
code="$(printf '%s\n' "$html" | sed -n 's|.*<code>\([A-Za-z0-9-]\{6,16\}\)</code>.*|\1|p')"
code="${code%%$'\n'*}"
[ -n "$code" ] || fail "o servidor não devolveu o código"
printf '%s\n' "$code"
