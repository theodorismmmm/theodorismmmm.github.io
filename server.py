#!/usr/bin/env python3
"""Arcade player plus a same-app proxy that injects adblock.js.

The player is served on port 8000. Proxied TwoPlayerGames documents are served
on port 8001 so the site's scripts are not same-origin with the player.
"""

from __future__ import annotations

import html
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PLAYER_PORT = 8000
PROXY_PORT = 8001
ADBLOCK_PATH = ROOT / "adblock.js"
MAX_BYTES = 8_000_000
TIMEOUT = 25
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

AD_SUFFIXES = (
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "googletagservices.com",
    "googletagmanager.com",
    "google-analytics.com",
    "imasdk.googleapis.com",
    "stpd.cloud",
    "setupcmp.com",
    "setupad.com",
    "adnxs.com",
    "adsrvr.org",
    "criteo.com",
    "criteo.net",
    "rubiconproject.com",
    "pubmatic.com",
    "openx.net",
    "casalemedia.com",
    "amazon-adsystem.com",
    "moatads.com",
    "2mdn.net",
    "adsafeprotected.com",
    "fundingchoicesmessages.google.com",
    "bid.sparteo.com",
    "yandex.ru",
    "yandex.com",
    "webvisor.com",
    "mc.yandex.ru",
)
SITE_DENY = {"files.twoplayergames.org", "images.twoplayergames.org"}
SCRIPT_RE = re.compile(r"<script\b[^>]*>[\s\S]*?</script>", re.I)
LINK_RE = re.compile(r"<link\b[^>]*>", re.I)
TAG_RE = re.compile(r"<(a|iframe|area|form)\b[^>]*>", re.I)
ATTR_RE = {
    "a": re.compile(r"(\shref\s*=\s*)([\"'])(.*?)\2", re.I | re.S),
    "area": re.compile(r"(\shref\s*=\s*)([\"'])(.*?)\2", re.I | re.S),
    "iframe": re.compile(r"(\ssrc\s*=\s*)([\"'])(.*?)\2", re.I | re.S),
    "form": re.compile(r"(\saction\s*=\s*)([\"'])(.*?)\2", re.I | re.S),
}
RAW_RE = re.compile(r"<(script|style)\b[^>]*>[\s\S]*?</\1>", re.I)


def host_is(hostname: str, suffix: str) -> bool:
    return hostname == suffix or hostname.endswith("." + suffix)


def parse_http_url(value: str):
    try:
        parts = urllib.parse.urlsplit(value.strip())
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    return parts


def is_ad_url(value: str, base: str | None = None) -> bool:
    absolute = urllib.parse.urljoin(base or "https://www.twoplayergames.org/", value)
    parts = parse_http_url(absolute)
    if parts is None:
        return False
    host = parts.hostname.lower().rstrip(".")
    if any(host_is(host, suffix) for suffix in AD_SUFFIXES):
        return True
    path = parts.path or "/"
    if host_is(host, "google.com") and re.match(r"^/(pagead|ads|aclk|gampad)(/|$)", path):
        return True
    if host == "www.gstatic.com" and path.startswith("/ads"):
        return True
    lowered = absolute.lower()
    if "yandex-metrica" in lowered or "/metrika/" in lowered or "mc.yandex." in lowered:
        return True
    return False


def allowed_document(value: str) -> bool:
    parts = parse_http_url(value)
    if parts is None or parts.username or parts.password:
        return False
    host = parts.hostname.lower().rstrip(".")
    if host in SITE_DENY:
        return False
    if host != "twoplayergames.org" and not host.endswith(".twoplayergames.org"):
        return False
    if parts.port not in (None, 80, 443):
        return False
    return True


def proxy_href(origin: str, target: str) -> str:
    return origin + "/adfree?url=" + urllib.parse.quote(target, safe="")


class _GuardRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not allowed_document(newurl):
            raise urllib.error.HTTPError(newurl, 403, "Redirect blocked", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_upstream(url: str):
    opener = urllib.request.build_opener(_GuardRedirect)
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en,de;q=0.8",
        },
        method="GET",
    )
    with opener.open(request, timeout=TIMEOUT) as response:
        final_url = response.geturl()
        if not allowed_document(final_url):
            raise urllib.error.HTTPError(final_url, 403, "Target blocked", response.headers, response)
        body = response.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise urllib.error.URLError("Response is too large")
        return final_url, response.headers, body


def decode_html(body: bytes, content_type: str) -> str:
    match = re.search(r"charset=([\w.-]+)", content_type or "", re.I)
    charset = match.group(1) if match else "utf-8"
    try:
        return body.decode(charset, "replace")
    except LookupError:
        return body.decode("utf-8", "replace")


def _mask_raw(page: str):
    chunks: list[str] = []

    def hold(match: re.Match) -> str:
        chunks.append(match.group(0))
        return f"\u0000RAW{len(chunks) - 1}\u0000"

    return RAW_RE.sub(hold, page), chunks


def _unmask_raw(page: str, chunks: list[str]) -> str:
    def restore(match: re.Match) -> str:
        return chunks[int(match.group(1))]

    return re.sub(r"\u0000RAW(\d+)\u0000", restore, page)


def strip_ad_requests(page: str, base: str) -> str:
    def strip_script(match: re.Match) -> str:
        tag = match.group(0)
        src = re.search(r"\bsrc\s*=\s*([\"'])(.*?)\1", tag, re.I | re.S)
        if not src:
            return tag
        target = urllib.parse.urljoin(base, html.unescape(src.group(2)).strip())
        if is_ad_url(target, base) or urllib.parse.urlsplit(target).hostname == "instant.page":
            return ""
        return tag

    def strip_link(match: re.Match) -> str:
        tag = match.group(0)
        rel = ""
        rel_match = re.search(r"\brel\s*=\s*([\"'])(.*?)\1", tag, re.I | re.S)
        if rel_match:
            rel = rel_match.group(2).lower()
        as_match = re.search(r"\bas\s*=\s*([\"'])(.*?)\1", tag, re.I | re.S)
        kind = as_match.group(2).lower() if as_match else ""
        if "prerender" in rel or "prefetch" in rel or ( "preload" in rel and kind == "document"):
            return ""
        href = re.search(r"\bhref\s*=\s*([\"'])(.*?)\1", tag, re.I | re.S)
        if href and is_ad_url(html.unescape(href.group(2)).strip(), base):
            return ""
        return tag

    page = SCRIPT_RE.sub(strip_script, page)
    return LINK_RE.sub(strip_link, page)


def rewrite_navigations(page: str, base: str, origin: str) -> str:
    masked, chunks = _mask_raw(page)

    def replace_tag(match: re.Match) -> str:
        tag = match.group(0)
        name = match.group(1).lower()
        attr = ATTR_RE[name].search(tag)
        if not attr:
            return tag
        raw = html.unescape(attr.group(3)).strip()
        if not raw or raw.startswith(("#", "javascript:", "mailto:", "tel:", "data:")):
            return tag
        target = urllib.parse.urljoin(base, raw)
        if is_ad_url(target, base):
            return "" if name == "iframe" else tag
        if name == "form" or not allowed_document(target):
            return tag
        proxied = proxy_href(origin, target)
        updated = tag[: attr.start(3)] + proxied + tag[attr.end(3) :]
        updated = re.sub(
            r"(\starget\s*=\s*)([\"'])_(?:parent|top)\2",
            r"\1\2_self\2",
            updated,
            flags=re.I,
        )
        return updated

    rewritten = TAG_RE.sub(replace_tag, masked)
    return _unmask_raw(rewritten, chunks)


def inject_guard(page: str, base: str, origin: str) -> str:
    page = re.sub(r"<base\b[^>]*>", "", page, flags=re.I)
    block = (
        f'<script src="{html.escape(origin, quote=True)}/adblock.js"></script>'
        f'<base href="{html.escape(base, quote=True)}">'
    )
    head = re.search(r"<head\b[^>]*>", page, flags=re.I)
    if head:
        index = head.end()
        return page[:index] + block + page[index:]
    root = re.search(r"<html\b[^>]*>", page, flags=re.I)
    if root:
        index = root.end()
        return page[:index] + "<head>" + block + "</head>" + page[index:]
    return "<head>" + block + "</head>" + page


def rewrite_document(page: str, base: str, origin: str) -> str:
    page = strip_ad_requests(page, base)
    page = rewrite_navigations(page, base, origin)
    return inject_guard(page, base, origin)


def request_origin(host_header: str) -> str:
    host = (host_header or f"127.0.0.1:{PROXY_PORT}").strip()
    if not re.fullmatch(r"[A-Za-z0-9.\-]+:\d{1,5}", host):
        host = f"127.0.0.1:{PROXY_PORT}"
    return "http://" + host


def target_from_path(path: str, query: str) -> str | None:
    if path == "/adfree":
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        values = params.get("url") or []
        return values[0] if values else None
    prefix = "/adfree/"
    if path.startswith(prefix):
        target = urllib.parse.unquote(path[len(prefix) :])
        if query:
            target += "?" + query
        return target
    return None


class PlayerHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/adfree" or parsed.path.startswith("/adfree/") or parsed.path == "/adblock.js":
            self.send_error(404, "Ad-free proxy is served on port 8001")
            return
        relative = urllib.parse.unquote(parsed.path).lstrip("/")
        if relative in ("", "."):
            relative = "index.html"
        file_path = (ROOT / relative).resolve()
        if ROOT not in file_path.parents and file_path != ROOT:
            self.send_error(403)
            return
        if not file_path.is_file():
            self.send_error(404)
            return
        data = file_path.read_bytes()
        content_type = "text/html; charset=utf-8" if file_path.suffix == ".html" else "application/octet-stream"
        if file_path.suffix == ".js":
            content_type = "text/javascript; charset=utf-8"
        elif file_path.suffix == ".css":
            content_type = "text/css; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt: str, *args):
        print("[player]", fmt % args)


class ProxyHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/adblock.js":
            data = ADBLOCK_PATH.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)
            return
        target = target_from_path(parsed.path, parsed.query)
        if target is None:
            self.send_error(404)
            return
        if len(target) > 4000 or not allowed_document(target):
            self.send_error(400, "Only TwoPlayerGames documents can be opened here")
            return
        try:
            final_url, headers, body = fetch_upstream(target)
        except Exception as error:
            message = "Die Seite konnte nicht geladen werden."
            payload = f"<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>{html.escape(message)}</p>".encode()
            self.send_response(502)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)
            print("[proxy] fetch failed", target, error)
            return
        content_type = headers.get("Content-Type", "")
        text = decode_html(body, content_type)
        lowered = text.lstrip().lower()
        if "html" not in content_type.lower() and not lowered.startswith("<!doctype html") and not lowered.startswith("<html"):
            self.send_error(415, "Only HTML documents are rewritten")
            return
        origin = request_origin(self.headers.get("Host", ""))
        rewritten = rewrite_document(text, final_url, origin).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(rewritten)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(rewritten)

    def log_message(self, fmt: str, *args):
        print("[proxy]", fmt % args)


def serve():
    player = ThreadingHTTPServer(("0.0.0.0", PLAYER_PORT), PlayerHandler)
    proxy = ThreadingHTTPServer(("0.0.0.0", PROXY_PORT), ProxyHandler)
    threading.Thread(target=proxy.serve_forever, name="adfree-proxy", daemon=True).start()
    print(f"Player:  http://127.0.0.1:{PLAYER_PORT}")
    print(f"Ad-free: http://127.0.0.1:{PROXY_PORT}/adfree?url=https://www.twoplayergames.org/")
    try:
        player.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        player.shutdown()
        proxy.shutdown()


if __name__ == "__main__":
    serve()
