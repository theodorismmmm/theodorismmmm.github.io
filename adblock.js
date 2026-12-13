/* Injected as the first script on proxied TwoPlayerGames pages.
   Stops ad, consent-wall and tracker requests before the page scripts run. */
(() => {
  "use strict";

  const AD_SUFFIXES = [
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "googletagservices.com",
    "googletagmanager.com",
    "google-analytics.com",
    "imasdk.googleapis.com",
    "stpd.cloud",
    "setupcmp.com",
    "setupad.com",
    "adnxs.com",
    "adsrvr.org",
    "criteo.com",
    "criteo.net",
    "rubiconproject.com",
    "pubmatic.com",
    "openx.net",
    "casalemedia.com",
    "amazon-adsystem.com",
    "moatads.com",
    "2mdn.net",
    "adsafeprotected.com",
    "fundingchoicesmessages.google.com",
    "bid.sparteo.com",
    "yandex.ru",
    "yandex.com",
    "webvisor.com",
    "mc.yandex.ru"
  ];

  const SITE_DENY = new Set(["files.twoplayergames.org", "images.twoplayergames.org"]);

  function asUrl(value) {
    if (!value || typeof value !== "string") return null;
    try {
      return new URL(value, document.baseURI);
    } catch (error) {
      return null;
    }
  }

  function hostIs(hostname, suffix) {
    return hostname === suffix || hostname.endsWith("." + suffix);
  }

  function isAdUrl(value) {
    const url = typeof value === "string" ? asUrl(value) : value;
    if (!url) return false;
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    if (AD_SUFFIXES.some(suffix => hostIs(host, suffix))) return true;
    if (host === "gtm.playgama.com") return true;
    const path = url.pathname || "/";
    if (
      (host === "playgama.com" || host.endsWith(".playgama.com")) &&
      (/^\/ads(\/|$)/.test(path) || /\/(?:common\/)?ad(?:s)?(?:\.|\/|$)/i.test(path))
    ) {
      return true;
    }
    if (hostIs(host, "google.com") && /^\/(pagead|ads|aclk|gampad)(\/|$)/.test(path)) return true;
    if (host === "www.gstatic.com" && path.startsWith("/ads")) return true;
    const full = url.href.toLowerCase();
    if (full.includes("yandex-metrica") || full.includes("/metrika/") || full.includes("mc.yandex.")) return true;
    return false;
  }

  function isSiteDocument(url) {
    const host = url.hostname.toLowerCase();
    if (SITE_DENY.has(host)) return false;
    if (host === "static.playgama.com" || host === "gtm.playgama.com") return false;
    const allowed =
      host === "twoplayergames.org" || host.endsWith(".twoplayergames.org") ||
      host === "playgama.com" || host.endsWith(".playgama.com");
    if (!allowed) return false;
    if (url.port && url.port !== "80" && url.port !== "443") return false;
    return true;
  }

  function shouldProxyDocument(value) {
    const url = typeof value === "string" ? asUrl(value) : value;
    if (!url || !isSiteDocument(url)) return false;
    if (url.pathname === "/adfree" || url.pathname.startsWith("/adfree/") || url.pathname === "/api/adfree") return false;
    return true;
  }

  function toProxy(value) {
    const url = typeof value === "string" ? asUrl(value) : value;
    const page = new URL(location.href);
    page.hash = "";
    page.search = "";
    page.searchParams.set("url", url.href);
    return page.href;
  }

  function isHashOnly(url) {
    let current;
    try {
      current = new URL(document.baseURI);
    } catch (error) {
      return false;
    }
    return url.origin === current.origin &&
      url.pathname === current.pathname &&
      url.search === current.search &&
      url.hash.length > 0;
  }

  function retargetFrame(value) {
    if (isAdUrl(value)) return "about:blank";
    const url = asUrl(value);
    if (!url) return value;
    if (isAdUrl(url)) return "about:blank";
    if (shouldProxyDocument(url)) return toProxy(url);
    return value;
  }

  function noop() {}

  function slot() {
    const api = {
      addService() { return api; },
      defineSizeMapping() { return api; },
      setTargeting() { return api; },
      setCollapseEmptyDiv() { return api; },
      setForceSafeFrame() { return api; },
      setClickUrl() { return api; }
    };
    return api;
  }

  const pubads = {
    addEventListener: noop,
    removeEventListener: noop,
    setTargeting() { return pubads; },
    clearTargeting: noop,
    disableInitialLoad: noop,
    enableSingleRequest: noop,
    collapseEmptyDivs: noop,
    refresh: noop,
    enableLazyLoad: noop,
    setPrivacySettings: noop,
    setRequestNonPersonalizedAds: noop,
    setForceSafeFrame: noop
  };

  const googletag = {
    cmd: [],
    enums: { OutOfPageFormat: { REWARDED: 4, INTERSTITIAL: 5, BOTTOM_ANCHOR: 3, TOP_ANCHOR: 2 } },
    defineSlot: slot,
    defineOutOfPageSlot: slot,
    display: noop,
    enableServices: noop,
    destroySlots: noop,
    pubads() { return pubads; },
    companionAds() { return pubads; },
    sizeMapping() {
      const api = { addSize() { return api; }, build() { return []; } };
      return api;
    },
    setConfig: noop,
    setAdIframeTitle: noop
  };
  googletag.cmd.push = function pushBlocked() {
    for (let i = 0; i < arguments.length; i += 1) {
      const job = arguments[i];
      if (typeof job === "function") {
        try { job(); } catch (error) {}
      }
    }
    return googletag.cmd.length;
  };

  const stpd = { que: [], initializeAdUnit: noop, init: noop };
  stpd.que.push = function pushBlocked() { return stpd.que.length; };

  const adsbygoogle = [];
  adsbygoogle.pauseAdRequests = 1;
  adsbygoogle.push = function pushBlocked() { return adsbygoogle.length; };

  function lock(name, value) {
    let current = value;
    try {
      Object.defineProperty(window, name, {
        configurable: false,
        enumerable: true,
        get() { return current; },
        set(next) {
          if (!next || typeof next !== "object") return;
          if (name === "googletag" && next !== current) {
            if (next.cmd && next.cmd !== current.cmd) {
              const queued = next.cmd;
              next.cmd = current.cmd;
              if (typeof queued.push === "function" && queued.length) {
                Array.prototype.forEach.call(queued, job => current.cmd.push(job));
              }
            }
            return;
          }
        }
      });
    } catch (error) {
      window[name] = value;
    }
  }
  lock("googletag", googletag);
  lock("stpd", stpd);
  lock("adsbygoogle", adsbygoogle);
  if (typeof window.__tcfapi !== "function") {
    window.__tcfapi = function tcfStub(command, version, callback) {
      if (typeof callback !== "function") return;
      callback({
        eventStatus: "tcloaded",
        cmpStatus: "stub",
        gdprApplies: false,
        tcfPolicyVersion: 2
      }, false);
    };
  }

  const style = document.createElement("style");
  style.textContent = [
    ".left-ad,.right-ad,.left-ad-160,.right-ad-160,.game-page-ad,.ad-container,",
    "#ad-container,#ad-container-2,ins.adsbygoogle,.google-auto-placed,",
    ".stpd_poweredby_setupad,iframe[src*='doubleclick'],iframe[src*='googlesyndication'],",
    "iframe[id^='google_ads'],div[id^='google_ads_iframe'],div[id^='div-gpt-ad']{",
    "display:none!important;height:0!important;min-height:0!important;max-height:0!important;",
    "overflow:hidden!important;margin:0!important;padding:0!important;border:0!important}"
  ].join("");
  (document.head || document.documentElement).appendChild(style);

  function blockScript(node) {
    node.type = "javascript/blocked";
    node.dataset.adfreeBlocked = "1";
  }

  function hookSrc(prototype, retarget) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "src");
    if (!descriptor || !descriptor.set || !descriptor.get) return;
    Object.defineProperty(prototype, "src", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() { return descriptor.get.call(this); },
      set(value) {
        const next = retarget(this, value);
        if (next === undefined) return;
        descriptor.set.call(this, next);
      }
    });
  }

  hookSrc(HTMLScriptElement.prototype, (node, value) => {
    if (isAdUrl(value)) {
      blockScript(node);
      return undefined;
    }
    return value;
  });
  hookSrc(HTMLIFrameElement.prototype, (node, value) => retargetFrame(value));
  hookSrc(HTMLImageElement.prototype, (node, value) => (isAdUrl(value) ? "about:blank" : value));
  if (window.HTMLMediaElement) {
    hookSrc(HTMLMediaElement.prototype, (node, value) => (isAdUrl(value) ? "about:blank" : value));
  }

  const origSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function setAttribute(name, value) {
    const attr = String(name).toLowerCase();
    if ((attr === "src" || attr === "href") && typeof value === "string" && isAdUrl(value)) {
      if (this instanceof HTMLScriptElement) {
        blockScript(this);
        return;
      }
      if (attr === "src") return origSetAttribute.call(this, name, "about:blank");
      return;
    }
    if (attr === "src" && this instanceof HTMLIFrameElement && typeof value === "string") {
      return origSetAttribute.call(this, name, retargetFrame(value));
    }
    return origSetAttribute.call(this, name, value);
  };

  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = function fetch(input, init) {
      const url = typeof input === "string" ? input : input && input.url;
      if (isAdUrl(url)) return Promise.resolve(new Response("", { status: 204, statusText: "Blocked" }));
      return origFetch(input, init);
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function open(method, url) {
    this.__adfreeBlock = isAdUrl(typeof url === "string" ? url : String(url));
    const args = Array.prototype.slice.call(arguments);
    if (this.__adfreeBlock) args[1] = "about:blank";
    return origOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function send() {
    if (this.__adfreeBlock) return;
    return origSend.apply(this, arguments);
  };

  if (navigator.sendBeacon) {
    const origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function sendBeacon(url, data) {
      if (isAdUrl(url)) return true;
      return origBeacon(url, data);
    };
  }

  const origWindowOpen = window.open.bind(window);
  window.open = function open(url, target, features) {
    if (typeof url === "string" && url) {
      if (isAdUrl(url)) return null;
      const parsed = asUrl(url);
      if (parsed && shouldProxyDocument(parsed) && !isHashOnly(parsed)) {
        return origWindowOpen(toProxy(parsed), target || "_blank", features);
      }
    }
    return origWindowOpen(url, target, features);
  };

  const rawAssign = location.assign.bind(location);
  const rawReplace = location.replace.bind(location);

  function go(url, replace) {
    if (replace) rawReplace(url);
    else rawAssign(url);
  }

  function follow(url, replace) {
    const parsed = asUrl(url);
    if (!parsed) return false;
    if (isAdUrl(parsed)) return true;
    if (!shouldProxyDocument(parsed) || isHashOnly(parsed)) return false;
    go(toProxy(parsed), replace);
    return true;
  }

  try {
    location.assign = function assignGuarded(url) {
      if (!follow(url, false)) rawAssign(url);
    };
    location.replace = function replaceGuarded(url) {
      if (!follow(url, true)) rawReplace(url);
    };
  } catch (error) {}

  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0) return;
    const anchor = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href") || "";
    if (rawHref === "#" || rawHref.startsWith("#")) {
      event.preventDefault();
      return;
    }
    const parsed = asUrl(anchor.href);
    if (!parsed) return;
    if (isHashOnly(parsed)) {
      if (parsed.origin !== location.origin) event.preventDefault();
      return;
    }
    if (!shouldProxyDocument(parsed)) return;
    event.preventDefault();
    event.stopPropagation();
    const dest = toProxy(parsed);
    const target = (anchor.getAttribute("target") || "").toLowerCase();
    if (event.metaKey || event.ctrlKey || event.shiftKey || target === "_blank") {
      origWindowOpen(dest, "_blank", "noopener");
      return;
    }
    go(dest, false);
  }, true);

  document.addEventListener("submit", event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if ((form.getAttribute("method") || "get").toLowerCase() !== "get") return;
    const action = asUrl(form.getAttribute("action") || document.baseURI);
    if (!action || !shouldProxyDocument(action)) return;
    const params = new URLSearchParams();
    new FormData(form).forEach((value, key) => {
      if (typeof value === "string") params.append(key, value);
    });
    const dest = new URL(action.href);
    dest.search = params.toString();
    event.preventDefault();
    go(toProxy(dest.href), false);
  }, true);

  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    window.navigation.addEventListener("navigate", event => {
      let dest;
      try { dest = new URL(event.destination.url); } catch (error) { return; }
      if (event.hashChange || isHashOnly(dest)) {
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (!shouldProxyDocument(dest)) return;
      if (!event.cancelable) return;
      event.preventDefault();
      go(toProxy(dest), false);
    });
  }

  function sweep(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll("script[src],iframe[src],img[src],source[src],video[src],audio[src]").forEach(node => {
      const value = node.getAttribute("src");
      if (!value || !isAdUrl(value)) return;
      if (node instanceof HTMLScriptElement) blockScript(node);
      node.removeAttribute("src");
      if (node instanceof HTMLIFrameElement || node instanceof HTMLImageElement) node.remove();
    });
  }

  const observer = new MutationObserver(records => {
    records.forEach(record => {
      record.addedNodes.forEach(node => {
        if (node.nodeType !== 1) return;
        sweep(node);
        if (node.matches && node.matches("script[src],iframe[src],img[src]")) sweep(node.parentNode || node);
      });
    });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  sweep(document);
})();
