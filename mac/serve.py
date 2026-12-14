#!/usr/bin/env python3
"""Macの本棚サーバー

指定フォルダの中のPDFを、iPadのPDFアプリに一覧・配信するだけの小さなサーバー。
127.0.0.1 でだけ待ち受け、外からは `tailscale serve` 経由（自分のTailscaleネットワーク内）でだけ届く。
標準ライブラリのみで動く。

  python3 serve.py --dir ~/Books --allow-origin https://<ユーザー名>.github.io
"""
import argparse
import json
import os
import socket
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CHUNK = 1024 * 1024


def scan(root):
    books = []
    for dirpath, dirnames, filenames in os.walk(root):
        # 隠しフォルダ・隠しファイル（._xxx などMacの付属ファイルを含む）は除外
        dirnames[:] = sorted(d for d in dirnames if not d.startswith('.'))
        for name in filenames:
            if name.startswith('.') or not name.lower().endswith('.pdf'):
                continue
            full = os.path.join(dirpath, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            rel = os.path.relpath(full, root)
            books.append({
                'path': rel.replace(os.sep, '/'),
                'name': name,
                'size': st.st_size,
                'mtime': int(st.st_mtime),
            })
    books.sort(key=lambda b: b['path'].lower())
    return books


def make_handler(root, origins):
    root = os.path.abspath(root)

    class Handler(BaseHTTPRequestHandler):
        server_version = 'PDFShelf/1'

        def log_message(self, fmt, *args):
            sys.stderr.write('%s %s\n' % (self.log_date_time_string(), fmt % args))

        def cors(self):
            origin = self.headers.get('Origin')
            if '*' in origins:
                self.send_header('Access-Control-Allow-Origin', '*')
            elif origin and origin.rstrip('/') in origins:
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Vary', 'Origin')
            self.send_header('Access-Control-Expose-Headers', 'Content-Length')

        def fail(self, code, msg):
            body = json.dumps({'error': msg}).encode()
            self.send_response(code)
            self.cors()
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self.send_response(204)
            self.cors()
            self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
            self.send_header('Access-Control-Max-Age', '86400')
            self.end_headers()

        def do_GET(self):
            url = urllib.parse.urlsplit(self.path)
            if url.path in ('/', '/list'):
                body = json.dumps({
                    'host': socket.gethostname().split('.')[0],
                    'books': scan(root),
                }, ensure_ascii=False).encode()
                self.send_response(200)
                self.cors()
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if url.path == '/file':
                rel = urllib.parse.parse_qs(url.query).get('path', [''])[0]
                # 本棚フォルダの外は読ませない（「..」などで外に出るパスを拒否。本棚内に置いたシンボリックリンクは可）
                full = os.path.abspath(os.path.join(root, rel))
                if not rel or os.path.commonpath([root, full]) != root or not full.lower().endswith('.pdf'):
                    return self.fail(400, 'bad path')
                try:
                    f = open(full, 'rb')
                except OSError:
                    return self.fail(404, 'not found')
                with f:
                    size = os.fstat(f.fileno()).st_size
                    self.send_response(200)
                    self.cors()
                    self.send_header('Content-Type', 'application/pdf')
                    self.send_header('Content-Length', str(size))
                    self.send_header('Cache-Control', 'no-store')
                    self.end_headers()
                    try:
                        while True:
                            buf = f.read(CHUNK)
                            if not buf:
                                break
                            self.wfile.write(buf)
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                return

            self.fail(404, 'not found')

    return Handler


def main():
    ap = argparse.ArgumentParser(description='Macの本棚サーバー')
    ap.add_argument('--dir', default=os.path.expanduser('~/Books'), help='PDFを置くフォルダ')
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--allow-origin', action='append', default=[],
                    help='アプリの置き場所（例: https://name.github.io）。複数指定可')
    a = ap.parse_args()
    root = os.path.expanduser(a.dir)
    os.makedirs(root, exist_ok=True)
    origins = {o.rstrip('/') for o in a.allow_origin} or {'*'}
    srv = ThreadingHTTPServer(('127.0.0.1', a.port), make_handler(root, origins))
    print(f'本棚: {root}  http://127.0.0.1:{a.port}/  許可: {", ".join(sorted(origins))}', flush=True)
    srv.serve_forever()


if __name__ == '__main__':
    main()
