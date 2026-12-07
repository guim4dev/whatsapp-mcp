#!/usr/bin/env bash
# Auditoria do baileys-antiban: versão exata, integridade do tgz, assinatura do registro, scripts de instalação
# e padrões de código em dist/*.js. Precisa de rede (npm pack, npm audit signatures). Falha com exit 1 e lista
# cada achado fora da lista de permitidos como arquivo:linha. Nunca roda o CLI do pacote.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG=baileys-antiban
cd "$ROOT"

fail() {
  echo "auditoria: FALHOU: $*" >&2
  exit 1
}

# 1. Versão exata no package.json, a mesma no lock.
VERSION="$(node -p "require('./package.json').dependencies['$PKG'] ?? ''")"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "versão de $PKG em package.json não é exata: '$VERSION'"
LOCK_VERSION="$(node -p "require('./package-lock.json').packages['node_modules/$PKG']?.version ?? ''")"
[ "$LOCK_VERSION" = "$VERSION" ] || fail "o lock tem '$LOCK_VERSION' e o package.json tem '$VERSION'"
LOCK_INTEGRITY="$(node -p "require('./package-lock.json').packages['node_modules/$PKG']?.integrity ?? ''")"
[ -n "$LOCK_INTEGRITY" ] || fail "o lock não tem integrity para $PKG"
echo "versão: $PKG@$VERSION"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

# 2. Integridade: o sha512 do tgz do registro tem de bater com o integrity do lock.
TGZ_NAME="$(npm pack "$PKG@$VERSION" --pack-destination "$WORK" --ignore-scripts 2>/dev/null | tail -n 1)"
TGZ="$WORK/$TGZ_NAME"
[ -f "$TGZ" ] || fail "npm pack não gerou o tgz de $PKG@$VERSION"
TGZ_INTEGRITY="sha512-$(node -e 'const c = require("node:crypto"), f = require("node:fs"); process.stdout.write(c.createHash("sha512").update(f.readFileSync(process.argv[1])).digest("base64"))' "$TGZ")"
echo "integrity do tgz:  $TGZ_INTEGRITY"
echo "integrity do lock: $LOCK_INTEGRITY"
[ "$TGZ_INTEGRITY" = "$LOCK_INTEGRITY" ] || fail "o integrity do tgz não bate com o lock"
echo "integridade: ok"

# 3. Assinatura do registro. npm audit signatures confere os pacotes instalados em node_modules.
if ! npm audit signatures; then
  fail "npm audit signatures reprovou"
fi

# 4. Extração e scripts de instalação.
mkdir -p "$WORK/x"
tar -xzf "$TGZ" -C "$WORK/x"
PKGDIR="$WORK/x/package"
[ -f "$PKGDIR/package.json" ] || fail "o tgz não tem package/package.json"
HOOKS="$(node -p "const s = require(process.argv[1]).scripts ?? {}; ['install', 'preinstall', 'postinstall'].filter((k) => k in s).join(',')" "$PKGDIR/package.json")"
[ -z "$HOOKS" ] || fail "o pacote define scripts de instalação: $HOOKS"
echo "scripts de instalação: nenhum"

# 5. Padrões em dist/*.js. Cada achado precisa estar na lista de permitidos (arquivo|grupo).
DIST="$PKGDIR/dist"
[ -d "$DIST" ] || fail "o tgz não tem dist/"
ALLOW=(
  'webhooks.js|fetch'
  'proxyRotator.js|createRequire'
  'persist.js|fs-write'
  'persist.js|fs-read'
  'stateAdapter.js|fs-write'
  'stateAdapter.js|fs-read'
  'messageRecovery.js|fs-write'
  'messageRecovery.js|fs-read'
  'credsSnapshot.js|fs-write'
  'credsSnapshot.js|fs-read'
  'lidFirstResolver.js|fs-write'
  'lidFirstResolver.js|fs-read'
  'cli.js|fs-write'
  'cli.js|fs-read'
)

allowed() {
  local entry
  for entry in "${ALLOW[@]}"; do
    [ "$entry" = "$1|$2" ] && return 0
  done
  return 1
}

outside_total=0
scan_group() {
  local group="$1" re="$2" hit file rest line ok=0 out=0
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    file="${hit%%:*}"
    rest="${hit#*:}"
    line="${rest%%:*}"
    if allowed "$file" "$group"; then
      ok=$((ok + 1))
    else
      out=$((out + 1))
      echo "achado: dist/$file:$line [$group]" >&2
    fi
  done < <(grep -nE -- "$re" "$DIST"/*.js 2>/dev/null | sed "s|^$DIST/||" || true)
  echo "padrão $group: $ok permitido(s), $out fora da lista"
  outside_total=$((outside_total + out))
}

scan_group child_process 'child_process'
scan_group eval '\beval\('
scan_group new-Function 'new Function'
# Só imports: require(), import() e from/import. Literais de comparação (endpoint.type === 'http') não contam.
Q="[\"']"
NET_IMPORT="(require|import)[[:space:]]*\([[:space:]]*${Q}(node:)?(net|http|https|dns|tls|dgram|ws|worker_threads)${Q}|(from|import)[[:space:]]+${Q}(node:)?(net|http|https|dns|tls|dgram|ws|worker_threads)${Q}"
scan_group net-modules "$NET_IMPORT"
scan_group fetch '\bfetch\('
scan_group process-env 'process\.env'
scan_group fs-write 'writeFile|appendFile|createWriteStream|copyFile|rename|unlink'
scan_group fs-read 'readFile'
scan_group createRequire 'createRequire'

if [ "$outside_total" -gt 0 ]; then
  fail "$outside_total achado(s) fora da lista de permitidos"
fi
echo "auditoria: OK ($PKG@$VERSION)"
