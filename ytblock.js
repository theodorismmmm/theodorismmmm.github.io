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
    if (isMedia(url)) return playableMedia(url);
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
        toggleEmbed();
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
  playbackStyle.textContent = "#yt-embed-player{position:absolute;inset:0;width:100%;height:100%;border:0;z-index:30;background:#000}html[data-yt-embed='shorts'] #yt-embed-player{pointer-events:none}html[data-yt-embed] ytd-enforcement-message-view-model,html[data-yt-embed] .ytp-error,html[data-yt-embed] .ytp-cued-thumbnail-overlay{display:none !important}html[data-yt-embed] #shorts-player video,html[data-yt-embed] #movie_player video{opacity:0 !important}";
  document.documentElement.appendChild(playbackStyle);

  let embedId = "";
  let embedReady = false;
  let embedState = -1;
  let embedMuted = true;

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

  function embedSrc(id) {
    const url = new URL("https://www.youtube.com/embed/" + id);
    url.searchParams.set("autoplay", "1");
    url.searchParams.set("mute", "1");
    url.searchParams.set("playsinline", "1");
    url.searchParams.set("rel", "0");
    url.searchParams.set("modestbranding", "1");
    url.searchParams.set("enablejsapi", "1");
    url.searchParams.set("origin", location.origin);
    url.searchParams.set("widget_referrer", location.origin + "/");
    return url.href;
  }

  function embedFrame() {
    return document.getElementById("yt-embed-player");
  }

  function embedCommand(func, args) {
    const frame = embedFrame();
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage(JSON.stringify({ event: "command", func: func, args: args || [] }), "*");
  }

  function listenEmbed() {
    const frame = embedFrame();
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage(JSON.stringify({ event: "listening", id: "yt-embed-player", channel: "widget" }), "*");
  }

  function postArcade(extra) {
    if (!window.parent || window.parent === window) return false;
    const host = playerHost();
    const box = host ? host.getBoundingClientRect() : null;
    window.parent.postMessage({
      source: "arcade-yt",
      id: pageVideoId(),
      shorts: shortsPage(),
      top: box ? box.top : 0,
      left: box ? box.left : 0,
      width: box ? box.width : 0,
      height: box ? box.height : 0,
      action: extra || ""
    }, "*");
    return true;
  }

  function showEmbed() {
    const id = pageVideoId();
    const host = playerHost();
    if (!id || !host) return;
    document.documentElement.dataset.ytEmbed = shortsPage() ? "shorts" : "watch";
    if (postArcade("")) return;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    let frame = embedFrame();
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "yt-embed-player";
      frame.title = "YouTube";
      frame.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
      frame.allowFullscreen = true;
      frame.referrerPolicy = "strict-origin-when-cross-origin";
      frame.addEventListener("load", listenEmbed);
    }
    if (frame.parentElement !== host) host.appendChild(frame);
    if (frame.src.indexOf("/embed/" + id + "?") !== -1) {
      embedId = id;
      listenEmbed();
      return;
    }
    embedId = id;
    embedState = -1;
    embedMuted = true;
    embedReady = false;
    frame.src = embedSrc(id);
  }

  function toggleEmbed() {
    if (postArcade("toggle")) return;
    showEmbed();
    if (embedMuted || embedState !== 1) {
      embedCommand("unMute");
      embedCommand("playVideo");
      embedMuted = false;
      return;
    }
    embedCommand("pauseVideo");
  }

  function signInTarget(node) {
    const control = node && node.closest ? node.closest("a[href], button, yt-button-shape, ytd-button-renderer") : null;
    if (!control) return null;
    const href = control.href || control.getAttribute("href") || "";
    const label = (control.getAttribute("aria-label") || control.innerText || "").replace(/\s+/g, " ").trim();
    if (/accounts\.google\.com|ServiceLogin|\/signin/i.test(href) || /^(sign in|anmelden)$/i.test(label)) return control;
    return null;
  }

  window.addEventListener("message", event => {
    if (!event.origin || event.origin.indexOf("youtube.com") === -1) return;
    let data = event.data;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (error) { return; }
    }
    if (!data) return;
    if (data.event === "onReady") embedReady = true;
    if (data.event !== "infoDelivery" || !data.info) return;
    if (typeof data.info.playerState === "number") embedState = data.info.playerState;
    if (typeof data.info.muted === "boolean") embedMuted = data.info.muted;
  });

  document.addEventListener("click", event => {
    if (signInTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      toggleEmbed();
      return;
    }
    if (!shortsPage()) return;
    if (event.target && event.target.closest && event.target.closest("a, button, input, textarea, yt-button-shape, ytd-button-renderer, ytd-toggle-button-renderer")) return;
    const player = event.target && event.target.closest ? event.target.closest("#shorts-player") : null;
    const hostedOutside = window.parent && window.parent !== window;
    if (!player || (!embedFrame() && !hostedOutside)) return;
    event.preventDefault();
    event.stopPropagation();
    toggleEmbed();
  }, true);

  window.setInterval(showEmbed, 400);
  showEmbed();

  const AD_SPEED = 16;
  window.setInterval(() => {
    document.querySelectorAll(".ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, .ytp-ad-skip-button-slot button, .ytp-ad-overlay-close-button").forEach(button => button.click());
    document.querySelectorAll(".ad-showing video").forEach(video => {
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
