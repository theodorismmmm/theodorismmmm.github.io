import { allowedMedia, boundedRange, handleYt } from "../lib/yt-proxy.mjs";

const MEDIA_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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

function allowOrigin(req) {
  const origin = header(req, "origin");
  if (!origin) return "";
  try {
    const host = new URL(origin).hostname;
    const allowed = host === "theodorismmmm.github.io" || host.endsWith(".github.io") || host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".vercel.app");
    return allowed ? origin : "";
  } catch {
    return "";
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    req.on("data", chunk => {
      received += chunk.length;
      if (received > maxBytes) {
        reject(new Error("Request is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export default async function handler(req, res) {
  const origin = requestOrigin(req);
  const allowed = allowOrigin(req);
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", allowed);
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.statusCode = 204;
    res.end();
    return;
  }
  const requestUrl = new URL(req.url || "/", origin);
  const file = requestUrl.searchParams.get("file") || "";
  if (file) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.end("Method not allowed");
      return;
    }
    if (!allowedMedia(file)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Only video files can be opened here");
      return;
    }
    let upstream;
    try {
      upstream = await fetch(file, {
        method: req.method,
        headers: { Range: boundedRange(header(req, "range")), "User-Agent": MEDIA_AGENT },
        signal: AbortSignal.timeout(20000)
      });
    } catch {
      res.statusCode = 502;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Video konnte nicht geladen werden");
      return;
    }
    const length = Number(upstream.headers.get("content-length") || 0);
    if (upstream.status === 200 && length > 2_100_000) {
      await upstream.body?.cancel();
      res.statusCode = 502;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Video konnte nicht geladen werden");
      return;
    }
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    const contentRange = upstream.headers.get("content-range");
    if (length) res.setHeader("Content-Length", String(length));
    if (contentRange) res.setHeader("Content-Range", contentRange);
    if (req.method === "HEAD" || !upstream.body) {
      res.end();
      return;
    }
    const reader = upstream.body.getReader();
    let sent = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sent += value.byteLength;
        if (sent > 2_100_000) {
          await reader.cancel();
          break;
        }
        res.write(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    res.end();
    return;
  }
  const search = requestUrl.searchParams.get("search") || "";
  const stream = requestUrl.searchParams.get("stream") || "";
  const target = requestUrl.searchParams.get("url") || "";
  let bodyBase64 = "";
  if (req.method === "POST") {
    const body = await readBody(req, 2_000_000);
    bodyBase64 = body.toString("base64");
  } else if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Method not allowed");
    return;
  }
  const result = await handleYt({
    method: req.method,
    target,
    search,
    stream,
    bodyBase64,
    contentType: header(req, "content-type"),
    origin,
    timeoutMs: 9000
  });
  const payload = Buffer.from(result.bodyBase64, "base64");
  res.statusCode = result.status;
  res.setHeader("Content-Type", result.contentType);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", `frame-ancestors ${FRAME_ANCESTORS}`);
  res.end(payload);
}
