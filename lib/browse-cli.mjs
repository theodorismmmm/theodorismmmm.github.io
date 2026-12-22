import {
  allowedBrowseUrl,
  browseHref,
  browseTargetCookie,
  fetchBrowseDocument,
  isCssDocument,
  isHtmlDocument,
  mergeBrowseTarget,
  rewriteBrowseCss,
  rewriteBrowseDocument,
  rewriteSetCookie,
  targetFromBrowseRequest
} from "./browse-proxy.mjs";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const query = new URLSearchParams(String(input.query || ""));
const requestUrl = new URL("http://browse.local/api/browse?" + query.toString());
const browsePath = String(input.path || "");
const method = String(input.method || "GET").toUpperCase();
const hadUrl = Boolean(requestUrl.searchParams.get("url")) || (browsePath && browsePath !== "/api/browse");
let target = "";
if (browsePath && browsePath !== "/api/browse") {
  const base = targetFromBrowseRequest(new URL("http://browse.local/api/browse"), "", String(input.cookie || ""));
  try {
    target = new URL(browsePath + (query.toString() ? "?" + query.toString() : ""), new URL(base).origin).href;
  } catch {
    target = "";
  }
} else {
  target = targetFromBrowseRequest(requestUrl, String(input.referer || ""), String(input.cookie || "")) || String(input.url || "");
}
const origin = String(input.origin || "http://127.0.0.1:8000");

function reply(payload) {
  process.stdout.write(JSON.stringify(payload));
}

if (method !== "GET" && method !== "HEAD" && method !== "POST") {
  reply({ status: 405, contentType: "text/plain; charset=utf-8", body: "Method not allowed" });
} else if (!target || target.length > 4000 || !allowedBrowseUrl(target)) {
  reply({ status: 400, contentType: "text/plain; charset=utf-8", body: "This address cannot be opened" });
} else {
  const merged = mergeBrowseTarget(target, query);
  const secure = origin.startsWith("https:");
  if (method !== "POST" && (merged.changed || !hadUrl)) {
    const targetCookie = browseTargetCookie(merged.href, secure);
    reply({
      status: 302,
      contentType: "text/plain; charset=utf-8",
      location: browseHref(origin, merged.href),
      setCookies: targetCookie ? [targetCookie] : [],
      body: ""
    });
  } else {
    try {
      const pageTarget = targetFromBrowseRequest(new URL("http://browse.local/api/browse"), "", String(input.cookie || "")) || merged.href;
      let referer = pageTarget;
      let originHeader = "";
      try {
        originHeader = new URL(pageTarget).origin;
        referer = originHeader + "/";
      } catch {}
      const upstream = await fetchBrowseDocument(merged.href, {
        cookie: String(input.cookie || ""),
        userAgent: String(input.userAgent || ""),
        accept: String(input.accept || ""),
        method,
        body: input.bodyBase64 ? Buffer.from(String(input.bodyBase64), "base64") : null,
        contentType: String(input.contentType || ""),
        referer,
        originHeader
      });
      const setCookies = (upstream.setCookies || []).map(item => rewriteSetCookie(item.value, item.hostname, secure)).filter(Boolean);
      const html = isHtmlDocument(upstream.contentType, upstream.text);
      if (html) {
        const targetCookie = browseTargetCookie(upstream.finalUrl || merged.href, secure);
        if (targetCookie) setCookies.push(targetCookie);
      }
      if (isCssDocument(upstream.contentType, upstream.finalUrl || merged.href)) {
        reply({
          status: upstream.status || 200,
          contentType: "text/css; charset=utf-8",
          body: rewriteBrowseCss(upstream.text, upstream.finalUrl || merged.href, origin),
          setCookies
        });
      } else if (!html) {
        reply({
          status: upstream.status || 200,
          contentType: upstream.contentType || "application/octet-stream",
          bodyBase64: upstream.buffer.toString("base64"),
          setCookies
        });
      } else {
        reply({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: rewriteBrowseDocument(upstream.text, upstream.finalUrl, origin),
          setCookies
        });
      }
    } catch (error) {
      reply({
        status: 502,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>Die Seite konnte nicht geladen werden.</p>"
      });
      console.error("browse fetch failed", target, error);
    }
  }
}
