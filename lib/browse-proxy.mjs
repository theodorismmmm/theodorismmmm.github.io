import dns from "node:dns/promises";
import net from "node:net";

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_BYTES = 8_000_000;
const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog"
]);

function bareHost(host) {
  return String(host || "").toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
}

function hostBlocked(host) {
  const value = bareHost(host);
  if (!value) return true;
  if (BLOCKED_HOSTS.has(value)) return true;
  if (value.endsWith(".localhost") || value.endsWith(".local") || value.endsWith(".internal")) return true;
  if (net.isIP(value)) return ipBlocked(value);
  if (/^\d+$/.test(value)) return true;
  return false;
}

function ipBlocked(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) {
    const parts = ip.split(".").map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] >= 224) return true;
    return false;
  }
  if (kind === 6) {
    const lowered = ip.toLowerCase();
    if (lowered === "::1" || lowered === "::") return true;
    if (lowered.startsWith("fc") || lowered.startsWith("fd") || lowered.startsWith("fe80")) return true;
    if (lowered.startsWith("::ffff:")) return ipBlocked(lowered.slice(7));
    return false;
  }
  return true;
}

export function allowedBrowseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "80" && url.port !== "443") return false;
  const host = bareHost(url.hostname);
  if (hostBlocked(host)) return false;
  return true;
}

async function assertPublicHost(hostname) {
  const host = bareHost(hostname);
  if (hostBlocked(host)) throw new Error("Target blocked");
  if (net.isIP(host)) {
    if (ipBlocked(host)) throw new Error("Target blocked");
    return;
  }
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length) throw new Error("Target blocked");
  for (const record of records) {
    if (ipBlocked(record.address)) throw new Error("Target blocked");
  }
}

function escapeAttr(value) {
  return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function unescapeHtml(value) {
  return String(value)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function browseHref(origin, target) {
  return origin.replace(/\/$/, "") + "/api/browse?url=" + encodeURIComponent(target);
}

export function rewriteBrowseDocument(page, base, origin) {
  let cleaned = String(page || "").replace(/<base\b[^>]*>/gi, "");
  cleaned = cleaned.replace(/<meta\b[^>]*http-equiv\s*=\s*(["']?)Content-Security-Policy\1[^>]*>/gi, "");
  const tagRe = /<(a|iframe|area|form)\b[^>]*>/gi;
  cleaned = cleaned.replace(tagRe, tag => {
    const name = tag.match(/^<(a|iframe|area|form)\b/i)[1].toLowerCase();
    const attrName = name === "iframe" ? "src" : name === "form" ? "action" : "href";
    const attr = tag.match(new RegExp("(\\s" + attrName + "\\s*=\\s*)([\"'])([\\s\\S]*?)\\2", "i"));
    if (!attr) return tag;
    const raw = unescapeHtml(attr[3]).trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("mailto:") || raw.startsWith("tel:") || raw.startsWith("data:")) {
      return tag;
    }
    let target = "";
    try {
      target = new URL(raw, base).href;
    } catch {
      return tag;
    }
    if (!allowedBrowseUrl(target)) return tag;
    const proxied = escapeAttr(browseHref(origin, target));
    const start = attr.index + attr[1].length + attr[2].length;
    const end = start + attr[3].length;
    let updated = tag.slice(0, start) + proxied + tag.slice(end);
    updated = updated.replace(/(\starget\s*=\s*)(["'])_(?:parent|top)\2/i, "$1$2_self$2");
    return updated;
  });
  const block = `<base href="${escapeAttr(base)}"><script>
(() => {
  const origin = ${JSON.stringify(origin)};
  function toProxy(value) {
    try {
      const next = new URL(value, document.baseURI);
      if (next.pathname === "/api/browse" && next.searchParams.get("url")) return next.href;
      if (next.protocol !== "http:" && next.protocol !== "https:") return value;
      return origin.replace(/\\/$/, "") + "/api/browse?url=" + encodeURIComponent(next.href);
    } catch (error) {
      return value;
    }
  }
  document.addEventListener("click", event => {
    const link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!link) return;
    const href = link.getAttribute("href") || "";
    if (!href || href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:") || href.startsWith("tel:")) return;
    event.preventDefault();
    location.href = toProxy(href.startsWith("http") || href.startsWith("/") ? link.href : href);
  }, true);
  document.addEventListener("submit", event => {
    const form = event.target;
    if (!form || form.tagName !== "FORM") return;
    const action = form.getAttribute("action") || document.baseURI;
    try {
      const url = new URL(action, document.baseURI);
      if ((form.method || "get").toLowerCase() === "get") {
        const data = new FormData(form);
        for (const [key, value] of data.entries()) url.searchParams.append(key, String(value));
      }
      event.preventDefault();
      location.href = toProxy(url.href);
    } catch (error) {}
  }, true);
})();
</script>`;
  const head = cleaned.match(/<head\b[^>]*>/i);
  if (head) {
    const index = head.index + head[0].length;
    return cleaned.slice(0, index) + block + cleaned.slice(index);
  }
  return "<head>" + block + "</head>" + cleaned;
}

async function readLimited(response) {
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > MAX_BYTES) throw new Error("Response is too large");
  return buffer;
}

export async function fetchBrowseDocument(url, timeoutMs = 10000) {
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    if (!allowedBrowseUrl(current)) throw new Error("Target blocked");
    const parsed = new URL(current);
    await assertPublicHost(parsed.hostname);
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
      if (!location) throw new Error("Redirect missing location");
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok) throw new Error("Upstream status " + response.status);
    const buffer = await readLimited(response);
    const contentType = response.headers.get("content-type") || "";
    const text = buffer.toString("utf8");
    return { finalUrl: current, contentType, text };
  }
  throw new Error("Too many redirects");
}
