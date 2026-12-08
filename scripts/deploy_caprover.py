#!/usr/bin/env python3
"""Cria/atualiza o app whatsapp-mcp no CapRover pessoal e prova o que subiu (sem vínculo).

Só biblioteca padrão. Senha do CapRover e tokens NUNCA são impressos, nem em erro.
Mexe só no app whatsapp-mcp: nenhum outro app, nenhuma configuração global, nenhum restart do CapRover.

Uso:
    python3 scripts/deploy_caprover.py --gerar-tokens   # cria os tokens (600) se não existirem
    python3 scripts/deploy_caprover.py --dry-run
    python3 scripts/deploy_caprover.py                  # deploy + verificação
    python3 scripts/deploy_caprover.py --so-verificar   # só a verificação pública
"""

import argparse
import gzip
import io
import json
import os
import secrets
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
APP = "whatsapp-mcp"
VOLUME = "whatsapp-mcp-data"
ENV_CAPROVER = Path.home() / ".config" / "caprover-personal" / "personal.env"
DIR_TOKENS = Path.home() / ".config" / "whatsapp-mcp"
TOKEN_MCP = DIR_TOKENS / "mcp-token"
TOKEN_LINK = DIR_TOKENS / "link-token"
TOKEN_PROXY = DIR_TOKENS / "proxy-secret"
NGINX_TEMPLATE = RAIZ / "deploy" / "nginx-app.conf.ejs"
CANARIO = "CANARIODEPLOY4242"
ARQUIVOS_BUILD = ["Dockerfile", "captain-definition", ".dockerignore", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json"]
DIRS_BUILD = ["src"]
FERRAMENTAS = 27


class Erro(Exception):
    pass


def ler_arquivo_secreto(caminho):
    if not caminho.is_file():
        raise Erro("arquivo ausente: {} (rode --gerar-tokens)".format(caminho))
    if caminho.stat().st_mode & 0o077:
        raise Erro("{} precisa de permissão 600".format(caminho))
    valor = caminho.read_text(encoding="utf-8").strip()
    if len(valor) < 32:
        raise Erro("{} tem menos de 32 caracteres".format(caminho))
    return valor


def gerar_tokens():
    DIR_TOKENS.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(DIR_TOKENS, 0o700)
    for caminho in (TOKEN_MCP, TOKEN_LINK, TOKEN_PROXY):
        if caminho.exists():
            print("já existe (mantido): {}".format(caminho))
            continue
        fd = os.open(str(caminho), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_urlsafe(48) + "\n")
        print("criado (600): {}".format(caminho))


def ler_env_caprover():
    if not ENV_CAPROVER.is_file():
        raise Erro("credencial ausente: {}".format(ENV_CAPROVER))
    valores = {}
    for linha in ENV_CAPROVER.read_text(encoding="utf-8").splitlines():
        linha = linha.strip()
        if not linha or linha.startswith("#") or "=" not in linha:
            continue
        k, v = linha.split("=", 1)
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
            v = v[1:-1]
        valores[k.strip()] = v
    for k in ("CAPROVER_URL", "CAPROVER_PASSWORD"):
        if not valores.get(k):
            raise Erro("{} sem {} (valor não impresso)".format(ENV_CAPROVER, k))
    url = valores["CAPROVER_URL"].rstrip("/")
    if not url.startswith("https://"):
        raise Erro("CAPROVER_URL deve começar com https:// (valor não impresso)")
    return url, valores["CAPROVER_PASSWORD"]


def http(metodo, url, corpo=None, cabecalhos=None, timeout=60):
    """Devolve (status, headers, bytes). Nunca levanta em HTTPError."""
    dados = None
    h = dict(cabecalhos or {})
    if corpo is not None and not isinstance(corpo, (bytes, bytearray)):
        dados = json.dumps(corpo).encode()
        h.setdefault("Content-Type", "application/json")
    elif corpo is not None:
        dados = bytes(corpo)
    req = urllib.request.Request(url, data=dados, method=metodo, headers=h)

    class SemRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None

    abridor = urllib.request.build_opener(SemRedirect)
    try:
        with abridor.open(req, timeout=timeout) as r:
            return r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()
    except urllib.error.URLError as e:
        raise Erro("falha de rede em {}: {}".format(url.split("?")[0], e.reason)) from None


def payload(bruto):
    try:
        return json.loads(bruto.decode("utf-8", "replace"))
    except (json.JSONDecodeError, AttributeError):
        return None


class CapRover:
    def __init__(self, url, senha):
        self.url = url
        self.senha = senha
        self.token = None

    def api(self, caminho, corpo=None, timeout=120):
        h = {"x-captain-auth": self.token} if self.token else {}
        status, _, bruto = http("POST" if corpo is not None else "GET", self.url + caminho, corpo, h, timeout)
        p = payload(bruto)
        if status != 200 or not isinstance(p, dict) or p.get("status") not in (100, 101):
            desc = p.get("description") if isinstance(p, dict) else ""
            raise Erro("{}: HTTP {} status {} {}".format(caminho, status, p.get("status") if isinstance(p, dict) else None, desc or ""))
        return p.get("data") or {}

    def login(self):
        self.token = self.api("/api/v2/login", {"password": self.senha})["token"]
        print("login: ok")

    def definicao(self):
        for d in self.api("/api/v2/user/apps/appDefinitions").get("appDefinitions", []):
            if d.get("appName") == APP:
                return d
        return None

    def dominio_raiz(self):
        info = self.api("/api/v2/user/system/info")
        raiz = info.get("rootDomain")
        if not raiz:
            raise Erro("rootDomain não encontrado em system/info")
        return raiz


def montar_tar():
    rastreados = set(subprocess.run(["git", "ls-files"], cwd=RAIZ, capture_output=True, text=True, check=True).stdout.split())
    membros = [a for a in ARQUIVOS_BUILD]
    for d in DIRS_BUILD:
        membros += sorted(p for p in rastreados if p.startswith(d + "/"))
    faltando = [m for m in membros if m not in rastreados]
    if faltando:
        raise Erro("arquivos do build fora do git (commit antes): " + ", ".join(faltando))
    cru = io.BytesIO()
    with tarfile.open(fileobj=cru, mode="w") as tar:
        for m in membros:
            def norm(i):
                i.uid = i.gid = 0
                i.uname = i.gname = ""
                i.mtime = 0
                return i
            tar.add(str(RAIZ / m), arcname=m, filter=norm)
    out = io.BytesIO()
    with gzip.GzipFile(fileobj=out, mode="wb", mtime=0) as g:
        g.write(cru.getvalue())
    return out.getvalue(), membros


def merge_env(atual, novos):
    por_chave = {e["key"]: e["value"] for e in (atual or [])}
    por_chave.update(novos)
    return [{"key": k, "value": v} for k, v in por_chave.items()]


def nginx_config(proxy):
    texto = NGINX_TEMPLATE.read_text(encoding="utf-8")
    if texto.count("__WA_PROXY_SECRET__") != 1:
        raise Erro("template nginx sem o marcador do segredo do proxy")
    if not all(c.isalnum() or c in "-_" for c in proxy):
        raise Erro("segredo do proxy com caractere inesperado")
    return texto.replace("__WA_PROXY_SECRET__", proxy)


def configurar(cap, host, token_mcp, token_link, proxy, forcar_ssl):
    d = cap.definicao()
    if d is None:
        cap.api("/api/v2/user/apps/appDefinitions/register", {"appName": APP, "hasPersistentData": True})
        print("app registrado: {} (com dados persistentes)".format(APP))
        d = cap.definicao()
    elif not d.get("hasPersistentData"):
        raise Erro("o app {} existe sem dados persistentes; não mexo sozinho".format(APP))
    env = merge_env(
        d.get("envVars"),
        {
            "MCP_TOKEN": token_mcp,
            "LINK_TOKEN": token_link,
            "PUBLIC_HOST": host,
            "PROXY_SECRET": proxy,
            "DATA_DIR": "/data",
            "TRUST_PROXY": "true",
        },
    )
    # ALLOW_SEND só é definido se ainda não existir: quem liga o envio é o Guima, no painel.
    if not any(e["key"] == "ALLOW_SEND" for e in env):
        env.append({"key": "ALLOW_SEND", "value": "false"})
    novo = dict(d)
    novo.update(
        {
            "appName": APP,
            "instanceCount": 1,
            "containerHttpPort": 3000,
            "notExposeAsWebApp": False,
            "websocketSupport": False,
            "envVars": env,
            "volumes": [{"containerPath": "/data", "volumeName": VOLUME}],
            "forceSsl": bool(forcar_ssl or d.get("forceSsl")),
            "customNginxConfig": nginx_config(proxy),
        }
    )
    for k in ("hasPersistentData", "deployedVersion", "versions", "isAppBuilding", "appDeployTokenConfig_", "hasDefaultSubDomainSsl", "customDomain", "networks"):
        novo.pop(k, None)
    cap.api("/api/v2/user/apps/appDefinitions/update", novo)
    print("definição atualizada: instanceCount=1, porta 3000, volume /data, nginx próprio (segredo do proxy), {} env vars (valores não impressos), forceSsl={}".format(len(env), novo["forceSsl"]))
    return d


def enviar(cap, conteudo):
    limite = "----wamcp-" + secrets.token_hex(12)
    corpo = b"\r\n".join(
        [
            b"--" + limite.encode(),
            b'Content-Disposition: form-data; name="sourceFile"; filename="app.tar.gz"',
            b"Content-Type: application/gzip",
            b"",
            conteudo,
            b"--" + limite.encode() + b"--",
            b"",
        ]
    )
    status, _, bruto = http(
        "POST",
        "{}/api/v2/user/apps/appData/{}?detached=1".format(cap.url, APP),
        corpo,
        {"x-captain-auth": cap.token, "Content-Type": "multipart/form-data; boundary=" + limite},
        timeout=300,
    )
    p = payload(bruto)
    if status != 200 or not isinstance(p, dict) or p.get("status") not in (100, 101):
        raise Erro("upload recusado: HTTP {} {}".format(status, (p or {}).get("description", "")))
    print("upload: ok (build iniciado no CapRover)")


def esperar(cap, versao_anterior, limite=900):
    inicio = time.monotonic()
    while time.monotonic() - inicio < limite:
        d = cap.definicao() or {}
        v = d.get("deployedVersion")
        if v is not None and str(v) != str(versao_anterior) and not d.get("isAppBuilding"):
            print("deploy concluído: versão {} -> {} ({}s)".format(versao_anterior, v, int(time.monotonic() - inicio)))
            return v
        time.sleep(10)
    try:
        logs = cap.api("/api/v2/user/apps/appData/{}".format(APP)).get("logs", {}).get("lines", [])[-30:]
    except Erro:
        logs = []
    raise Erro("deploy não concluiu em {}s\n{}".format(limite, "\n".join(logs)))


def ssl(cap):
    try:
        cap.api("/api/v2/user/apps/appDefinitions/enablebasedomainssl", {"appName": APP})
        print("certificado: ok")
    except Erro as e:
        if "already" in str(e).lower():
            print("certificado: já existia")
        else:
            raise


def mcp(url, token, corpo):
    status, h, bruto = http(
        "POST",
        url + "/mcp",
        corpo,
        {"Authorization": "Bearer " + token, "Accept": "application/json, text/event-stream"} if token else {"Accept": "application/json, text/event-stream"},
    )
    return status, h, payload(bruto)


def verificar(host, token_mcp, token_link, segredos, cap=None, provar_xff=True):
    """Prova sem vínculo. Imprime só status e contagens; segredos nunca."""
    url = "https://" + host
    falhas = []

    def checa(nome, ok, detalhe):
        print("  {} {}: {}".format("ok  " if ok else "FALHA", nome, detalhe))
        if not ok:
            falhas.append(nome)

    print("verificação em {}".format(url))
    s, _, b = http("GET", url + "/healthz")
    p = payload(b) or {}
    checa("/healthz", s == 200 and p.get("ok") is True, "HTTP {} state={}".format(s, p.get("state")))
    s, h, _ = http("GET", "http://" + host + "/healthz")
    checa("http -> https", s in (301, 302, 307, 308) and (h.get("Location") or "").startswith("https://"), "HTTP {}".format(s))
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "deploy-check", "version": "1"}}}
    s, _, _ = mcp(url, None, init)
    checa("/mcp sem token", s == 401, "HTTP {}".format(s))
    s, _, _ = mcp(url, "x" * 40, init)
    checa("/mcp token errado", s == 401, "HTTP {}".format(s))
    s, _, _ = mcp(url, token_link, init)
    checa("/mcp com o token do /link", s == 401, "HTTP {}".format(s))
    s, h, p = mcp(url, token_mcp, init)
    checa("initialize", s == 200 and bool((p or {}).get("result")), "HTTP {} sessão={}".format(s, "sim" if h.get("mcp-session-id") else "não"))
    s, _, p = mcp(url, token_mcp, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    nomes = sorted(t["name"] for t in ((p or {}).get("result") or {}).get("tools", []))
    checa("tools/list", s == 200 and len(nomes) == FERRAMENTAS, "HTTP {} {} ferramentas: {}".format(s, len(nomes), ", ".join(nomes)))
    s, _, p = mcp(url, token_mcp, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "whatsapp_status", "arguments": {}}})
    try:
        st = json.loads(p["result"]["content"][0]["text"])
    except (TypeError, KeyError, IndexError, json.JSONDecodeError):
        st = {}
    checa("whatsapp_status", s == 200 and st.get("state") == "awaiting_link" and st.get("send_enabled") is False, "state={} send_enabled={} mensagens={}".format(st.get("state"), st.get("send_enabled"), (st.get("counts") or {}).get("messages")))
    import base64

    def basic(seg):
        return "Basic " + base64.b64encode(("guima:" + seg).encode()).decode()

    s, _, _ = http("GET", url + "/link")
    checa("/link sem credencial", s == 401, "HTTP {}".format(s))
    s, _, _ = http("GET", url + "/link", cabecalhos={"Authorization": basic(token_mcp)})
    checa("/link com o token do MCP", s == 401, "HTTP {}".format(s))
    s, h, b = http("GET", url + "/link", cabecalhos={"Authorization": basic(token_link)})
    texto = b.decode("utf-8", "replace")
    checa("/link com o token do link", s == 200 and "Abrir janela de vínculo" in texto and "<svg" not in texto, "HTTP {} página sem QR (janela fechada)".format(s))
    s, _, _ = http("POST", url + "/mcp", init, {"Authorization": "Bearer " + token_mcp, "Origin": "http://" + host, "Accept": "application/json, text/event-stream"})
    checa("Origin http:// (esquema errado)", s == 403, "HTTP {}".format(s))
    s, _, _ = http("POST", url + "/mcp", init, {"Authorization": "Bearer " + token_mcp, "X-WA-Proxy-Auth": CANARIO, "X-Forwarded-Proto": "https", "Accept": "application/json, text/event-stream"})
    checa("X-WA-Proxy-Auth forjado de fora é sobrescrito pelo nginx", s == 200, "HTTP {}".format(s))
    s, _, _ = http("GET", url + "/healthz?c=" + CANARIO, cabecalhos={"User-Agent": CANARIO, "X-Canario": CANARIO})
    checa("canário em query e cabeçalhos", s == 200, "HTTP {}".format(s))
    if provar_xff:
        # 10 falhas com X-Forwarded-For diferente a cada vez: se o nginx sobrescreve o XFF, todas contam para o
        # MESMO IP e a 11ª (até com o token certo) leva 429. Efeito colateral: este IP fica 5 min bloqueado.
        # As checagens acima já somaram algumas falhas; manda falhas com XFF sempre diferente até o 429.
        # Se o app confiasse no XFF do cliente, cada tentativa teria chave nova e o 429 nunca viria.
        visto = None
        for i in range(12):
            s, _, _ = http("POST", url + "/mcp", init, {"Authorization": "Bearer " + CANARIO + "x" * 30, "X-Forwarded-For": "10.77.0.{}".format(i), "Accept": "application/json, text/event-stream"})
            if s == 429:
                visto = i + 1
                break
        checa("XFF forjado não muda a chave do limitador", visto is not None, "429 na tentativa {} com XFF diferente a cada vez".format(visto))
    if cap is not None:
        time.sleep(3)
        try:
            logs = cap.api("/api/v2/user/apps/appData/{}/logs".format(APP)).get("logs", "")
        except Erro as e:
            logs = None
            checa("logs do app", False, "não li os logs: {}".format(str(e)[:80]))
        if logs is not None:
            vazou = [n for n, v in segredos.items() if v and v in logs]
            if CANARIO in logs:
                vazou.append("canario")
            checa("logs do app sem segredo nem canário", not vazou and len(logs) > 0, "{} bytes de log; vazamentos: {}".format(len(logs), ", ".join(vazou) or "nenhum"))
    if falhas:
        raise Erro("verificação falhou: " + ", ".join(falhas))
    print("verificação ok")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gerar-tokens", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--so-verificar", action="store_true")
    ap.add_argument("--sem-xff", action="store_true", help="pula a prova do XFF (ela bloqueia este IP por 5 min)")
    a = ap.parse_args()
    if a.gerar_tokens:
        gerar_tokens()
        return
    token_mcp = ler_arquivo_secreto(TOKEN_MCP)
    token_link = ler_arquivo_secreto(TOKEN_LINK)
    proxy = ler_arquivo_secreto(TOKEN_PROXY)
    if len({token_mcp, token_link, proxy}) != 3:
        raise Erro("os segredos precisam ser diferentes entre si")
    url, senha = ler_env_caprover()
    segredos = {"mcp-token": token_mcp, "link-token": token_link, "proxy-secret": proxy, "caprover": senha}
    cap = CapRover(url, senha)
    cap.login()
    host = "{}.{}".format(APP, cap.dominio_raiz())
    if a.so_verificar:
        verificar(host, token_mcp, token_link, segredos, cap, provar_xff=not a.sem_xff)
        return
    conteudo, membros = montar_tar()
    if a.dry_run:
        d = cap.definicao()
        print("dry-run: app {} {}; tar {} bytes, {} arquivos; host {}".format(APP, "existe" if d else "não existe", len(conteudo), len(membros), host))
        return
    nginx_config(proxy)  # valida o template antes de mexer no CapRover
    d = configurar(cap, host, token_mcp, token_link, proxy, forcar_ssl=False)
    versao = d.get("deployedVersion")
    enviar(cap, conteudo)
    esperar(cap, versao)
    ssl(cap)
    configurar(cap, host, token_mcp, token_link, proxy, forcar_ssl=True)
    # Espera o app responder pela borda HTTPS antes da verificação (que roda uma vez só: ela soma falhas
    # de propósito no limitador e uma segunda rodada esbarraria no 429).
    for i in range(36):
        try:
            s, _, _ = http("GET", "https://{}/healthz".format(host))
            if s == 200:
                break
            print("aguardando /healthz: HTTP {}".format(s))
        except Erro as e:
            print("aguardando /healthz: {}".format(str(e)[:100]))
        time.sleep(10)
    time.sleep(15)  # o update do forceSsl reinicia o serviço; dá tempo ao nginx recarregar
    verificar(host, token_mcp, token_link, segredos, cap, provar_xff=not a.sem_xff)


if __name__ == "__main__":
    try:
        main()
    except Erro as e:
        print("erro: {}".format(e), file=sys.stderr)
        sys.exit(1)
