# Resolve os valores de envio para o arquivo de configuração informado.
env_atual() {
  if [ -f "$CONF/env" ]; then
    sed -n "s/^$1=//p" "$CONF/env" | tail -n 1
  fi
}

politica_envio() {
  local CONF="$1" allow_send send_allowlist allow_group_admin

  if [ "${ALLOW_SEND+x}" = x ]; then
    allow_send="$ALLOW_SEND"
  else
    allow_send="$(env_atual ALLOW_SEND)"
    [ -n "$allow_send" ] || allow_send=false
  fi

  if [ "${SEND_ALLOWLIST+x}" = x ]; then
    send_allowlist="$SEND_ALLOWLIST"
  else
    send_allowlist="$(env_atual SEND_ALLOWLIST)"
    [ -n "$send_allowlist" ] || send_allowlist=self
  fi

  if [ "${ALLOW_GROUP_ADMIN+x}" = x ]; then
    allow_group_admin="$ALLOW_GROUP_ADMIN"
  else
    allow_group_admin="$(env_atual ALLOW_GROUP_ADMIN)"
  fi

  printf 'ALLOW_SEND=%s\n' "$allow_send"
  printf 'SEND_ALLOWLIST=%s\n' "$send_allowlist"
  if [ -n "$allow_group_admin" ]; then
    printf 'ALLOW_GROUP_ADMIN=%s\n' "$allow_group_admin"
  fi
}
