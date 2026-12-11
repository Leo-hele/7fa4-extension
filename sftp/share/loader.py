#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""7FA4 主页挂载器（Python 版）。

由 C++ 引导器启动：它先登录 5308 拿到 Cookie，再下载本脚本、用本机 python 跑起来，
把 Cookie / 账号通过环境变量传进来。本脚本在本地提供 /share 的 HTTP 服务。

环境变量：
  SFTPGO_HOST      上游主机（默认 jx.7fa4.cn；引导器会传实际线路）
  SFTPGO_PORT      上游端口（默认 5308）
  SFTPGO_SCHEME    https / http（默认 https，调本地假上游时可改 http）
  SFTPGO_COOKIE    已登录的 Cookie 串（必需，除非给了账号密码）
  SFTPGO_USER      可选：Cookie 过期时用它重登
  SFTPGO_PASS      可选：同上
  SFTPGO_BASE      远端文档根（默认 /share）
  SFTPGO_LISTEN    本地监听（默认 127.0.0.1:9080）
  SFTPGO_VERBOSE   1 = 每个请求都打日志
"""

import http.client
import json
import os
import re
import ssl
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("SFTPGO_HOST", "jx.7fa4.cn")
PORT = int(os.environ.get("SFTPGO_PORT", "5308"))
SCHEME = os.environ.get("SFTPGO_SCHEME", "https").lower()
BASE = (os.environ.get("SFTPGO_BASE", "/share") or "/share").rstrip("/")
LISTEN = os.environ.get("SFTPGO_LISTEN", "127.0.0.1:9080")
USER = os.environ.get("SFTPGO_USER", "")
PASS = os.environ.get("SFTPGO_PASS", "")
VERBOSE = os.environ.get("SFTPGO_VERBOSE", "0") == "1"

FEEDBACK_FILE = BASE + "/feedback.jsonl"
MAX_TEXT_BYTES = 2048
TIMEOUT = 30
LOCK = threading.Lock()

# 自动更新：定期比对 /share/loader.py 与本机脚本，变了就换掉并重启自己
SCRIPT_REMOTE = BASE + "/loader.py"
SELF_PATH = os.path.abspath(__file__)
UPDATE_INTERVAL = int(os.environ.get("SFTPGO_UPDATE_INTERVAL", "60"))

# 用拼接拼出这些标记：C++ 引导器把「响应里出现 CSRF 标记或 HTML 起始标签」当成
# SFTPGo 的 web client 外壳页（即文件不存在），源码里直接写整串会被误判成 404。
_CSRF_KEY = "X-CSRF" + "-TOKEN"
_SHELL_MARKERS = (b"<!" + b"doctype html", b"<" + b"html")


LOG_PATH = os.path.join(tempfile.gettempdir(), "7fa4_loader.log")


def log(msg):
    """日志同时写文件：服务方式运行时 stdout 没人看。"""
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as fh:
            fh.write("%s %s\n" % (time.strftime("%H:%M:%S"), msg))
    except Exception:
        pass
    if VERBOSE:
        print(msg, flush=True)


# --------------------------------------------------------------------- 上游

def _connection():
    if SCHEME == "http":
        return http.client.HTTPConnection(HOST, PORT, timeout=TIMEOUT)
    return http.client.HTTPSConnection(HOST, PORT, timeout=TIMEOUT,
                                      context=ssl._create_unverified_context())


def _cookie_from_set_cookie(values):
    """把多条 Set-Cookie 折成 'k=v; k2=v2'。"""
    parts = []
    for raw in values or []:
        first = raw.split(";", 1)[0].strip()
        if first and "=" in first:
            parts.append(first)
    return "; ".join(parts)


def extract_csrf(html):
    """页面里是  '<key>': 'eyJ...'，和 C++ 版同一套取法。"""
    key = html.find(_CSRF_KEY)
    if key < 0:
        return ""
    q1 = html.find("'", key)
    q2 = html.find("'", q1 + 1)
    q3 = html.find("'", q2 + 1)
    if min(q1, q2, q3) < 0:
        return ""
    return html[q2 + 1:q3]


def extract_form_token(html):
    for pattern in (r'name="_form_token"[^>]*value="([^"]+)"',
                    r'value="([^"]+)"[^>]*name="_form_token"',
                    r"name='_form_token'[^>]*value='([^']+)'"):
        hit = re.search(pattern, html)
        if hit:
            return hit.group(1)
    return ""


class Upstream:
    def __init__(self):
        self.cookie = os.environ.get("SFTPGO_COOKIE", "")
        self.csrf = ""
        # 连续重登失败次数：到 3 次就主动退出，让 C++ 回退内置挂载
        self.auth_failures = 0

    def send(self, method, target, body=b"", extra=None, cookie=None):
        headers = {"User-Agent": "Mozilla/5.0"}
        use = self.cookie if cookie is None else cookie
        if use:
            headers["Cookie"] = use
        if extra:
            headers.update(extra)
        conn = _connection()
        try:
            conn.request(method, target, body=body, headers=headers)
            resp = conn.getresponse()
            data = resp.read()
            set_cookies = resp.headers.get_all("Set-Cookie") or []
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, data, set_cookies
        finally:
            conn.close()

    # -- 登录 ---------------------------------------------------------

    def login(self):
        """和 C++ 引导器同一套：GET 拿 _form_token + 未认证 jwt，
        再带着它们 POST（必须带 Origin/Referer，否则被当成 CSRF 拒掉）。"""
        if not USER or not PASS:
            return False
        try:
            st, _h, body, cookies = self.send(
                "GET", "/web/client/login",
                extra={"Accept": "text/html"}, cookie="")
            if st != 200:
                log("[login] GET /web/client/login -> HTTP %s" % st)
                return False

            token = extract_form_token(body.decode("utf-8", "replace"))
            jwt = ""
            for raw in cookies:
                first = raw.split(";", 1)[0].strip()
                if first.startswith("jwt="):
                    jwt = first[4:]
                    break
            if not token or not jwt:
                log("[login] 没拿到 _form_token 或 jwt cookie")
                return False

            form = urllib.parse.urlencode({
                "username": USER,
                "password": PASS,
                "_form_token": token,
            }).encode("utf-8")
            origin = "%s://%s:%s" % (SCHEME, HOST, PORT)
            st2, _h2, _b2, cookies2 = self.send(
                "POST", "/web/client/login", body=form,
                extra={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Cookie": "jwt=" + jwt,
                    "Origin": origin,
                    "Referer": origin + "/web/client/login",
                },
                cookie="",
            )
            # 成功是 302/303 并下发已认证的 jwt
            merged = _cookie_from_set_cookie(cookies2)
            if st2 in (302, 303) and "jwt=" in merged:
                self.cookie = merged
                self.auth_failures = 0
                log("[login] %s 重新登录成功" % HOST)
                return True
            log("[login] %s 登录失败 (HTTP %s)" % (HOST, st2))
            return False
        except Exception as exc:
            log("[login] 异常：%s" % exc)
            return False

    def ensure(self, retried=False):
        if self.cookie:
            return True
        if retried:
            return False
        if self.login():
            return True
        log("[warn] 没有可用会话，且无法用账号密码重登")
        return False

    # -- 文件 ---------------------------------------------------------

    def read_file(self, remote):
        target = "/web/client/files?path=" + urllib.parse.quote(remote, safe="")
        st, headers, body, _c = self.send("GET", target)
        if st in (401, 403) or (st == 302 and "/web/client/login" in headers.get("location", "")):
            if self.login():
                return self.read_file(remote)
            # 重登也失败：连续几次就退出，让引导器回退到内置挂载，别一直吐 404
            self.auth_failures += 1
            if self.auth_failures >= 3:
                log("[fatal] 连续 %d 次重登失败，退出让 C++ 回退内置挂载" % self.auth_failures)
                os._exit(1)
            return st, headers, body
        self.auth_failures = 0
        return st, headers, body

    def write_file(self, remote, content, retried=False):
        csrf = self.csrf or self.refresh_csrf()
        if not csrf:
            self.login()
            csrf = self.refresh_csrf()
        if not csrf:
            raise RuntimeError("拿不到 CSRF token")
        target = ("/web/client/file?path=" + urllib.parse.quote(remote, safe="")
                  + "&mkdir_parents=false")
        st, _h, _b, _c = self.send("POST", target, body=content, extra={
            _CSRF_KEY: csrf,
            "X-SFTPGO-MTIME": "0",
            "Content-Type": "application/octet-stream",
        })
        if st in (200, 201):
            return True
        if not retried and st in (400, 401, 403):
            self.login()
            return self.write_file(remote, content, True)
        raise RuntimeError("上传失败 HTTP %d" % st)

    def refresh_csrf(self):
        try:
            st, _h, body, _c = self.send(
                "GET", "/web/client/files?path=" + urllib.parse.quote(BASE + "/", safe=""))
            if st == 200:
                self.csrf = extract_csrf(body.decode("utf-8", "replace"))
        except Exception:
            self.csrf = ""
        return self.csrf


UP = Upstream()


# --------------------------------------------------------------------- 工具

def is_shell_page(body):
    """SFTPGo 对不存在的文件会回整个 web client 外壳页（~150 KB HTML）。"""
    head = body[:2048].lower()
    return any(marker in head for marker in _SHELL_MARKERS)


def extract_text(body, content_type):
    text = body.decode("utf-8", "replace")
    if "application/json" in content_type or text.lstrip().startswith("{"):
        try:
            data = json.loads(text)
            if isinstance(data, dict) and "text" in data:
                return str(data["text"])
        except Exception:
            pass
    if text.startswith("text="):
        return urllib.parse.unquote_plus(text[5:].split("&", 1)[0])
    return text


def feedback_json():
    st, _h, body = UP.read_file(FEEDBACK_FILE)
    raw = body.decode("utf-8", "replace") if st == 200 and not is_shell_page(body) else ""
    items = [line.strip() for line in raw.splitlines() if line.strip()]
    return '{"count":%d,"items":[%s]}' % (len(items), ",".join(items))


def append_feedback(text):
    st, _h, body = UP.read_file(FEEDBACK_FILE)
    raw = body.decode("utf-8", "replace") if st == 200 and not is_shell_page(body) else ""
    if raw and not raw.endswith("\n"):
        raw += "\n"
    line = json.dumps({"time": time.strftime("%Y-%m-%d %H:%M:%S"), "text": text},
                      ensure_ascii=False)
    UP.write_file(FEEDBACK_FILE, (raw + line + "\n").encode("utf-8"))


# --------------------------------------------------------------------- 服务

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "7fa4-loader/2.0"

    def log_message(self, fmt, *args):
        if VERBOSE:
            log("[req] " + (fmt % args))

    # -- 统一出口 -----------------------------------------------------

    def _send(self, status, body, content_type="text/plain; charset=utf-8",
              extra=None, head_only=False):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if not head_only and body:
            self.wfile.write(body)

    def _cors(self):
        return {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
        }

    # -- 路由 ---------------------------------------------------------

    def do_OPTIONS(self):
        self._send(204, b"", extra=self._cors())

    def do_HEAD(self):
        self.handle_any("HEAD")

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def handle_any(self, method):
        try:
            self._route(method)
        except Exception:
            log("[error] %s %s\n%s" % (method, self.path, traceback.format_exc()))
            try:
                self._send(500, '{"ok":false,"err":"internal error"}',
                           "application/json; charset=utf-8", self._cors())
            except Exception:
                pass

    def _route(self, method):
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parsed.path)
        head_only = method == "HEAD"
        log("[req] %s %s" % (method, path))

        if path == "/api/feedback":
            return self.handle_feedback(method, head_only)
        if path.startswith("/jumpto/"):
            return self.handle_jumpto(path[8:], parsed.query, head_only)
        if method in ("GET", "HEAD"):
            return self.handle_static(path, parsed.query, head_only)
        return self._send(405, "method not allowed")

    # -- 静态文件 -----------------------------------------------------

    def handle_static(self, path, query, head_only):
        remote_path = path
        if remote_path == "/" or remote_path == "":
            remote_path = "/index.html"
        elif remote_path.endswith("/"):
            remote_path += "index.html"

        remote = BASE + remote_path
        try:
            st, headers, body = UP.read_file(remote)
        except Exception as exc:
            return self._send(502, "upstream error: %s" % exc)

        if st != 200:
            return self._send(404, "not found: " + remote_path)
        look_html = remote_path.lower().endswith((".html", ".htm"))
        if is_shell_page(body) and not look_html:
            return self._send(404, "not found: " + remote_path)

        ctype = headers.get("content-type", "application/octet-stream")
        self._send(200, body, ctype, head_only=head_only)

    # -- /jumpto/<port>/<path> ----------------------------------------

    def handle_jumpto(self, rest, query, head_only):
        port, _, tail = rest.partition("/")
        if not port.isdigit():
            return self._send(404, "bad jumpto")
        pairs = [(k, v) for k, v in urllib.parse.parse_qsl(query, keep_blank_values=True)
                 if k != "host"]
        url = "%s://%s:%s/%s" % (SCHEME, HOST, port, tail)
        if pairs:
            url += "?" + urllib.parse.urlencode(pairs)
        self._send(302, b"", extra={"Location": url}, head_only=head_only)

    # -- 意见箱 -------------------------------------------------------

    def handle_feedback(self, method, head_only):
        if method == "OPTIONS":
            return self._send(204, b"", extra=self._cors())
        if method in ("GET", "HEAD"):
            try:
                payload = feedback_json()
            except Exception as exc:
                return self._send(502, '{"ok":false,"err":"read failed: %s"}' % exc,
                                  "application/json; charset=utf-8", self._cors())
            return self._send(200, payload, "application/json; charset=utf-8",
                              self._cors(), head_only)
        if method != "POST":
            return self._send(405, '{"ok":false,"err":"GET or POST"}',
                              "application/json; charset=utf-8", self._cors())

        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length > 0 else b""
        if len(body) > 64 * 1024:
            return self._send(413, '{"ok":false,"err":"body too large"}',
                              "application/json; charset=utf-8", self._cors())
        text = extract_text(body, self.headers.get("Content-Type", "")).strip()
        if not text:
            return self._send(400, '{"ok":false,"err":"empty text"}',
                              "application/json; charset=utf-8", self._cors())
        if len(text.encode("utf-8")) > MAX_TEXT_BYTES:
            return self._send(413, '{"ok":false,"err":"text too long"}',
                              "application/json; charset=utf-8", self._cors())
        try:
            with LOCK:
                append_feedback(text)
        except Exception as exc:
            return self._send(500, '{"ok":false,"err":"%s"}' % exc,
                              "application/json; charset=utf-8", self._cors())
        log("[feedback] 已写入 %s（%d 字节）" % (FEEDBACK_FILE, len(text.encode("utf-8"))))
        return self._send(200, '{"ok":true}', "application/json; charset=utf-8", self._cors())


def auto_update_loop():
    """每 UPDATE_INTERVAL 秒拉一次远端脚本，内容变了就写回本机并 execv 重启。

    execv 是替换当前进程映像，PID 不变，所以 C++ 引导器那边的等待不受影响；
    如果更新后的脚本有语法错误导致起不来，C++ 会按退出码回退到内置挂载。
    """
    while True:
        time.sleep(max(30, UPDATE_INTERVAL))
        try:
            st, _h, body = UP.read_file(SCRIPT_REMOTE)
            if st != 200 or not body:
                continue
            with open(SELF_PATH, "rb") as fh:
                current = fh.read()
            if body == current:
                continue
            with open(SELF_PATH, "wb") as fh:
                fh.write(body)
            log("[update] %s 已更新（%d 字节），请求引导器重新拉起" % (SCRIPT_REMOTE, len(body)))
            # Windows 上 execv 会换 PID，父进程的等待就失效了；
            # 退出码 42 = 请引导器重新下载脚本再启动（Job 仍然有效）
            os._exit(42)
        except Exception as exc:
            log("[update] 检查更新失败：%s" % exc)


def main():
    if not UP.ensure():
        log("[错误] 既没有 Cookie 也没有可用账号（SFTPGO_USER / SFTPGO_PASS）")
        return 1

    host, _, port = LISTEN.rpartition(":")
    host = host or "127.0.0.1"
    port = int(port or 9080)
    ThreadingHTTPServer.daemon_threads = True
    try:
        server = ThreadingHTTPServer((host, port), Handler)
    except OSError as exc:
        log("[错误] 监听 %s 失败：%s" % (LISTEN, exc))
        return 1

    threading.Thread(target=auto_update_loop, daemon=True).start()
    log("监听 http://%s:%d  ->  %s:%d %s" % (host, port, HOST, PORT, BASE))
    log("文档根 = 远端 %s；GET / 取 index.html，GET /api/feedback 查意见箱" % BASE)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

