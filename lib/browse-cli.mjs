import { allowedBrowseUrl, fetchBrowseDocument, rewriteBrowseDocument } from "./browse-proxy.mjs";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const target = String(input.url || "");
const origin = String(input.origin || "http://127.0.0.1:8000");

function reply(status, contentType, body) {
  process.stdout.write(JSON.stringify({ status, contentType, body }));
}

if (!target || target.length > 4000 || !allowedBrowseUrl(target)) {
  reply(400, "text/plain; charset=utf-8", "This address cannot be opened");
} else {
  try {
    const upstream = await fetchBrowseDocument(target);
    const lowered = upstream.text.trimStart().toLowerCase();
    const html = upstream.contentType.toLowerCase().includes("html")
      || lowered.startsWith("<!doctype html")
      || lowered.startsWith("<html");
    if (!html) {
      reply(415, "text/plain; charset=utf-8", "Only HTML pages can be opened here");
    } else {
      reply(200, "text/html; charset=utf-8", rewriteBrowseDocument(upstream.text, upstream.finalUrl, origin));
    }
  } catch (error) {
    reply(502, "text/html; charset=utf-8", "<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>Die Seite konnte nicht geladen werden.</p>");
    console.error("browse fetch failed", target, error);
  }
}
