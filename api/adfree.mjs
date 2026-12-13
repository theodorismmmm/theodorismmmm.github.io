import { allowedDocument, fetchUpstream, rewriteDocument } from "../lib/adfree-rewrite.mjs";

const FRAME_ANCESTORS = [
  "'self'",
  "https://theodorismmmm.github.io",
  "https://*.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
  "http://localhost:8001",
  "http://127.0.0.1:8001"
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

export default async function handler(req, res) {
  const origin = requestOrigin(req);
  const requestUrl = new URL(req.url || "/", origin);
  const target = requestUrl.searchParams.get("url") || "";
  if (!target || target.length > 4000 || !allowedDocument(target)) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Only TwoPlayerGames or Playgama documents can be opened here");
    return;
  }
  try {
    const upstream = await fetchUpstream(target);
    const lowered = upstream.text.trimStart().toLowerCase();
    if (!upstream.contentType.toLowerCase().includes("html") && !lowered.startsWith("<!doctype html") && !lowered.startsWith("<html")) {
      res.statusCode = 415;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Only HTML documents are rewritten");
      return;
    }
    const body = rewriteDocument(upstream.text, upstream.finalUrl, origin);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", `frame-ancestors ${FRAME_ANCESTORS}`);
    res.end(body);
  } catch (error) {
    res.statusCode = 502;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", `frame-ancestors ${FRAME_ANCESTORS}`);
    res.end("<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>Die Seite konnte nicht geladen werden.</p>");
    console.error("adfree fetch failed", target, error);
  }
}
