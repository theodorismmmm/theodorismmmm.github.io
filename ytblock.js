/* Injected into proxied YouTube pages. Keeps navigation on the proxy and strips ad payloads. */
(() => {
  "use strict";

  const AD = /doubleclick\.net|googlesyndication\.com|googleadservices\.com|googletagservices\.com|\/pagead\/|\/api\/stats\/ads|\/ptracking/i;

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

  function toProxy(value) {
    const url = typeof value === "string" ? asUrl(value) : value;
    const page = new URL(location.href);
    page.hash = "";
    page.search = "";
    page.searchParams.set("url", url.href);
    return page.href;
  }

  function shouldProxy(value) {
    const url = typeof value === "string" ? asUrl(value) : value;
    if (!url || !isYoutube(url)) return false;
    if (url.pathname.includes("/videoplayback")) return false;
    if (url.pathname === "/api/yt") return false;
    return true;
  }

  function blockAdNode(node) {
    if (!node || node.nodeType !== 1) return;
    const src = node.getAttribute && (node.getAttribute("src") || "");
    if ((node.tagName === "SCRIPT" || node.tagName === "IFRAME") && src && AD.test(src)) {
      node.remove();
      return;
    }
    if (node.querySelectorAll) node.querySelectorAll("script[src],iframe[src]").forEach(blockAdNode);
  }
  new MutationObserver(records => {
    records.forEach(record => record.addedNodes.forEach(blockAdNode));
  }).observe(document.documentElement, { childList: true, subtree: true });

  const style = document.createElement("style");
  style.textContent = ".ytp-ad-module,.ytp-ad-player-overlay,.ytp-ad-image-overlay,ytd-ad-slot-renderer,ytd-banner-promo-renderer,ytd-in-feed-ad-layout-renderer,ytd-promoted-sparkles-web-renderer,.video-ads{display:none!important}";
  (document.head || document.documentElement).appendChild(style);

  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = async function fetchProxied(input, init) {
      const raw = requestUrl(input);
      if (raw && AD.test(raw)) return new Response("", { status: 204 });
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
    if (typeof url === "string" && AD.test(url)) {
      this.__ytBlock = true;
      args[1] = "about:blank";
    } else if (typeof url === "string" && shouldProxy(url)) {
      args[1] = toProxy(url);
    }
    return origOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function sendProxied() {
    if (this.__ytBlock) return;
    return origSend.apply(this, arguments);
  };

  document.addEventListener("click", event => {
    const link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!link) return;
    const url = asUrl(link.href);
    if (!url || !isYoutube(url)) return;
    if (url.pathname !== "/watch" && url.pathname !== "/results" && url.pathname !== "/shorts" && !url.pathname.startsWith("/shorts/")) return;
    event.preventDefault();
    location.href = toProxy(url.href);
  }, true);

  window.setInterval(() => {
    const skip = document.querySelector(".ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button");
    if (skip) skip.click();
    const video = document.querySelector("video");
    if (video && document.querySelector(".ad-showing") && Number.isFinite(video.duration)) {
      video.currentTime = video.duration;
    }
  }, 400);
})();
