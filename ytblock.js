/* Injected into proxied YouTube pages. Keeps the real site on this origin and rushes ads. */
(() => {
  "use strict";

  function requestUrl(input) {
    if (typeof input === "string") return input;
    if (!input) return "";
    try {
      const getter = Object.getOwnPropertyDescriptor(Request.prototype, "url");
      if (getter && getter.get) return getter.get.call(input);
    } catch (error) {}
    return input.url || "";
  }

  function requestMethod(input, init) {
    if (init && init.method) return String(init.method).toUpperCase();
    if (input && typeof input !== "string") {
      try {
        const getter = Object.getOwnPropertyDescriptor(Request.prototype, "method");
        if (getter && getter.get) return getter.get.call(input);
      } catch (error) {}
      return input.method || "GET";
    }
    return "GET";
  }

  function asUrl(value) {
    try { return new URL(value, document.baseURI); } catch (error) { return null; }
  }

  function isYoutube(url) {
    const host = url.hostname.toLowerCase();
    return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" || host === "youtube-nocookie.com" || host.endsWith(".youtube-nocookie.com");
  }

  function isMedia(url) {
    const host = url.hostname.toLowerCase();
    if (host !== "googlevideo.com" && !host.endsWith(".googlevideo.com")) return false;
    return url.pathname === "/videoplayback" || url.pathname.startsWith("/api/manifest/") || url.pathname === "/generate_204";
  }

  function toProxy(value) {
    const url = typeof value === "string" ? asUrl(value) : value;
    const page = new URL(location.href);
    page.hash = "";
    page.search = "";
    page.pathname = "/api/yt";
    page.searchParams.set("url", url.href);
    return page.href;
  }

  function playableMedia(url) {
    const expire = Number(url.searchParams.get("expire"));
    if (!Number.isFinite(expire) || expire <= 0) return true;
    return expire < Date.now() / 1000 + 60 * 60 * 24 * 800;
  }

  function shouldProxy(value) {
    const url = typeof value === "string" ? asUrl(value) : value;
    if (!url || url.pathname === "/api/yt") return false;
    if (isMedia(url)) return false;
    if (!isYoutube(url)) return false;
    if (url.pathname.includes("/videoplayback")) return false;
    return true;
  }

  function matchingBrace(text, start) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === "\"") inString = false;
        continue;
      }
      if (char === "\"") inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function playerObject(html) {
    const token = "ytInitialPlayerResponse";
    const at = html.indexOf(token);
    if (at < 0) return null;
    const brace = html.indexOf("{", at);
    if (brace < 0 || brace - at > 80) return null;
    const end = matchingBrace(html, brace);
    if (end < 0) return null;
    try { return JSON.parse(html.slice(brace, end + 1)); } catch (error) { return null; }
  }

  function playable(data, videoId) {
    return !!(data && data.playabilityStatus && data.playabilityStatus.status === "OK" && data.streamingData && (!videoId || !data.videoDetails || data.videoDetails.videoId === videoId));
  }

  const playerCache = new Map();
  async function playerFor(videoId) {
    if (!videoId) return null;
    if (playerCache.has(videoId)) return playerCache.get(videoId);
    const initial = window.ytInitialPlayerResponse;
    if (playable(initial, videoId)) {
      playerCache.set(videoId, initial);
      return initial;
    }
    try {
      const html = await origFetch(toProxy("https://www.youtube.com/shorts/" + videoId)).then(response => response.text());
      const data = playerObject(html);
      if (playable(data, videoId)) {
        playerCache.set(videoId, data);
        return data;
      }
    } catch (error) {}
    return null;
  }

  async function requestBody(input, init) {
    if (typeof Request !== "undefined" && input instanceof Request) return new Uint8Array(await Request.prototype.arrayBuffer.call(input));
    if (init && init.body && typeof init.body.getReader === "function") return new Uint8Array(await new Response(init.body).arrayBuffer());
    if (init && typeof init.body === "string") return new TextEncoder().encode(init.body);
    if (init && init.body instanceof ArrayBuffer) return new Uint8Array(init.body);
    return new Uint8Array();
  }

  async function decodeBody(bytes) {
    if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== "undefined") {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      return new TextDecoder().decode(await new Response(stream).arrayBuffer());
    }
    return new TextDecoder().decode(bytes);
  }

  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = async function fetchProxied(input, init) {
      const raw = requestUrl(input);
      const url = raw ? asUrl(raw) : null;
      if (url && url.pathname === "/youtubei/v1/player") {
        const bytes = await requestBody(input, init);
        let videoId = "";
        try { videoId = JSON.parse(await decodeBody(bytes)).videoId || ""; } catch (error) {}
        const data = await playerFor(videoId);
        if (data) return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
        if (shouldProxy(raw)) {
          const headers = input instanceof Request ? input.headers : init && init.headers;
          return origFetch(toProxy(raw), { method: requestMethod(input, init), headers, body: bytes.byteLength ? bytes : undefined });
        }
      }
      if (raw && shouldProxy(raw)) {
        const next = toProxy(raw);
        if (typeof Request !== "undefined" && input instanceof Request) {
          const method = requestMethod(input, init);
          const body = method === "GET" || method === "HEAD" ? undefined : await Request.prototype.arrayBuffer.call(input);
          return origFetch(next, {
            method,
            headers: input.headers,
            body: body && body.byteLength ? body : undefined,
            credentials: input.credentials,
            cache: input.cache,
            redirect: input.redirect,
            referrer: input.referrer,
            referrerPolicy: input.referrerPolicy,
            integrity: input.integrity
          });
        }
        if (init && init.body && typeof init.body.getReader === "function") {
          const body = await new Response(init.body).arrayBuffer();
          const nextInit = Object.assign({}, init, { body: body.byteLength ? body : undefined });
          delete nextInit.duplex;
          return origFetch(next, nextInit);
        }
        return origFetch(next, init);
      }
      return origFetch(input, init);
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function openProxied(method, url) {
    const args = Array.prototype.slice.call(arguments);
    if (typeof url === "string" && shouldProxy(url)) args[1] = toProxy(url);
    return origOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function sendProxied() {
    return origSend.apply(this, arguments);
  };

  function sameSitePath(url) {
    return url.pathname + url.search + url.hash;
  }

  function historyUrl(url) {
    if (url == null) return url;
    const parsed = asUrl(typeof url === "string" ? url : String(url));
    if (!parsed || !isYoutube(parsed)) return url;
    return sameSitePath(parsed);
  }

  const pushState = history.pushState.bind(history);
  const replaceState = history.replaceState.bind(history);
  history.pushState = function pushProxied(state, title, url) {
    return pushState(state, title, historyUrl(url));
  };
  history.replaceState = function replaceProxied(state, title, url) {
    return replaceState(state, title, historyUrl(url));
  };

  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!link) return;
    const url = asUrl(link.href);
    if (!url || !isYoutube(url)) return;
    event.preventDefault();
    location.href = sameSitePath(url);
  }, false);

  if (window.navigation) {
    navigation.addEventListener("navigate", event => {
      if (event.destination.sameDocument) return;
      let url;
      try { url = new URL(event.destination.url); } catch (error) { return; }
      if (/accounts\.google\.com|ServiceLogin|\/signin/i.test(url.href)) {
        event.preventDefault();
        startDirect();
        return;
      }
      if (!isYoutube(url)) return;
      event.preventDefault();
      location.href = sameSitePath(url);
    });
  }

  function pageVideoId() {
    try {
      const nested = new URL(location.href).searchParams.get("url") || "";
      const match = (location.pathname + location.search + " " + nested).match(/(?:[?&]v=|\/shorts\/|\/embed\/|youtu\.be\/)([\w-]{11})/);
      if (match) return match[1];
    } catch (error) {}
    const details = window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.videoDetails;
    return details && details.videoId ? details.videoId : "";
  }

  const playbackStyle = document.createElement("style");
  playbackStyle.textContent = "#yt-direct-player{position:absolute;inset:0;width:100%;height:100%;z-index:30;background:#000;object-fit:contain}html[data-yt-direct='shorts'] #yt-direct-player{pointer-events:none}html[data-yt-direct] .html5-video-container video:not(#yt-direct-player){opacity:0 !important}html[data-yt-direct] .ytp-cued-thumbnail-overlay,html[data-yt-direct] .ytp-large-play-button,html[data-yt-direct] ytd-enforcement-message-view-model,html[data-yt-direct='watch'] .ytp-chrome-bottom,html[data-yt-direct='watch'] .ytp-chrome-top,html[data-yt-direct='watch'] .ytp-gradient-bottom{display:none !important}";
  document.documentElement.appendChild(playbackStyle);

  const STREAM_CLIENTS = [
    { clientName: "ANDROID", clientVersion: "21.26.364", androidSdkVersion: 30, osName: "Android", osVersion: "11", hl: "en", gl: "US" },
    { clientName: "ANDROID_VR", clientVersion: "1.62.27", deviceMake: "Oculus", deviceModel: "Quest 3", osName: "Android", osVersion: "12L", androidSdkVersion: 32, hl: "en", gl: "US" }
  ];
  const BRIDGE_HTML = "<!doctype html><title></title><script>" +
    "window.addEventListener('message',function(event){" +
    "var data=event.data||{};" +
    "if(data.source!=='arcade-play'||!/^[-\\w]{11}$/.test(data.id||'')||!data.client)return;" +
    "var body=JSON.stringify({context:{client:data.client},videoId:data.id,contentCheckOk:true,racyCheckOk:true});" +
    "fetch('https://youtubei.googleapis.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false',{method:'POST',headers:{'Content-Type':'text/plain;charset=UTF-8'},body:body})" +
    ".then(function(res){return res.json();}).then(function(json){" +
    "var streaming=json.streamingData||{};" +
    "var formats=(streaming.formats||[]).concat(streaming.adaptiveFormats||[]);" +
    "var muxed=formats.filter(function(item){return item.url&&item.mimeType&&item.mimeType.indexOf('video/mp4')===0&&item.mimeType.indexOf('mp4a')!==-1;})" +
    ".sort(function(a,b){return (b.height||0)-(a.height||0);})[0];" +
    "parent.postMessage({source:'arcade-stream',token:data.token,id:data.id,status:(json.playabilityStatus&&json.playabilityStatus.status)||'',url:muxed?muxed.url:''},'*');" +
    "}).catch(function(){parent.postMessage({source:'arcade-stream',token:data.token,id:data.id,status:'error',url:''},'*');});" +
    "});</script>";

  let wantSound = false;
  let playToken = 0;
  const failedUntil = new Map();

  function shortsPage() {
    return location.pathname === "/shorts" || location.pathname.indexOf("/shorts/") === 0;
  }

  function playerHost() {
    const nodes = Array.prototype.filter.call(document.querySelectorAll(shortsPage() ? "#shorts-player" : "#movie_player"), node => node.isConnected);
    const visible = Array.prototype.filter.call(nodes, node => {
      const box = node.getBoundingClientRect();
      return box.width > 40 && box.height > 40 && box.bottom > 0 && box.top < window.innerHeight;
    });
    visible.sort((a, b) => {
      const aBox = a.getBoundingClientRect();
      const bBox = b.getBoundingClientRect();
      return (bBox.width * bBox.height) - (aBox.width * aBox.height);
    });
    return visible[0] || null;
  }

  function mountHost() {
    return playerHost();
  }

  function bridgeFrame() {
    let frame = document.getElementById("yt-direct-bridge");
    if (frame) return frame;
    frame = document.createElement("iframe");
    frame.id = "yt-direct-bridge";
    frame.sandbox = "allow-scripts";
    frame.title = "";
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.cssText = "position:absolute;width:0;height:0;border:0;visibility:hidden";
    frame.srcdoc = BRIDGE_HTML;
    frame.addEventListener("load", () => { frame.dataset.ready = "1"; });
    document.documentElement.appendChild(frame);
    return frame;
  }

  function requestStream(id, client) {
    const frame = bridgeFrame();
    const token = id + ":" + client.clientName + ":" + Math.random().toString(36).slice(2);
    return new Promise(resolve => {
      const timer = window.setTimeout(() => finish({ url: "", status: "timeout" }), 12000);
      function finish(data) {
        window.clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve(data || { url: "", status: "error" });
      }
      function onMessage(event) {
        if (event.source !== frame.contentWindow) return;
        const data = event.data;
        if (!data || data.source !== "arcade-stream" || data.token !== token) return;
        finish(data);
      }
      window.addEventListener("message", onMessage);
      const send = () => {
        if (!frame.contentWindow) return;
        frame.contentWindow.postMessage({ source: "arcade-play", id: id, token: token, client: client }, "*");
      };
      if (frame.dataset.ready === "1") send();
      else frame.addEventListener("load", send, { once: true });
    });
  }

  function directVideo() {
    let video = document.getElementById("yt-direct-player");
    if (video) return video;
    video = document.createElement("video");
    video.id = "yt-direct-player";
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.preload = "auto";
    video.controls = false;
    return video;
  }

  function urlVariants(url) {
    const variants = [url];
    try {
      const parsed = new URL(url);
      if (parsed.searchParams.has("n")) {
        parsed.searchParams.delete("n");
        variants.push(parsed.href);
      }
    } catch (error) {}
    return variants;
  }

  function startVideo(video, url) {
    return new Promise(resolve => {
      let settled = false;
      const finish = ok => {
        if (settled) return;
        settled = true;
        video.removeEventListener("error", onError);
        video.removeEventListener("timeupdate", onTime);
        resolve(ok);
      };
      const onError = () => finish(false);
      const onTime = () => {
        if (video.videoWidth > 0 && video.currentTime > 0) finish(true);
      };
      video.hidden = false;
      video.muted = true;
      video.addEventListener("error", onError);
      video.addEventListener("timeupdate", onTime);
      video.src = url;
      const pending = video.play();
      if (pending && pending.catch) pending.catch(() => {});
      window.setTimeout(() => finish(video.videoWidth > 0 && !video.error), 7000);
    });
  }

  async function playCurrent() {
    const id = pageVideoId();
    const host = mountHost();
    if (!id || !host) return;
    const video = directVideo();
    const mode = shortsPage() ? "shorts" : "watch";
    video.controls = mode === "watch";
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    if (video.parentElement !== host) host.appendChild(video);
    if (video.dataset.ytId === id && !video.hidden && !video.error && video.videoWidth > 0) {
      document.documentElement.dataset.ytDirect = mode;
      return;
    }
    if (video.dataset.ytPending === id) return;
    const blocked = failedUntil.get(id) || 0;
    if (blocked > Date.now()) return;
    document.documentElement.dataset.ytDirect = mode;
    const token = ++playToken;
    video.dataset.ytPending = id;
    video.dataset.ytId = id;
    let played = false;
    for (const client of STREAM_CLIENTS) {
      if (token !== playToken) return;
      const data = await requestStream(id, client);
      if (token !== playToken || !data.url) continue;
      for (const variant of urlVariants(data.url)) {
        if (token !== playToken) return;
        played = await startVideo(video, variant);
        if (played) break;
      }
      if (played) break;
    }
    if (token !== playToken) return;
    delete video.dataset.ytPending;
    if (!played) {
      failedUntil.set(id, Date.now() + 20000);
      video.hidden = true;
      video.removeAttribute("src");
      if (pageVideoId() === id) delete document.documentElement.dataset.ytDirect;
      return;
    }
    failedUntil.delete(id);
    video.hidden = false;
    if (wantSound) {
      video.muted = false;
      const pending = video.play();
      if (pending && pending.catch) pending.catch(() => {});
    }
  }

  function startDirect() {
    const video = document.getElementById("yt-direct-player");
    wantSound = true;
    if (!video || video.hidden) {
      failedUntil.delete(pageVideoId());
      const pending = document.getElementById("yt-direct-player");
      if (pending) delete pending.dataset.ytPending;
      playCurrent();
      return;
    }
    if (video.muted || video.paused) {
      video.muted = false;
      const pending = video.play();
      if (pending && pending.catch) pending.catch(() => {});
      return;
    }
    video.pause();
  }

  function signInTarget(node) {
    const control = node && node.closest ? node.closest("a[href], button, yt-button-shape, ytd-button-renderer") : null;
    if (!control) return null;
    const href = control.href || control.getAttribute("href") || "";
    const label = (control.getAttribute("aria-label") || control.innerText || "").replace(/\s+/g, " ").trim();
    if (/accounts\.google\.com|ServiceLogin|\/signin/i.test(href) || /^(sign in|anmelden)$/i.test(label)) return control;
    return null;
  }

  document.addEventListener("click", event => {
    if (signInTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      startDirect();
      return;
    }
    if (!shortsPage()) return;
    const interactive = event.target && event.target.closest ? event.target.closest("a, button, input, textarea, yt-button-shape, ytd-button-renderer, ytd-toggle-button-renderer") : null;
    if (interactive) return;
    const player = event.target && event.target.closest ? event.target.closest("#shorts-player") : null;
    if (!player || !document.getElementById("yt-direct-player")) return;
    event.preventDefault();
    event.stopPropagation();
    startDirect();
  }, true);

  window.setInterval(playCurrent, 700);
  playCurrent();

  const AD_SPEED = 16;
  window.setInterval(() => {
    document.querySelectorAll(".ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, .ytp-ad-skip-button-slot button, .ytp-ad-overlay-close-button").forEach(button => button.click());
    document.querySelectorAll(".ad-showing video:not(#yt-direct-player)").forEach(video => {
      video.dataset.ytRushed = "1";
      if (video.playbackRate < AD_SPEED) video.playbackRate = AD_SPEED;
      if (Number.isFinite(video.duration) && video.duration > 0) video.currentTime = Math.max(0, video.duration - 0.05);
    });
    document.querySelectorAll("video").forEach(video => {
      if (video.dataset.ytRushed && !video.closest(".ad-showing")) {
        video.playbackRate = 1;
        delete video.dataset.ytRushed;
      }
    });
  }, 50);
})();
