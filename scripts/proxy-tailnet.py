#!/usr/bin/env python3
"""Proxy do MCP do WhatsApp para a tailnet.

Escuta em PROXY_BIND (IP:porta, ex.: <ip-da-tailnet>:3211) e repassa cada pedido para UPSTREAM
(padrão http://127.0.0.1:3210). O bridge só escuta loopback e recusa Host que não seja local; este
proxy reescreve o Host e repassa o Authorization. O Bearer do MCP continua obrigatório.
Nunca use 0.0.0.0 nem :: em PROXY_BIND: só a tailnet deve alcançar o proxy.
"""
import http.server
import ipaddress
import os
import socket
import socketserver
import sys
import urllib.error
import urllib.request

UPSTREAM_PADRAO = 'http://127.0.0.1:3210'
UP = os.environ.get('UPSTREAM', '').strip() or UPSTREAM_PADRAO


class H(http.server.BaseHTTPRequestHandler):
    def _fwd(self):
        n = int(self.headers.get('Content-Length') or 0)
        corpo = self.rfile.read(n) if self.command in ('POST', 'PUT', 'PATCH') and n else None
        req = urllib.request.Request(UP + self.path, data=corpo, method=self.command)
        for k, v in self.headers.items():
            if k.lower() in ('host', 'content-length', 'connection'):
                continue
            req.add_header(k, v)
        try:
            r = urllib.request.urlopen(req, timeout=120)
        except urllib.error.HTTPError as e:
            r = e
        dados = r.read()
        self.send_response(getattr(r, 'status', None) or getattr(r, 'code', 502))
        for k, v in r.headers.items():
            if k.lower() in ('transfer-encoding', 'connection', 'content-length'):
                continue
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(dados)))
        self.end_headers()
        self.wfile.write(dados)

    do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _fwd

    def log_message(self, *a):
        pass


class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def ler_bind(valor):
    """Devolve (ip, porta) de PROXY_BIND. Recusa valor vazio, nome de máquina, curinga e porta inválida."""
    if not valor:
        raise ValueError('PROXY_BIND não definido. Use IP:porta da tailnet, ex.: PROXY_BIND=<ip-da-tailnet>:3211')
    host, sep, porta = valor.rpartition(':')
    if not sep or not host:
        raise ValueError('PROXY_BIND precisa ser IP:porta, ex.: <ip-da-tailnet>:3211')
    try:
        ip = ipaddress.ip_address(host.strip('[]'))
    except ValueError:
        raise ValueError('PROXY_BIND precisa de um IP literal, não de nome de máquina')
    if ip.is_unspecified:
        raise ValueError('PROXY_BIND não pode ser 0.0.0.0 nem ::, pois escutaria em todas as interfaces')
    if not porta.isdigit() or not 1 <= int(porta) <= 65535:
        raise ValueError('a porta de PROXY_BIND precisa estar entre 1 e 65535')
    return ip, int(porta)


if __name__ == '__main__':
    try:
        ip, porta = ler_bind(os.environ.get('PROXY_BIND', '').strip())
    except ValueError as erro:
        print(f'proxy-tailnet: {erro}', file=sys.stderr)
        sys.exit(2)
    S.address_family = socket.AF_INET6 if ip.version == 6 else socket.AF_INET
    S((str(ip), porta), H).serve_forever()
