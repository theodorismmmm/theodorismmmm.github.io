import {
  allowedBrowseUrl,
  browseHref,
  browseTargetCookie,
  fetchBrowseDocument,
  isHtmlDocument,
  mergeBrowseTarget,
  rewriteBrowseDocument,
  rewriteSetCookie,
  targetFromBrowseRequest
} from "../lib/browse-proxy.mjs";

const FRAME_ANCESTORS = [
  "'self'",
  "https://theodorismmmm.github.io",
  "https://*.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
  "http://localhost:8001",
  "http://127.0.0.1:8001",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "http://localhost:8010",
  "http://127.0.0.1:8010"
].join(" ");

function header(req, name) {
  const headers = req.headers;
  if (!headers) return "";
  const value = typeof headers.get === "function" ? headers.get(name) : headers[name] || headers[name.toLowerCase()];
  return value ? String(value) : "";
}

function requestOrigin(req) {
  const host = header(req, "x-forwarded-host") || header(req, "host") || "two-ball-3-d-7-bk.vercel.app";
  const proto = header(req, "x-forwarded-proto") || "https";
  return `${proto.split(",")[0].trim()}://${host.split(",")[0].trim()}`;
}

function applyCookies(res, setCookies, secure) {
  const cookies = [];
  for (const item of setCookies || []) {
    const rewritten = rewriteSetCookie(item.value, item.hostname, secure);
    if (rewritten) cookies.push(rewritten);
  }
  if (cookies.length) res.setHeader("Set-Cookie", cookies);
}

export default async function handler(req, res) {
  const origin = requestOrigin(req);
  const requestUrl = new URL(req.url || "/", origin);
  const hadUrl = Boolean(requestUrl.searchParams.get("url"));
  const target = targetFromBrowseRequest(requestUrl, header(req, "referer"), header(req, "cookie"));
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Method not allowed");
    return;
  }
  if (!target || target.length > 4000 || !allowedBrowseUrl(target)) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("This address cannot be opened");
    return;
  }
  const merged = mergeBrowseTarget(target, requestUrl.searchParams);
  const secure = origin.startsWith("https:");
  if (merged.changed || !hadUrl) {
    const targetCookie = browseTargetCookie(merged.href, secure);
    res.statusCode = 302;
    res.setHeader("Location", browseHref(origin, merged.href));
    res.setHeader("Cache-Control", "no-store");
    if (targetCookie) res.setHeader("Set-Cookie", targetCookie);
    res.end();
    return;
  }
  try {
    const upstream = await fetchBrowseDocument(merged.href, {
      cookie: header(req, "cookie"),
      userAgent: header(req, "user-agent")
    });
    applyCookies(res, upstream.setCookies, secure);
    const targetCookie = browseTargetCookie(upstream.finalUrl || merged.href, secure);
    if (targetCookie) {
      const existing = res.getHeader("Set-Cookie");
      const cookies = existing ? (Array.isArray(existing) ? existing.slice() : [String(existing)]) : [];
      cookies.push(targetCookie);
      res.setHeader("Set-Cookie", cookies);
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", `frame-ancestors ${FRAME_ANCESTORS}`);
    if (!isHtmlDocument(upstream.contentType, upstream.text)) {
      res.statusCode = upstream.status || 200;
      res.setHeader("Content-Type", upstream.contentType || "application/octet-stream");
      res.end(upstream.buffer);
      return;
    }
    const body = rewriteBrowseDocument(upstream.text, upstream.finalUrl, origin);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(body);
  } catch (error) {
    res.statusCode = 502;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", `frame-ancestors ${FRAME_ANCESTORS}`);
    res.end("<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>Die Seite konnte nicht geladen werden.</p>");
    console.error("browse fetch failed", target, error);
  }
}
