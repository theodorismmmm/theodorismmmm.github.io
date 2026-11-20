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
      if (!isYoutube(url)) return;
      event.preventDefault();
      location.href = sameSitePath(url);
    });
  }

  function pageVideoId() {
    const details = window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.videoDetails;
    if (details && details.videoId) return details.videoId;
    try {
      const nested = new URL(location.href).searchParams.get("url") || "";
      const match = (location.pathname + location.search + " " + nested).match(/(?:[?&]v=|\/shorts\/|\/embed\/|youtu\.be\/)([\w-]{11})/);
      return match ? match[1] : "";
    } catch (error) {
      return "";
    }
  }

  function localPlay(id, track) {
    const page = new URL(location.href);
    page.hash = "";
    page.search = "";
    page.pathname = "/api/yt";
    page.searchParams.set("play", id);
    if (track) page.searchParams.set("track", track);
    return page.href;
  }

  const mediaSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
  const mediaSrcObject = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  const takenOver = new WeakSet();
  function lockMedia(element) {
    takenOver.add(element);
  }
  if (mediaSrc && mediaSrc.set) {
    Object.defineProperty(HTMLMediaElement.prototype, "src", {
      configurable: true,
      enumerable: mediaSrc.enumerable,
      get() { return mediaSrc.get.call(this); },
      set(value) {
        if (takenOver.has(this)) return;
        mediaSrc.set.call(this, value);
      }
    });
  }
  if (mediaSrcObject && mediaSrcObject.set) {
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      enumerable: mediaSrcObject.enumerable,
      get() { return mediaSrcObject.get.call(this); },
      set(value) {
        if (takenOver.has(this)) return;
        mediaSrcObject.set.call(this, value);
      }
    });
  }

  async function playFromOrigin() {
    if (!origFetch) return false;
    const id = pageVideoId();
    const video = document.querySelector("video");
    if (!id || !video) {
      document.documentElement.dataset.ytPlay = id ? "no-video" : "no-id";
      return false;
    }
    if (video.videoWidth > 0 || (video.currentSrc || "").indexOf("/api/yt?play=") !== -1) return true;
    document.documentElement.dataset.ytPlay = "probe";
    let probe;
    try {
      probe = await origFetch(localPlay(id), { headers: { Range: "bytes=0-2047" } });
    } catch (error) {
      document.documentElement.dataset.ytPlay = "blocked";
      return false;
    }
    const type = probe.headers.get("content-type") || "";
    if (!probe.ok || type.indexOf("video") === -1) {
      document.documentElement.dataset.ytPlay = "unavailable";
      return false;
    }
    const audio = document.createElement("audio");
    audio.preload = "auto";
    audio.setAttribute("aria-hidden", "true");
    audio.style.display = "none";
    document.documentElement.appendChild(audio);
    if (mediaSrc && mediaSrc.set) mediaSrc.set.call(audio, localPlay(id, "audio"));
    else audio.src = localPlay(id, "audio");
    if (mediaSrc && mediaSrc.set) mediaSrc.set.call(video, localPlay(id));
    else video.src = localPlay(id);
    lockMedia(video);
    video.muted = true;
    audio.muted = true;
    const align = () => {
      if (Math.abs((audio.currentTime || 0) - (video.currentTime || 0)) > 0.35) audio.currentTime = video.currentTime;
    };
    const unmute = () => {
      video.muted = false;
      audio.muted = false;
      audio.play().catch(() => {});
    };
    video.addEventListener("play", () => { audio.play().catch(() => {}); });
    video.addEventListener("pause", () => audio.pause());
    video.addEventListener("seeked", align);
    video.addEventListener("timeupdate", align);
    document.addEventListener("pointerdown", unmute, { once: true });
    video.play().catch(() => {});
    document.documentElement.dataset.ytPlay = "playing";
    return true;
  }
  let attempts = 0;
  let pendingPlay = false;
  const playTimer = window.setInterval(() => {
    if (pendingPlay) return;
    attempts += 1;
    pendingPlay = true;
    playFromOrigin().then(done => {
      pendingPlay = false;
      if (done || attempts > 6) window.clearInterval(playTimer);
    }).catch(() => { pendingPlay = false; });
  }, 1000);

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
