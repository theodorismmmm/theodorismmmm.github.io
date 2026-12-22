#!/usr/bin/env python3
"""Arcade player plus a same-app proxy that injects adblock.js.

The player is served on port 8000. /api/adfree on that same port rewrites
TwoPlayerGames HTML. GitHub Pages calls the Vercel copy of that route.
"""

from __future__ import annotations

import base64
import html
import json
import re
import subprocess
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
    if host == "gtm.playgama.com":
        return True
    path = parts.path or "/"
    if (host == "playgama.com" or host.endswith(".playgama.com")) and (
        re.match(r"^/ads(/|$)", path) or re.search(r"/(?:common/)?ad(?:s)?(?:\.|/|$)", path, re.I)
    ):
        return True
    if host_is(host, "google.com") and re.match(r"^/(pagead|ads|aclk|gampad)(/|$)", path):
        return True
    if host == "www.gstatic.com" and path.startswith("/ads"):
        return True
    lowered = absolute.lower()
    if "yandex-metrica" in lowered or "/metrika/" in lowered or "mc.yandex." in lowered:
        return True
    return False


def allowed_site_host(host: str) -> bool:
    if host == "twoplayergames.org" or host.endswith(".twoplayergames.org"):
        return True
    if host == "playgama.com" or host.endswith(".playgama.com"):
        return True
    return False


def allowed_document(value: str) -> bool:
    parts = parse_http_url(value)
    if parts is None or parts.username or parts.password:
        return False
    host = parts.hostname.lower().rstrip(".")
    if host in SITE_DENY:
        return False
    if host in {"static.playgama.com", "gtm.playgama.com"}:
        return False
    if not allowed_site_host(host):
        return False
    if parts.port not in (None, 80, 443):
        return False
    return True


def proxy_href(origin: str, target: str) -> str:
    return origin + "/api/adfree?url=" + urllib.parse.quote(target, safe="")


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
    host = (host_header or f"127.0.0.1:{PLAYER_PORT}").strip()
    if not re.fullmatch(r"[A-Za-z0-9.\-]+:\d{1,5}", host):
        host = f"127.0.0.1:{PLAYER_PORT}"
    return "http://" + host


def target_from_path(path: str, query: str) -> str | None:
    if path in ("/adfree", "/api/adfree"):
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        values = params.get("url") or []
        return values[0] if values else ""
    prefix = "/adfree/"
    if path.startswith(prefix):
        target = urllib.parse.unquote(path[len(prefix) :])
        if query:
            target += "?" + query
        return target
    return None


def respond_browse(handler) -> bool:
    parsed = urllib.parse.urlparse(handler.path)
    fallback = parsed.path != "/api/browse"
    if fallback:
        relative = parsed.path.lstrip("/")
        file_path = (ROOT / relative).resolve() if relative else None
        reserved = (
            parsed.path in ("/", "/index.html", "/browse.html", "/yt.html", "/api/browse", "/api/yt", "/api/adfree")
            or parsed.path.startswith("/api/yt/")
            or parsed.path.startswith("/api/adfree/")
        )
        if reserved or (file_path and file_path.is_file()):
            return False
        if "pb_target=" not in (handler.headers.get("Cookie") or ""):
            return False
    params = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
    target = (params.get("url") or [""])[0]
    length = int(handler.headers.get("Content-Length") or 0)
    if length > 2_000_000:
        handler.send_error(413, "Request is too large")
        return True
    body = handler.rfile.read(length) if length > 0 else b""
    payload = {
        "url": target,
        "origin": request_origin(handler.headers.get("Host", "")),
        "cookie": handler.headers.get("Cookie", ""),
        "userAgent": handler.headers.get("User-Agent", ""),
        "accept": handler.headers.get("Accept", ""),
        "contentType": handler.headers.get("Content-Type", ""),
        "method": handler.command,
        "bodyBase64": base64.b64encode(body).decode("ascii") if body else "",
        "query": parsed.query,
        "path": parsed.path,
        "referer": handler.headers.get("Referer", ""),
    }
    try:
        completed = subprocess.run(
            ["node", str(ROOT / "lib" / "browse-cli.mjs")],
            input=json.dumps(payload).encode("utf-8"),
            capture_output=True,
            timeout=20,
            check=False,
        )
        if completed.returncode != 0:
            print("[browse]", completed.stderr.decode("utf-8", "replace")[:500])
        result = json.loads(completed.stdout.decode("utf-8") or "{}")
    except Exception as error:
        print("[browse]", error)
        handler.send_error(502, "Die Seite konnte nicht geladen werden")
        return True
    if result.get("bodyBase64"):
        body = base64.b64decode(result.get("bodyBase64") or "")
    else:
        body = str(result.get("body") or "").encode("utf-8")
    handler.send_response(int(result.get("status") or 502))
    if result.get("location"):
        handler.send_header("Location", result["location"])
    handler.send_header("Content-Type", result.get("contentType") or "text/plain; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Referrer-Policy", "same-origin")
    handler.send_header(
        "Content-Security-Policy",
        "frame-ancestors 'self' https://theodorismmmm.github.io https://*.github.io "
        "http://localhost:8000 http://127.0.0.1:8000 http://localhost:8001 http://127.0.0.1:8001 "
        "http://localhost:8010 http://127.0.0.1:8010",
    )
    for cookie in result.get("setCookies") or []:
        handler.send_header("Set-Cookie", cookie)
    handler.end_headers()
    handler.wfile.write(body)
    return True


def respond_proxy(handler) -> bool:
    parsed = urllib.parse.urlparse(handler.path)
    target = target_from_path(parsed.path, parsed.query)
    if target is None:
        return False
    if not target or len(target) > 4000 or not allowed_document(target):
        handler.send_error(400, "Only TwoPlayerGames documents can be opened here")
        return True
    try:
        final_url, headers, body = fetch_upstream(target)
    except Exception as error:
        message = "Die Seite konnte nicht geladen werden."
        payload = f"<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>{html.escape(message)}</p>".encode()
        handler.send_response(502)
        handler.send_header("Content-Type", "text/html; charset=utf-8")
        handler.send_header("Content-Length", str(len(payload)))
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        handler.wfile.write(payload)
        print("[proxy] fetch failed", target, error)
        return True
    content_type = headers.get("Content-Type", "")
    text = decode_html(body, content_type)
    lowered = text.lstrip().lower()
    if "html" not in content_type.lower() and not lowered.startswith("<!doctype html") and not lowered.startswith("<html"):
        handler.send_error(415, "Only HTML documents are rewritten")
        return True
    origin = request_origin(handler.headers.get("Host", ""))
    rewritten = rewrite_document(text, final_url, origin).encode("utf-8")
    handler.send_response(200)
    handler.send_header("Content-Type", "text/html; charset=utf-8")
    handler.send_header("Content-Length", str(len(rewritten)))
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Referrer-Policy", "no-referrer")
    handler.end_headers()
    handler.wfile.write(rewritten)
    return True


def read_body(handler, limit: int = 2_000_000) -> bytes:
    length = int(handler.headers.get("Content-Length") or 0)
    if length > limit:
        raise ValueError("Request is too large")
    return handler.rfile.read(length) if length else b""


def allowed_media(value: str) -> bool:
    parsed = urllib.parse.urlparse(value)
    host = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port not in (None, 443):
        return False
    if host != "googlevideo.com" and not host.endswith(".googlevideo.com"):
        return False
    return parsed.path == "/videoplayback" or parsed.path.startswith("/api/manifest/")


def bounded_range(header: str) -> str:
    match = re.fullmatch(r"bytes=(\d+)-(\d*)", header or "")
    start = int(match.group(1)) if match else 0
    end = int(match.group(2)) if match and match.group(2) else start + 2_000_000 - 1
    end = min(end, start + 2_000_000 - 1)
    return f"bytes={start}-{end}"


def respond_media(handler, target: str) -> None:
    if not target or len(target) > 12000 or not allowed_media(target):
        print("[yt-media] rejected", len(target or ""), allowed_media(target) if target else False)
        handler.send_error(400, "Only video files can be opened here")
        return
    request = urllib.request.Request(
        target,
        headers={"User-Agent": USER_AGENT, "Range": bounded_range(handler.headers.get("Range", ""))},
        method="HEAD" if handler.command == "HEAD" else "GET",
    )
    try:
        upstream = urllib.request.urlopen(request, timeout=30)
    except urllib.error.HTTPError as error:
        if error.code == 206:
            upstream = error
        else:
            print("[yt-media]", error.code, error.reason)
            handler.send_error(502, "Video konnte nicht geladen werden")
            return
    except Exception as error:
        print("[yt-media]", error)
        handler.send_error(502, "Video konnte nicht geladen werden")
        return
    status = upstream.status
    info = upstream.headers
    length = int(info.get("Content-Length") or 0)
    if status == 200 and length > 2_000_000:
        upstream.close()
        handler.send_error(502, "Video konnte nicht geladen werden")
        return
    handler.send_response(status)
    for name in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"):
        value = info.get(name)
        if value:
            handler.send_header(name, value)
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    if handler.command == "HEAD":
        upstream.close()
        return
    try:
        while True:
            chunk = upstream.read(64 * 1024)
            if not chunk:
                break
            handler.wfile.write(chunk)
    finally:
        upstream.close()


def raw_param(query: str, name: str) -> str:
    prefix = name + "="
    for part in query.split("&"):
        if part.startswith(prefix):
            return urllib.parse.unquote(part[len(prefix):])
    return ""


def is_youtube_path(path: str) -> bool:
    if path in ("/api/yt", "/api/adfree") or path.startswith("/api/yt/") or path.startswith("/api/adfree/"):
        return False
    if path.startswith("/@"):
        return True
    roots = (
        "/watch",
        "/shorts",
        "/results",
        "/playlist",
        "/embed",
        "/youtubei/",
        "/s/",
        "/generate_204",
        "/get_video_info",
        "/live",
        "/clip/",
        "/feed/",
        "/channel/",
        "/c/",
        "/user/",
        "/hashtag/",
        "/post/",
        "/opensearch",
        "/redirect",
        "/attribution_link",
        "/source/",
        "/premium",
        "/account",
        "/signin",
        "/reporthistory",
        "/api/stats",
        "/api/timedtext",
        "/api/player",
        "/api/lounge",
    )
    for root in roots:
        if root.endswith("/"):
            if path.startswith(root):
                return True
        elif path == root or path.startswith(root + "/"):
            return True
    return False


def respond_yt(handler) -> None:
    parsed = urllib.parse.urlparse(handler.path)
    params = urllib.parse.parse_qs(parsed.query)
    media = raw_param(parsed.query, "file")
    if media and parsed.path == "/api/yt":
        respond_media(handler, media)
        return
    search = (params.get("search") or [""])[0]
    stream = (params.get("stream") or [""])[0]
    play = (params.get("play") or [""])[0]
    if is_youtube_path(parsed.path):
        search = ""
        stream = ""
        play = ""
        target = "https://www.youtube.com" + parsed.path + (("?" + parsed.query) if parsed.query else "")
    else:
        target = raw_param(parsed.query, "url")
    try:
        body = read_body(handler) if handler.command == "POST" else b""
    except ValueError:
        handler.send_error(413, "Request is too large")
        return
    forwarded = {}
    for name in (
        "x-youtube-client-name",
        "x-youtube-client-version",
        "x-youtube-bootstrap-logged-in",
        "x-youtube-client-form-factor",
        "x-goog-visitor-id",
        "content-encoding",
    ):
        value = handler.headers.get(name, "")
        if value and len(value) <= 8000:
            forwarded[name] = value
    payload = {
        "method": handler.command,
        "target": target,
        "search": search,
        "stream": stream,
        "play": play,
        "range": bounded_range(handler.headers.get("Range", "")),
        "bodyBase64": "" if not body else base64.b64encode(body).decode("ascii"),
        "contentType": handler.headers.get("Content-Type", ""),
        "headers": {**forwarded, "track": (params.get("track") or ["video"])[0]},
        "origin": request_origin(handler.headers.get("Host", "")),
        "timeoutMs": 20000,
    }
    try:
        completed = subprocess.run(
            ["node", str(ROOT / "lib" / "yt-cli.mjs")],
            input=json.dumps(payload).encode("utf-8"),
            capture_output=True,
            timeout=30,
            check=False,
        )
        if completed.returncode != 0:
            print("[yt]", completed.stderr.decode("utf-8", "replace")[:500])
        result = json.loads(completed.stdout.decode("utf-8") or "{}")
        if result.get("error"):
            print("[yt]", result.get("status"), result.get("error"))
    except Exception as error:
        print("[yt]", error)
        handler.send_error(502, "YouTube konnte nicht geladen werden")
        return
    data = base64.b64decode(result.get("bodyBase64") or "")
    origin = handler.headers.get("Origin", "")
    handler.send_response(int(result.get("status") or 502))
    handler.send_header("Content-Type", result.get("contentType") or "text/plain; charset=utf-8")
    handler.send_header("Content-Length", str(len(data)))
    if result.get("contentRange"):
        handler.send_header("Content-Range", result["contentRange"])
        handler.send_header("Accept-Ranges", "bytes")
    if result.get("muxed"):
        handler.send_header("X-Yt-Muxed", "1")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Referrer-Policy", "no-referrer")
    handler.send_header(
        "Content-Security-Policy",
        "frame-ancestors 'self' https://theodorismmmm.github.io https://*.github.io "
        "http://localhost:8000 http://127.0.0.1:8000 http://localhost:8001 http://127.0.0.1:8001",
    )
    if origin and re.fullmatch(r"https?://([A-Za-z0-9.-]+\.)?(github\.io|vercel\.app|localhost|127\.0\.0\.1)(:\d+)?", origin):
        handler.send_header("Access-Control-Allow-Origin", origin)
        handler.send_header("Vary", "Origin")
    handler.end_headers()
    handler.wfile.write(data)


class PlayerHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/yt" or is_youtube_path(path):
            respond_yt(self)
            return
        if respond_browse(self):
            return
        self.send_error(404)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/yt" or is_youtube_path(path):
            respond_yt(self)
            return
        if respond_browse(self):
            return
        if respond_proxy(self):
            return
        parsed = urllib.parse.urlparse(self.path)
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
    protocol_version = "HTTP/1.1"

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
        if respond_proxy(self):
            return
        self.send_error(404)

    def log_message(self, fmt: str, *args):
        print("[proxy]", fmt % args)


def serve():
    player = ThreadingHTTPServer(("0.0.0.0", PLAYER_PORT), PlayerHandler)
    proxy = ThreadingHTTPServer(("0.0.0.0", PROXY_PORT), ProxyHandler)
    threading.Thread(target=proxy.serve_forever, name="adfree-proxy", daemon=True).start()
    print(f"Player:  http://127.0.0.1:{PLAYER_PORT}")
    print(f"Ad-free: http://127.0.0.1:{PLAYER_PORT}/api/adfree?url=https://www.twoplayergames.org/")
    print(f"Playgama: http://127.0.0.1:{PLAYER_PORT}/api/adfree?url=https://playgama.com/category/arcade")
    try:
        player.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        player.shutdown()
        proxy.shutdown()


if __name__ == "__main__":
    serve()
