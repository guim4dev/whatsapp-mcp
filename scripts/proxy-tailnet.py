#!/usr/bin/env python3
"""Proxy do MCP do WhatsApp na tailnet: 100.98.172.5:3211 -> 127.0.0.1:3210.
O bridge so escuta loopback e recusa Host que nao seja local; este proxy reescreve o Host e repassa
o Authorization (o Bearer do MCP continua obrigatorio). Serve o Mac e outras maquinas da tailnet.
Nunca exponha em 0.0.0.0: so a tailnet."""
import http.server, socketserver, urllib.error, urllib.request

BIND = ('100.98.172.5', 3211)
UP = 'http://127.0.0.1:3210'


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


if __name__ == '__main__':
    S(BIND, H).serve_forever()
