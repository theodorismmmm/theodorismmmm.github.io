const AD_SUFFIXES = [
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
  "mc.yandex.ru"
];

const SITE_DENY = new Set(["files.twoplayergames.org", "images.twoplayergames.org"]);
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_BYTES = 8_000_000;

const SCRIPT_RE = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const LINK_RE = /<link\b[^>]*>/gi;
const TAG_RE = /<(a|iframe|area|form)\b[^>]*>/gi;
const RAW_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const ATTR_RE = {
  a: /(\shref\s*=\s*)(["'])([\s\S]*?)\2/i,
  area: /(\shref\s*=\s*)(["'])([\s\S]*?)\2/i,
  iframe: /(\ssrc\s*=\s*)(["'])([\s\S]*?)\2/i,
  form: /(\saction\s*=\s*)(["'])([\s\S]*?)\2/i
};

function hostIs(hostname, suffix) {
  return hostname === suffix || hostname.endsWith("." + suffix);
}

function unescapeHtml(value) {
  return value
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeAttr(value) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function isAdUrl(value, base = "https://www.twoplayergames.org/") {
  let absolute;
  try {
    absolute = new URL(value, base).href;
  } catch {
    return false;
  }
  let url;
  try {
    url = new URL(absolute);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (AD_SUFFIXES.some(suffix => hostIs(host, suffix))) return true;
  if (host === "gtm.playgama.com") return true;
  const path = url.pathname || "/";
  if (
    (host === "playgama.com" || host.endsWith(".playgama.com")) &&
    (/^\/ads(\/|$)/.test(path) || /\/(?:common\/)?ad(?:s)?(?:\.|\/|$)/i.test(path))
  ) {
    return true;
  }
  if (hostIs(host, "google.com") && /^\/(pagead|ads|aclk|gampad)(\/|$)/.test(path)) return true;
  if (host === "www.gstatic.com" && path.startsWith("/ads")) return true;
  const lowered = absolute.toLowerCase();
  return lowered.includes("yandex-metrica") || lowered.includes("/metrika/") || lowered.includes("mc.yandex.");
}

function isAllowedSiteHost(host) {
  if (host === "twoplayergames.org" || host.endsWith(".twoplayergames.org")) return true;
  if (host === "playgama.com" || host.endsWith(".playgama.com")) return true;
  return false;
}

export function allowedDocument(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (SITE_DENY.has(host)) return false;
  // Keep CDN asset hosts out of the HTML proxy; they are loaded directly.
  if (host === "static.playgama.com" || host === "gtm.playgama.com") return false;
  if (!isAllowedSiteHost(host)) return false;
  if (url.port && url.port !== "80" && url.port !== "443") return false;
  return true;
}

export function proxyHref(origin, target) {
  return origin.replace(/\/$/, "") + "/api/adfree?url=" + encodeURIComponent(target);
}

function maskRaw(page) {
  const chunks = [];
  const masked = page.replace(RAW_RE, match => {
    chunks.push(match);
    return `\u0000RAW${chunks.length - 1}\u0000`;
  });
  return { masked, chunks };
}

function unmaskRaw(page, chunks) {
  return page.replace(/\u0000RAW(\d+)\u0000/g, (_, index) => chunks[Number(index)]);
}

export function stripAdRequests(page, base) {
  SCRIPT_RE.lastIndex = 0;
  LINK_RE.lastIndex = 0;
  const withoutScripts = page.replace(SCRIPT_RE, tag => {
    const src = tag.match(/\bsrc\s*=\s*(["'])([\s\S]*?)\1/i);
    if (!src) return tag;
    let target = "";
    try {
      target = new URL(unescapeHtml(src[2]).trim(), base).href;
    } catch {
      return tag;
    }
    let host = "";
    try { host = new URL(target).hostname; } catch { host = ""; }
    if (isAdUrl(target, base) || host === "instant.page") return "";
    return tag;
  });
  return withoutScripts.replace(LINK_RE, tag => {
    const relMatch = tag.match(/\brel\s*=\s*(["'])([\s\S]*?)\1/i);
    const rel = relMatch ? relMatch[2].toLowerCase() : "";
    const asMatch = tag.match(/\bas\s*=\s*(["'])([\s\S]*?)\1/i);
    const kind = asMatch ? asMatch[2].toLowerCase() : "";
    if (rel.includes("prerender") || rel.includes("prefetch") || (rel.includes("preload") && kind === "document")) return "";
    const href = tag.match(/\bhref\s*=\s*(["'])([\s\S]*?)\1/i);
    if (href && isAdUrl(unescapeHtml(href[2]).trim(), base)) return "";
    return tag;
  });
}

export function rewriteNavigations(page, base, origin) {
  TAG_RE.lastIndex = 0;
  RAW_RE.lastIndex = 0;
  const { masked, chunks } = maskRaw(page);
  const rewritten = masked.replace(TAG_RE, tag => {
    const name = tag.match(/^<(a|iframe|area|form)\b/i)[1].toLowerCase();
    const attr = tag.match(ATTR_RE[name]);
    if (!attr) return tag;
    const raw = unescapeHtml(attr[3]).trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("mailto:") || raw.startsWith("tel:") || raw.startsWith("data:")) return tag;
    let target = "";
    try {
      target = new URL(raw, base).href;
    } catch {
      return tag;
    }
    if (isAdUrl(target, base)) return name === "iframe" ? "" : tag;
    if (name === "form" || !allowedDocument(target)) return tag;
    const proxied = proxyHref(origin, target);
    const start = attr.index + attr[1].length + attr[2].length;
    const end = start + attr[3].length;
    let updated = tag.slice(0, start) + proxied + tag.slice(end);
    updated = updated.replace(/(\starget\s*=\s*)(["'])_(?:parent|top)\2/i, "$1$2_self$2");
    return updated;
  });
  return unmaskRaw(rewritten, chunks);
}

export function injectGuard(page, base, origin) {
  const cleaned = page.replace(/<base\b[^>]*>/gi, "");
  const block = `<script src="${escapeAttr(origin)}/adblock.js"></script><base href="${escapeAttr(base)}">`;
  const head = cleaned.match(/<head\b[^>]*>/i);
  if (head) {
    const index = head.index + head[0].length;
    return cleaned.slice(0, index) + block + cleaned.slice(index);
  }
  const root = cleaned.match(/<html\b[^>]*>/i);
  if (root) {
    const index = root.index + root[0].length;
    return cleaned.slice(0, index) + "<head>" + block + "</head>" + cleaned.slice(index);
  }
  return "<head>" + block + "</head>" + cleaned;
}

export function rewriteDocument(page, base, origin) {
  const stripped = stripAdRequests(page, base);
  return injectGuard(rewriteNavigations(stripped, base, origin), base, origin);
}

function decodeBody(buffer, contentType) {
  const match = /charset=([\w.-]+)/i.exec(contentType || "");
  const charset = match ? match[1] : "utf-8";
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The caller is already leaving this response.
  }
}

async function readLimited(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelBody(response);
    throw new Error("Response is too large");
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw new Error("Response is too large");
    return new Uint8Array(buffer);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > maxBytes) throw new Error("Response is too large");
      chunks.push(value);
      received += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const body = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function fetchUpstream(url, timeoutMs = 8000) {
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    if (!allowedDocument(current)) throw new Error("Target blocked");
    const response = await fetch(current, {
      redirect: "manual",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en,de;q=0.8"
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await cancelBody(response);
      if (!location) throw new Error("Redirect missing location");
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok) {
      await cancelBody(response);
      throw new Error("Upstream status " + response.status);
    }
    const buffer = await readLimited(response, MAX_BYTES);
    const contentType = response.headers.get("content-type") || "";
    const text = decodeBody(buffer, contentType);
    return { finalUrl: current, contentType, text };
  }
  throw new Error("Too many redirects");
}
