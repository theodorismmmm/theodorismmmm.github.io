import dns from "node:dns/promises";
import net from "node:net";

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_BYTES = 20_000_000;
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

export function cookiePrefix(hostname) {
  return "pb1_" + Buffer.from(String(hostname || "").toLowerCase()).toString("base64url") + "_";
}

function cookieBrowseTarget(cookieHeader) {
  for (const part of String(cookieHeader || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== "pb_target") continue;
    try {
      const value = decodeURIComponent(part.slice(index + 1).trim());
      if (allowedBrowseUrl(value)) return value;
    } catch {
      return "";
    }
  }
  return "";
}

function refererBrowseTarget(referer) {
  if (!referer) return "";
  try {
    const ref = new URL(referer);
    const base = ref.searchParams.get("url") || "";
    return base && allowedBrowseUrl(base) ? base : "";
  } catch {
    return "";
  }
}

export function browseTargetCookie(target, secure) {
  const value = encodeURIComponent(String(target || ""));
  if (!value || value.length > 3500) return "";
  return "pb_target=" + value + "; Path=/; SameSite=Lax; HttpOnly" + (secure ? "; Secure" : "");
}

export function targetFromBrowseRequest(requestUrl, referer, cookieHeader) {
  const direct = requestUrl.searchParams.get("url") || "";
  if (direct) return direct;
  const base = refererBrowseTarget(referer) || cookieBrowseTarget(cookieHeader);
  if (!base) return "";
  try {
    const next = new URL(base);
    for (const [key, value] of requestUrl.searchParams.entries()) {
      if (key !== "url") next.searchParams.set(key, value);
    }
    if ((next.pathname === "/" || next.pathname === "") && next.searchParams.get("q") && /(^|\.)google\./i.test(next.hostname)) {
      next.pathname = "/search";
    }
    return allowedBrowseUrl(next.href) ? next.href : "";
  } catch {
    return "";
  }
}

export function mergeBrowseTarget(target, searchParams) {
  const url = new URL(target);
  let changed = false;
  for (const [key, value] of searchParams.entries()) {
    if (key === "url" || key === "browsepath") continue;
    if (url.searchParams.get(key) !== value) {
      url.searchParams.set(key, value);
      changed = true;
    }
  }
  return { href: url.href, changed };
}

export function upstreamCookieHeader(cookieHeader, hostname) {
  const prefix = cookiePrefix(hostname);
  const cookies = [];
  for (const part of String(cookieHeader || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.startsWith(prefix)) cookies.push(name.slice(prefix.length) + "=" + value);
  }
  return cookies.join("; ");
}

export function rewriteSetCookie(setCookie, hostname, secure) {
  const parts = String(setCookie || "").split(";");
  const first = parts.shift() || "";
  const index = first.indexOf("=");
  if (index < 0) return "";
  const name = first.slice(0, index).trim();
  const value = first.slice(index + 1);
  if (!name) return "";
  const kept = [];
  for (const part of parts) {
    const trimmed = part.trim();
    const lowered = trimmed.toLowerCase();
    if (!trimmed || lowered.startsWith("domain=") || lowered.startsWith("path=") || lowered.startsWith("samesite=") || lowered === "secure") continue;
    kept.push(trimmed);
  }
  kept.push("Path=/");
  kept.push("SameSite=Lax");
  if (secure) kept.push("Secure");
  return cookiePrefix(hostname) + name + "=" + value + "; " + kept.join("; ");
}

function proxiedAsset(raw, base, origin) {
  const value = unescapeHtml(String(raw || "")).trim();
  if (!value || value.startsWith("#") || value.startsWith("javascript:") || value.startsWith("mailto:") || value.startsWith("tel:") || value.startsWith("data:") || value.startsWith("blob:")) {
    return "";
  }
  try {
    const target = new URL(value, base).href;
    if (!allowedBrowseUrl(target)) return "";
    return browseHref(origin, target);
  } catch {
    return "";
  }
}

function rewriteSrcset(value, base, origin) {
  return String(value || "").split(",").map(part => {
    const bits = part.trim().split(/\s+/);
    if (!bits[0]) return part.trim();
    const proxied = proxiedAsset(bits[0], base, origin);
    if (!proxied) return part.trim();
    return [proxied, ...bits.slice(1)].join(" ");
  }).join(", ");
}

function rewriteAttr(tag, attrName, base, origin) {
  const attr = tag.match(new RegExp("(\\s" + attrName + "\\s*=\\s*)([\"'])([\\s\\S]*?)\\2", "i"));
  if (!attr) return tag;
  const proxied = attrName === "srcset" ? rewriteSrcset(unescapeHtml(attr[3]), base, origin) : proxiedAsset(attr[3], base, origin);
  if (!proxied) return tag;
  const start = attr.index + attr[1].length + attr[2].length;
  const end = start + attr[3].length;
  return tag.slice(0, start) + escapeAttr(proxied) + tag.slice(end);
}

export function rewriteBrowseCss(css, base, origin) {
  return String(css || "").replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (full, quote, raw) => {
    const proxied = proxiedAsset(raw, base, origin);
    return proxied ? `url("${proxied}")` : full;
  }).replace(/@import\s+(?:url\(\s*)?(['"])(.*?)\1/gi, (full, quote, raw) => {
    const proxied = proxiedAsset(raw, base, origin);
    return proxied ? `@import "${proxied}"` : full;
  });
}

export function isCssDocument(contentType, target) {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("text/css")) return true;
  try {
    return new URL(target).pathname.toLowerCase().endsWith(".css");
  } catch {
    return false;
  }
}

export function rewriteBrowseDocument(page, base, origin) {
  let cleaned = String(page || "").replace(/<base\b[^>]*>/gi, "");
  cleaned = cleaned.replace(/<meta\b[^>]*http-equiv\s*=\s*(["']?)Content-Security-Policy\1[^>]*>/gi, "");
  cleaned = cleaned.replace(/\sintegrity\s*=\s*(["']).*?\1/gi, "");
  cleaned = cleaned.replace(/<meta\b[^>]*http-equiv\s*=\s*(["']?)refresh\1[^>]*>/gi, tag => {
    const content = tag.match(/\scontent\s*=\s*(["'])([\s\S]*?)\1/i);
    if (!content) return tag;
    const match = content[2].match(/^\s*(\d+)\s*;\s*url\s*=\s*(.+)\s*$/i);
    if (!match) return tag;
    let target = "";
    try {
      target = new URL(match[2].trim().replace(/^['"]|['"]$/g, ""), base).href;
    } catch {
      return tag;
    }
    if (!allowedBrowseUrl(target)) return tag;
    return `<meta http-equiv="refresh" content="${match[1]};url=${escapeAttr(browseHref(origin, target))}">`;
  });
  const tagRe = /<(a|iframe|area|form|script|link|img|embed)\b[^>]*>/gi;
  cleaned = cleaned.replace(tagRe, tag => {
    const name = tag.match(/^<(a|iframe|area|form|script|link|img|embed)\b/i)[1].toLowerCase();
    let updated = tag;
    if (name === "link") {
      const rel = (tag.match(/\srel\s*=\s*(["'])(.*?)\1/i) || [])[2] || "";
      if (/\b(stylesheet|preload|modulepreload|prefetch|icon)\b/i.test(rel)) updated = rewriteAttr(updated, "href", base, origin);
    } else if (name === "a" || name === "area") {
      updated = rewriteAttr(updated, "href", base, origin);
    } else if (name === "form") {
      updated = rewriteAttr(updated, "action", base, origin);
    } else {
      updated = rewriteAttr(updated, "src", base, origin);
    }
    if (name === "img" || name === "source") updated = rewriteAttr(updated, "srcset", base, origin);
    updated = updated.replace(/\scrossorigin\s*=\s*(["']).*?\1/gi, "");
    updated = updated.replace(/(\starget\s*=\s*)(["'])_(?:parent|top)\2/i, "$1$2_self$2");
    return updated;
  });
  cleaned = cleaned.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, block => {
    const open = block.match(/^<style\b[^>]*>/i)[0];
    const css = block.slice(open.length, block.length - "</style>".length);
    return open + rewriteBrowseCss(css, base, origin) + "</style>";
  });
  const pageHost = new URL(base).hostname;
  const block = `<base href="${escapeAttr(base)}"><meta name="browse-target" content="${escapeAttr(base)}"><script>
(() => {
  const origin = ${JSON.stringify(origin)};
  const pageHost = ${JSON.stringify(pageHost)};
  try {
    const real = new URL(document.baseURI);
    history.replaceState(null, "", location.origin + real.pathname + real.search + real.hash);
  } catch (error) {}
  const prefix = "pb1_" + btoa(pageHost.toLowerCase()).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "") + "_";
  function toProxy(value) {
    try {
      const next = new URL(value, location.href);
      const proxyHost = location.hostname;
      if (next.hostname === proxyHost && next.pathname === "/api/browse" && next.searchParams.get("url")) return next.href;
      if (next.hostname === proxyHost) {
        const mapped = new URL(next.pathname + next.search + next.hash, document.baseURI);
        if (mapped.hostname === proxyHost) return value;
        return origin.replace(/\\/$/, "") + "/api/browse?url=" + encodeURIComponent(mapped.href);
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") return value;
      return origin.replace(/\\/$/, "") + "/api/browse?url=" + encodeURIComponent(next.href);
    } catch (error) {
      return value;
    }
  }
  function hookUrlProp(proto, prop) {
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || !desc.set || !desc.get) return;
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get() { return desc.get.call(this); },
        set(value) { desc.set.call(this, toProxy(String(value))); }
      });
    } catch (error) {}
  }
  hookUrlProp(HTMLScriptElement.prototype, "src");
  hookUrlProp(HTMLImageElement.prototype, "src");
  hookUrlProp(HTMLLinkElement.prototype, "href");
  try {
    const rawSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      const attr = String(name || "").toLowerCase();
      const tag = String(this.tagName || "").toUpperCase();
      if ((attr === "src" || attr === "href") && /^(SCRIPT|IMG|LINK)$/.test(tag)) {
        value = toProxy(String(value));
      }
      return rawSetAttribute.call(this, name, value);
    };
  } catch (error) {}
  try {
    const RawWorker = window.Worker;
    if (RawWorker) {
      window.Worker = function(url, options) { return new RawWorker(toProxy(String(url)), options); };
      window.Worker.prototype = RawWorker.prototype;
    }
  } catch (error) {}
  try {
    const cookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, "cookie") || Object.getOwnPropertyDescriptor(HTMLDocument.prototype, "cookie");
    if (cookieDesc && cookieDesc.get && cookieDesc.set) {
      Object.defineProperty(document, "cookie", {
        configurable: true,
        get() {
          return cookieDesc.get.call(document).split(";").map(part => part.trim()).filter(part => part.startsWith(prefix)).map(part => part.slice(prefix.length)).join("; ");
        },
        set(value) {
          const text = String(value || "");
          const index = text.indexOf("=");
          if (index < 0) return;
          const name = text.slice(0, index).trim();
          cookieDesc.set.call(document, prefix + name + text.slice(index));
        }
      });
    }
  } catch (error) {}
  const rawFetch = window.fetch;
  if (rawFetch) {
    window.fetch = function(input, init) {
      try {
        if (typeof input === "string" || input instanceof URL) return rawFetch.call(this, toProxy(String(input)), init);
        if (input && input.url) return rawFetch.call(this, new Request(toProxy(input.url), input), init);
      } catch (error) {}
      return rawFetch.call(this, input, init);
    };
  }
  try {
    const rawBeacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
    if (rawBeacon) {
      navigator.sendBeacon = function(url, data) {
        return rawBeacon(toProxy(String(url)), data);
      };
    }
  } catch (error) {}
  const rawOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    const args = Array.prototype.slice.call(arguments);
    try { args[1] = toProxy(String(url)); } catch (error) {}
    return rawOpen.apply(this, args);
  };
  function proxiedNavigation(value) {
    try {
      const next = new URL(String(value), location.href);
      if (next.origin === origin && next.pathname === "/api/browse") return next.href;
      if (next.protocol !== "http:" && next.protocol !== "https:") return String(value);
      return toProxy(next.href);
    } catch (error) {
      return value;
    }
  }
  try {
    const rawAssign = location.assign.bind(location);
    const rawReplace = location.replace.bind(location);
    location.assign = function(url) { return rawAssign(proxiedNavigation(url)); };
    location.replace = function(url) { return rawReplace(proxiedNavigation(url)); };
  } catch (error) {}
  try {
    const hrefDesc = Object.getOwnPropertyDescriptor(Location.prototype, "href");
    if (hrefDesc && hrefDesc.get && hrefDesc.set) {
      Object.defineProperty(location, "href", {
        configurable: true,
        get() { return hrefDesc.get.call(location); },
        set(value) { hrefDesc.set.call(location, proxiedNavigation(value)); }
      });
    }
  } catch (error) {}
  if (window.navigation && navigation.addEventListener) {
    navigation.addEventListener("navigate", event => {
      if (!event.cancelable || event.hashChange || event.downloadRequest) return;
      let dest;
      try { dest = new URL(event.destination.url); } catch (error) { return; }
      if (dest.origin === origin || (dest.protocol !== "http:" && dest.protocol !== "https:")) return;
      event.preventDefault();
      location.assign(toProxy(dest.href));
    });
  }
  window.addEventListener("click", event => {
    const link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!link) return;
    const href = link.getAttribute("href") || "";
    if (!href || href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:") || href.startsWith("tel:")) return;
    event.preventDefault();
    event.stopPropagation();
    location.href = toProxy(href.startsWith("http") || href.startsWith("/") ? link.href : href);
  }, true);
  const rawSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function() {
    try {
      const action = this.getAttribute("action") || document.baseURI;
      const url = new URL(action, document.baseURI);
      if ((this.method || "get").toLowerCase() === "get") {
        const data = new FormData(this);
        for (const [key, value] of data.entries()) url.searchParams.append(key, String(value));
      }
      location.href = toProxy(url.href);
      return;
    } catch (error) {}
    return rawSubmit.call(this);
  };
  window.addEventListener("submit", event => {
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
      event.stopPropagation();
      location.href = toProxy(url.href);
    } catch (error) {}
  }, true);
  function revealStuckResults() {
    const content = document.getElementById("b_content");
    if (!content || content.style.visibility !== "hidden") return;
    if (!document.querySelector("#b_results .b_algo, #b_results li")) return;
    content.style.visibility = "visible";
  }
  window.addEventListener("load", () => {
    window.setTimeout(revealStuckResults, 1200);
    window.setTimeout(revealStuckResults, 3000);
  });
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
  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > MAX_BYTES) throw new Error("Response is too large");
    return buffer;
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("Response is too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function fetchBrowseDocument(url, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const userAgent = options.userAgent || USER_AGENT;
  let current = url;
  let method = String(options.method || "GET").toUpperCase();
  if (method === "HEAD") method = "GET";
  let body = method === "POST" ? options.body || null : null;
  const setCookies = [];
  for (let hop = 0; hop < 5; hop += 1) {
    if (!allowedBrowseUrl(current)) throw new Error("Target blocked");
    const parsed = new URL(current);
    await assertPublicHost(parsed.hostname);
    const headers = {
      "User-Agent": userAgent,
      Accept: options.accept || "*/*",
      "Accept-Language": "en,de;q=0.8"
    };
    if (options.referer) headers.Referer = options.referer;
    if (options.originHeader) headers.Origin = options.originHeader;
    if (method === "POST" && options.contentType) headers["Content-Type"] = options.contentType;
    const cookie = upstreamCookieHeader(options.cookie || "", parsed.hostname);
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(current, {
      method,
      redirect: "manual",
      headers,
      body: method === "POST" ? body : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const hopCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const cookieLine of hopCookies) setCookies.push({ hostname: parsed.hostname, value: cookieLine });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Redirect missing location");
      current = new URL(location, current).href;
      if (response.status !== 307 && response.status !== 308) {
        method = "GET";
        body = null;
      }
      continue;
    }
    const buffer = await readLimited(response);
    const contentType = response.headers.get("content-type") || "";
    const text = buffer.toString("utf8");
    return { finalUrl: current, contentType, text, buffer, setCookies, status: response.status };
  }
  throw new Error("Too many redirects");
}

export function isHtmlDocument(contentType, text) {
  const lowered = String(text || "").trimStart().toLowerCase();
  return String(contentType || "").toLowerCase().includes("html")
    || lowered.startsWith("<!doctype html")
    || lowered.startsWith("<html");
}
