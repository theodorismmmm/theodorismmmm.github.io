import { gunzipSync } from "node:zlib";

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_BYTES = 8_000_000;
const MAX_POST = 2_000_000;

function hostAllowed(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" || host === "youtube-nocookie.com" || host.endsWith(".youtube-nocookie.com");
}

function mediaHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "googlevideo.com" || host.endsWith(".googlevideo.com");
}

export function allowedTarget(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "80" && url.port !== "443") return false;
  if (mediaHost(url.hostname)) return url.pathname === "/videoplayback" || url.pathname.startsWith("/api/manifest/") || url.pathname === "/generate_204";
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
    if (key === "adSlots" || key === "adBreakHeartbeatParams") continue;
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
      const data = stripAds(JSON.parse(result.slice(brace, end)));
      const next = embedJson(data);
      result = result.slice(0, brace) + next + result.slice(end);
      cursor = brace + next.length;
    } catch {
      cursor = end;
    }
  }
  return result;
}

function pageHref(origin, target) {
  const url = new URL(target);
  return origin.replace(/\/$/, "") + url.pathname + url.search + url.hash;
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
    return tag.slice(0, start) + pageHref(origin, target) + tag.slice(end);
  });
}

function decodeJsString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== "\\") {
      out += raw[i];
      continue;
    }
    const next = raw[i + 1];
    if (next === "x" && i + 3 < raw.length) {
      out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 4), 16));
      i += 3;
    } else if (next === "u" && i + 5 < raw.length) {
      out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
    } else if (next === "n") { out += "\n"; i += 1; }
    else if (next === "r") { out += "\r"; i += 1; }
    else if (next === "t") { out += "\t"; i += 1; }
    else if (next === "\\" || next === "'" || next === "\"") { out += next; i += 1; }
    else out += next || "";
  }
  return out;
}

function rewriteReel(html) {
  const token = "ytInitialReelWatchSequenceResponse = '";
  const at = html.indexOf(token);
  if (at < 0) return html;
  const start = at + token.length;
  const end = html.indexOf("';", start);
  if (end < 0) return html;
  try {
    const data = stripAds(JSON.parse(decodeJsString(html.slice(start, end))));
    return html.slice(0, at) + "ytInitialReelWatchSequenceResponse = " + JSON.stringify(JSON.stringify(data)) + html.slice(end + 1);
  } catch {
    return html;
  }
}

export function rewriteWatchHtml(html, finalUrl, origin) {
  let page = rewriteAnchors(rewriteReel(rewritePlayerResponse(html)), finalUrl, origin).replace(/<base\b[^>]*>/gi, "");
  const block = `<script src="${origin.replace(/\/$/, "")}/ytblock.js"></script>`;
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

const FORWARDED_HEADERS = new Set([
  "content-type",
  "x-youtube-client-name",
  "x-youtube-client-version",
  "x-youtube-bootstrap-logged-in",
  "x-youtube-client-form-factor",
  "x-goog-visitor-id"
]);

export function forwardedHeaders(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, value] of Object.entries(input)) {
    const name = String(key).toLowerCase();
    if (!FORWARDED_HEADERS.has(name)) continue;
    const text = String(value || "");
    if (!text || text.length > 8000) continue;
    out[name] = text;
  }
  return out;
}

function prepareBody(body) {
  if (!body || body.length < 2 || body[0] !== 0x1f || body[1] !== 0x8b) return body;
  try { return gunzipSync(body); } catch { return body; }
}

export async function fetchYoutube(target, { method = "GET", body = null, contentType = "", headers = {}, range = "", timeoutMs = 15000 } = {}) {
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
        ...headers,
        ...(range ? { Range: range } : {}),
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
      contentRange: response.headers.get("content-range") || "",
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

const PLAYBACK_CLIENTS = [
  {
    id: "3",
    version: "20.10.38",
    ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
    client: { clientName: "ANDROID", clientVersion: "20.10.38", hl: "en", gl: "US", androidSdkVersion: 34 }
  },
  {
    id: "101",
    version: "1.02",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
    client: { clientName: "VISIONOS", clientVersion: "1.02", hl: "en", gl: "US" }
  }
];

const streamCache = new Map();

function pickFormat(formats, track) {
  const usable = formats.filter(format => format.url && format.mimeType);
  const muxed = usable
    .filter(format => format.mimeType.startsWith("video/mp4") && format.mimeType.includes("mp4a") && format.height)
    .sort((a, b) => b.height - a.height);
  if (track !== "audio" && muxed.length) return { format: muxed[0], muxed: true };
  if (track === "audio") {
    const audio = usable.filter(format => format.mimeType.startsWith("audio/mp4")).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    if (audio) return { format: audio, muxed: false };
    if (muxed[0]) return { format: muxed[0], muxed: true };
  }
  const videos = usable.filter(format => format.mimeType.startsWith("video/mp4") && format.height).sort((a, b) => a.height - b.height);
  const video = videos.find(format => format.height >= 720) || videos[videos.length - 1];
  if (!video) return null;
  return { format: video, muxed: video.mimeType.includes("mp4a") };
}

async function playerFormats(id, client, timeoutMs) {
  const response = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": client.ua,
      "X-YouTube-Client-Name": client.id,
      "X-YouTube-Client-Version": client.version
    },
    body: JSON.stringify({
      context: { client: client.client },
      videoId: id,
      contentCheckOk: true,
      racyCheckOk: true
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) return [];
  const data = await response.json();
  if (data.playabilityStatus?.status !== "OK") return [];
  return [...(data.streamingData?.formats || []), ...(data.streamingData?.adaptiveFormats || [])];
}

async function readMedia(url, range, timeoutMs) {
  const upstream = await fetch(url, {
    headers: {
      Range: range || "bytes=0-1999999",
      Origin: "https://www.youtube.com",
      Referer: "https://www.youtube.com/",
      "User-Agent": USER_AGENT
    },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (upstream.status !== 200 && upstream.status !== 206) {
    await upstream.body?.cancel().catch(() => {});
    return null;
  }
  return {
    status: upstream.status,
    contentType: upstream.headers.get("content-type") || "video/mp4",
    contentRange: upstream.headers.get("content-range") || "",
    buffer: await readLimited(upstream)
  };
}

export async function freshPlayback(id, range = "bytes=0-1999999", timeoutMs = 15000, track = "video") {
  if (!/^[\w-]{11}$/.test(id)) throw new Error("Bad id");
  const key = `${id}|${track === "audio" ? "audio" : "video"}`;
  const cached = streamCache.get(key);
  if (cached && cached.expires > Date.now()) {
    const hit = await readMedia(cached.url, range, timeoutMs);
    if (hit) return { ...hit, muxed: cached.muxed };
    streamCache.delete(key);
  }
  let lastError = "No playable format";
  for (const client of PLAYBACK_CLIENTS) {
    try {
      const chosen = pickFormat(await playerFormats(id, client, timeoutMs), track);
      if (!chosen) continue;
      const media = await readMedia(chosen.format.url, range, timeoutMs);
      if (!media) {
        lastError = "Video request was rejected";
        continue;
      }
      streamCache.set(key, { url: chosen.format.url, muxed: chosen.muxed, expires: Date.now() + 60 * 60 * 1000 });
      return { ...media, muxed: chosen.muxed };
    } catch (error) {
      lastError = error instanceof Error ? error.message : lastError;
    }
  }
  throw new Error(lastError);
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

export async function handleYt({ method = "GET", target = "", search = "", stream = "", play = "", range = "", bodyBase64 = "", contentType = "", headers = {}, origin = "http://127.0.0.1:8000", timeoutMs = 15000 } = {}) {
  try {
    if (play) {
      try {
        const media = await freshPlayback(play, range || "bytes=0-1999999", timeoutMs, headers.track === "audio" ? "audio" : "video");
        return { status: media.status, contentType: media.contentType, contentRange: media.contentRange, muxed: media.muxed === true, bodyBase64: media.buffer.toString("base64") };
      } catch {
        return { status: 502, contentType: "text/plain; charset=utf-8", bodyBase64: b64("Video konnte nicht geladen werden") };
      }
    }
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
    if (!target || target.length > 12000 || !allowedTarget(target)) {
      return { status: 400, contentType: "text/plain; charset=utf-8", bodyBase64: b64("Only YouTube pages can be opened here") };
    }
    const body = prepareBody(bodyBase64 ? Buffer.from(bodyBase64, "base64") : null);
    if (body && body.length > MAX_POST) {
      return { status: 413, contentType: "text/plain; charset=utf-8", bodyBase64: b64("Request is too large") };
    }
    const rangedMedia = allowedMedia(target) && (method === "GET" || method === "HEAD");
    const upstream = await fetchYoutube(target, {
      method,
      body,
      contentType,
      headers: forwardedHeaders(headers),
      range: rangedMedia ? boundedRange(range) : "",
      timeoutMs
    });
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
    return {
      status: upstream.status,
      contentType: upstream.contentType,
      contentRange: upstream.contentRange || "",
      bodyBase64: upstream.buffer.toString("base64")
    };
  } catch (error) {
    const page = "<!doctype html><meta charset=utf-8><title>Nicht geladen</title><p>YouTube konnte nicht geladen werden.</p>";
    return { status: 502, contentType: "text/html; charset=utf-8", bodyBase64: b64(page), error: String(error && error.message || error) };
  }
}
