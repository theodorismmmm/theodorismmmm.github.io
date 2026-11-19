const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_BYTES = 8_000_000;
const MAX_POST = 2_000_000;

function hostAllowed(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" || host === "youtube-nocookie.com" || host.endsWith(".youtube-nocookie.com");
}

export function allowedTarget(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "80" && url.port !== "443") return false;
  if (!hostAllowed(url.hostname)) return false;
  if (url.pathname.includes("/videoplayback")) return false;
  return true;
}

function matchingBrace(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function embedJson(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function stripAds(value) {
  if (Array.isArray(value)) {
    return value.map(stripAds).filter(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return true;
      return !("adPlacementRenderer" in item || "adSlotRenderer" in item || "mastheadAdRenderer" in item || "inFeedAdLayoutRenderer" in item || "bannerPromoRenderer" in item || "promotedSparklesWebRenderer" in item);
    });
  }
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "adPlacements" || key === "playerAds" || key === "adSlots" || key === "adBreakHeartbeatParams") continue;
    out[key] = stripAds(child);
  }
  return out;
}

function rewritePlayerResponse(html) {
  const token = "ytInitialPlayerResponse";
  let cursor = 0;
  let result = html;
  while (cursor < result.length) {
    const at = result.indexOf(token, cursor);
    if (at < 0) break;
    const brace = result.indexOf("{", at);
    if (brace < 0 || brace - at > 80) {
      cursor = at + token.length;
      continue;
    }
    const end = matchingBrace(result, brace);
    if (end < 0) break;
    try {
      const data = JSON.parse(result.slice(brace, end));
      const next = embedJson(stripAds(data));
      result = result.slice(0, brace) + next + result.slice(end);
      cursor = brace + next.length;
    } catch {
      cursor = end;
    }
  }
  return result;
}

function proxyHref(origin, target) {
  return origin.replace(/\/$/, "") + "/api/yt?url=" + encodeURIComponent(target);
}

function rewriteAnchors(html, base, origin) {
  return html.replace(/<a\b[^>]*>/gi, tag => {
    const match = tag.match(/(\shref\s*=\s*)(["'])([\s\S]*?)\2/i);
    if (!match) return tag;
    const raw = match[3].trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("mailto:")) return tag;
    let target;
    try { target = new URL(raw, base).href; } catch { return tag; }
    if (!allowedTarget(target)) return tag;
    const path = new URL(target).pathname;
    if (path !== "/watch" && path !== "/results" && path !== "/shorts" && !path.startsWith("/shorts/") && path !== "/playlist") return tag;
    const start = match.index + match[1].length + match[2].length;
    const end = start + match[3].length;
    return tag.slice(0, start) + proxyHref(origin, target) + tag.slice(end);
  });
}

export function rewriteWatchHtml(html, finalUrl, origin) {
  let page = rewriteAnchors(rewritePlayerResponse(html), finalUrl, origin).replace(/<base\b[^>]*>/gi, "");
  const block = `<script src="${origin.replace(/\/$/, "")}/ytblock.js"></script><base href="${finalUrl.replace(/"/g, "%22")}">`;
  const head = page.match(/<head\b[^>]*>/i);
  if (!head) return "<head>" + block + "</head>" + page;
  const index = head.index + head[0].length;
  return page.slice(0, index) + block + page.slice(index);
}

function runsText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (typeof node.simpleText === "string") return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map(run => run.text || "").join("");
  return "";
}

function collectVideos(value, out, seen) {
  if (!value || typeof value !== "object") return;
  if (typeof value.videoId === "string" && /^[\w-]{11}$/.test(value.videoId)) {
    const title = runsText(value.title) || runsText(value.headline);
    if (title && !seen.has(value.videoId)) {
      const thumbs = value.thumbnail && Array.isArray(value.thumbnail.thumbnails) ? value.thumbnail.thumbnails : [];
      const thumb = thumbs.length ? thumbs[thumbs.length - 1].url : "https://i.ytimg.com/vi/" + value.videoId + "/hqdefault.jpg";
      seen.add(value.videoId);
      out.push({
        id: value.videoId,
        title,
        author: runsText(value.ownerText) || runsText(value.shortBylineText) || runsText(value.longBylineText),
        length: runsText(value.lengthText),
        thumbnail: thumb
      });
    }
  }
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) collectVideos(child, out, seen);
}

function extractInitialData(html) {
  const token = "ytInitialData";
  const at = html.indexOf(token);
  if (at < 0) return null;
  const brace = html.indexOf("{", at);
  if (brace < 0 || brace - at > 80) return null;
  const end = matchingBrace(html, brace);
  if (end < 0) return null;
  try { return JSON.parse(html.slice(brace, end)); } catch { return null; }
}

async function readLimited(response) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Response is too large");
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_BYTES) throw new Error("Response is too large");
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > MAX_BYTES) throw new Error("Response is too large");
      chunks.push(Buffer.from(value));
      received += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks, received);
}

export async function fetchYoutube(target, { method = "GET", body = null, contentType = "", timeoutMs = 15000 } = {}) {
  let current = target;
  let currentMethod = method;
  let currentBody = body;
  for (let hop = 0; hop < 5; hop += 1) {
    if (!allowedTarget(current)) throw new Error("Target blocked");
    const response = await fetch(current, {
      method: currentMethod,
      redirect: "manual",
      body: currentMethod === "GET" || currentMethod === "HEAD" ? undefined : currentBody,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "*/*",
        "Accept-Language": "en,de;q=0.8",
        Origin: "https://www.youtube.com",
        Referer: "https://www.youtube.com/",
        ...(contentType && currentBody ? { "Content-Type": contentType } : {})
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error("Redirect missing location");
      current = new URL(location, current).href;
      if (response.status !== 307 && response.status !== 308) {
        currentMethod = "GET";
        currentBody = null;
      }
      continue;
    }
    const buffer = await readLimited(response);
    return {
      status: response.status,
      finalUrl: current,
      contentType: response.headers.get("content-type") || "application/octet-stream",
      buffer
    };
  }
  throw new Error("Too many redirects");
}

export async function searchYoutube(query, timeoutMs = 15000) {
  const trimmed = query.trim().slice(0, 200);
  if (!trimmed) return [];
  const target = "https://www.youtube.com/results?search_query=" + encodeURIComponent(trimmed);
  const upstream = await fetchYoutube(target, { timeoutMs });
  const html = upstream.buffer.toString("utf8");
  const data = extractInitialData(html);
  const results = [];
  collectVideos(data, results, new Set());
  return results.slice(0, 24);
}

function b64(value) {
  return Buffer.from(value).toString("base64");
}

export function allowedMedia(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host !== "googlevideo.com" && !host.endsWith(".googlevideo.com")) return false;
  return url.pathname === "/videoplayback" || url.pathname.startsWith("/api/manifest/");
}

export function boundedRange(header) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(header || "");
  const start = match ? Number(match[1]) : 0;
  const requested = match && match[2] !== "" ? Number(match[2]) : start + 2_000_000 - 1;
  const end = Math.min(requested, start + 2_000_000 - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "bytes=0-1999999";
  return `bytes=${start}-${end}`;
}

export async function streamYoutube(id, timeoutMs = 15000) {
  if (!/^[\w-]{11}$/.test(id)) throw new Error("Bad id");
  const response = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      "X-YouTube-Client-Name": "101",
      "X-YouTube-Client-Version": "1.02"
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: "VISIONOS",
          clientVersion: "1.02",
          hl: "en",
          gl: "US",
          deviceMake: "Apple",
          deviceModel: "RealityDevice17,1",
          osName: "visionOS",
          osVersion: "26.5.23O471"
        }
      },
      videoId: id,
      contentCheckOk: true,
      racyCheckOk: true
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const data = await response.json();
  if (data.playabilityStatus?.status !== "OK") throw new Error(data.playabilityStatus?.reason || "Unavailable");
  const formats = (data.streamingData?.adaptiveFormats || []).filter(format => format.url && format.mimeType);
  const videos = formats.filter(format => format.mimeType.startsWith("video/mp4") && format.height).sort((a, b) => a.height - b.height);
  const video = videos.find(format => format.height >= 720) || videos[videos.length - 1];
  const audio = formats.filter(format => format.mimeType.startsWith("audio/mp4")).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  if (!video || !audio) throw new Error("No playable format");
  return {
    id,
    title: data.videoDetails?.title || "",
    author: data.videoDetails?.author || "",
    video: video.url,
    audio: audio.url,
    quality: video.qualityLabel || ""
  };
}

export async function handleYt({ method = "GET", target = "", search = "", stream = "", bodyBase64 = "", contentType = "", origin = "http://127.0.0.1:8000", timeoutMs = 15000 } = {}) {
  try {
    if (stream) {
      try {
        const media = await streamYoutube(stream, timeoutMs);
        return { status: 200, contentType: "application/json; charset=utf-8", bodyBase64: b64(JSON.stringify(media)) };
      } catch {
        return { status: 502, contentType: "application/json; charset=utf-8", bodyBase64: b64(JSON.stringify({ error: "Dieses Video kann nicht abgespielt werden." })) };
      }
    }
    if (search) {
      const results = await searchYoutube(search, timeoutMs);
      return { status: 200, contentType: "application/json; charset=utf-8", bodyBase64: b64(JSON.stringify({ results })) };
    }
    if (!target || target.length > 8000 || !allowedTarget(target)) {
      return { status: 400, contentType: "text/plain; charset=utf-8", bodyBase64: b64("Only YouTube pages can be opened here") };
    }
    const body = bodyBase64 ? Buffer.from(bodyBase64, "base64") : null;
    if (body && body.length > MAX_POST) {
      return { status: 413, contentType: "text/plain; charset=utf-8", bodyBase64: b64("Request is too large") };
    }
    const upstream = await fetchYoutube(target, { method, body, contentType, timeoutMs });
    const type = upstream.contentType.toLowerCase();
    const head = upstream.buffer.slice(0, 80).toString("utf8").trim().toLowerCase();
    if (type.includes("html") || head.startsWith("<!doctype html") || head.startsWith("<html")) {
      const html = rewriteWatchHtml(upstream.buffer.toString("utf8"), upstream.finalUrl, origin);
      return { status: 200, contentType: "text/html; charset=utf-8", bodyBase64: b64(html) };
    }
    if (type.includes("json") || head.startsWith("{") || head.startsWith("[") || head.startsWith(")]}'")) {
      let text = upstream.buffer.toString("utf8");
      let prefix = "";
      if (text.startsWith(")]}'")) {
        const nl = text.indexOf("\n");
        prefix = text.slice(0, nl + 1);
        text = text.slice(nl + 1);
      }
      try {
        text = prefix + embedJson(stripAds(JSON.parse(text)));
      } catch {
        text = prefix + text;
      }
      return { status: upstream.status, contentType: "application/json; charset=utf-8", bodyBase64: b64(text) };
    }
    return { status: upstream.status, contentType: upstream.contentType, bodyBase64: upstream.buffer.toString("base64") };
  } catch (error) {
    const page = "<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>YouTube konnte nicht geladen werden.</p>";
    return { status: 502, contentType: "text/html; charset=utf-8", bodyBase64: b64(page), error: String(error && error.message || error) };
  }
}
