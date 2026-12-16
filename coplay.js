/* Beta: Zusammen spielen — WebRTC + Supabase Realtime signaling (max 2 peers). */
(function (global) {
  "use strict";

  const STORAGE_KEY = "betaZusammenSpielen";
  const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
  const SUPABASE_CDN = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.8/dist/umd/supabase.js";

  let supabaseLoader = null;
  let createClientFn = null;

  function loadSupabase() {
    if (createClientFn) return Promise.resolve(createClientFn);
    if (global.supabase && typeof global.supabase.createClient === "function") {
      createClientFn = global.supabase.createClient;
      return Promise.resolve(createClientFn);
    }
    if (supabaseLoader) return supabaseLoader;
    supabaseLoader = new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-arcade-supabase="1"]');
      if (existing) {
        existing.addEventListener("load", () => {
          createClientFn = global.supabase && global.supabase.createClient;
          if (createClientFn) resolve(createClientFn);
          else reject(new Error("supabase"));
        });
        existing.addEventListener("error", () => reject(new Error("supabase")));
        return;
      }
      const script = document.createElement("script");
      script.src = SUPABASE_CDN;
      script.async = true;
      script.dataset.arcadeSupabase = "1";
      script.onload = () => {
        createClientFn = global.supabase && global.supabase.createClient;
        if (createClientFn) resolve(createClientFn);
        else reject(new Error("supabase"));
      };
      script.onerror = () => reject(new Error("supabase"));
      document.head.appendChild(script);
    });
    return supabaseLoader;
  }

  function randomRoomId() {
    if (global.crypto && typeof global.crypto.randomUUID === "function") {
      return global.crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    }
    return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  }

  function peerId() {
    try {
      let id = localStorage.getItem("coplayPeerId");
      if (!id) {
        id = randomRoomId() + randomRoomId().slice(0, 4);
        localStorage.setItem("coplayPeerId", id);
      }
      return id;
    } catch (error) {
      return randomRoomId();
    }
  }

  function isEnabled() {
    try {
      return localStorage.getItem(STORAGE_KEY) === "true";
    } catch (error) {
      return false;
    }
  }

  function setEnabled(value) {
    try {
      localStorage.setItem(STORAGE_KEY, value ? "true" : "false");
    } catch (error) {}
  }

  function isSupportedEntry(entry) {
    if (!entry) return false;
    if (entry.original === true) return true;
    if (entry.coPlay === true) return true;
    if (entry.io && /retakes\.io/i.test(String(entry.url || ""))) return true;
    if (entry.io && /cs2\s*retakes/i.test(String(entry.name || ""))) return true;
    return false;
  }

  function needsDisplayCapture(entry) {
    if (!entry) return true;
    if (entry.io && (/retakes\.io/i.test(String(entry.url || "")) || /cs2\s*retakes/i.test(String(entry.name || "")))) {
      return true;
    }
    return false;
  }

  function findGameCanvas(frame) {
    try {
      const doc = frame && frame.contentDocument;
      if (!doc) return null;
      const canvases = Array.from(doc.querySelectorAll("canvas"));
      if (!canvases.length) return null;
      canvases.sort((a, b) => (b.width * b.height) - (a.width * a.height));
      return canvases[0];
    } catch (error) {
      return null;
    }
  }

  async function captureCanvasStream(frame) {
    const canvas = findGameCanvas(frame);
    if (!canvas || typeof canvas.captureStream !== "function") return null;
    const stream = canvas.captureStream(30);
    if (!stream || !stream.getVideoTracks().length) return null;
    return stream;
  }

  async function captureDisplayStream(cropElement, explain) {
    if (typeof explain === "function") explain();
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function") {
      throw new Error("display-unsupported");
    }
    const constraints = {
      audio: false,
      video: {
        frameRate: 30,
        preferCurrentTab: true,
        selfBrowserSurface: "include",
        surfaceSwitching: "exclude",
        monitorTypeSurfaces: "exclude"
      }
    };
    const stream = await navigator.mediaDevices.getDisplayMedia(constraints);
    const track = stream.getVideoTracks()[0];
    if (track && cropElement && global.CropTarget && typeof track.cropTo === "function") {
      try {
        const target = await global.CropTarget.fromElement(cropElement);
        await track.cropTo(target);
      } catch (error) {
        /* Cropping is best-effort; full-tab capture still works. */
      }
    }
    return stream;
  }

  function fakeColorStream(color) {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 270;
    const ctx = canvas.getContext("2d");
    const paint = () => {
      ctx.fillStyle = color || "#3d7eff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#ffffff";
      ctx.font = "20px sans-serif";
      ctx.fillText("coplay", 16, 40);
    };
    paint();
    return canvas.captureStream(30);
  }

  function touchScreenMinSide() {
    const width = (global.screen && global.screen.width) || 0;
    const height = (global.screen && global.screen.height) || 0;
    return Math.min(width, height);
  }

  function isIPad() {
    const nav = global.navigator || {};
    const ua = nav.userAgent || "";
    if (/iPad/i.test(ua)) return true;
    // iPadOS 13+ desktop site: Macintosh + multi-touch. Screen min-side separates iPhone desktop mode.
    const macTouch =
      ((nav.platform === "MacIntel") || /Macintosh/i.test(ua)) &&
      (nav.maxTouchPoints || 0) > 1;
    if (macTouch && touchScreenMinSide() >= 600) return true;
    return false;
  }

  function isLikelyMobile() {
    try {
      if (global.matchMedia("(pointer: coarse) and (max-width: 900px)").matches) return true;
      if (global.matchMedia("(hover: none) and (pointer: coarse)").matches) return true;
    } catch (error) {}
    return /Android|iPhone|iPad|iPod|Mobile/i.test((global.navigator && global.navigator.userAgent) || "");
  }

  // Only block real phones (tab picker is broken there). iPad / tablets / desktop keep the OS stream prompt.
  function isPhoneCaptureBlocked() {
    if (isIPad()) return false;
    const nav = global.navigator || {};
    const ua = nav.userAgent || "";
    if (/iPhone|iPod/i.test(ua)) return true;
    // iPhone "Request Desktop Website": Macintosh + touch + phone-sized screen.
    const macTouch =
      ((nav.platform === "MacIntel") || /Macintosh/i.test(ua)) &&
      (nav.maxTouchPoints || 0) > 1;
    if (macTouch && touchScreenMinSide() < 600) return true;
    if (/Android/i.test(ua) && /Mobile/i.test(ua)) return true;
    return false;
  }

  function canDisplayCapture() {
    return !!(
      global.navigator &&
      global.navigator.mediaDevices &&
      typeof global.navigator.mediaDevices.getDisplayMedia === "function"
    );
  }

  async function captureLocalStream(entry, frame, cropElement, onExplain) {
    if (typeof global.__coPlayTestCapture === "function") {
      const stream = await global.__coPlayTestCapture(entry);
      if (stream) return { stream, mode: "test" };
    }
    if (isPhoneCaptureBlocked()) {
      if (typeof onExplain === "function") {
        onExplain("Handy: Bildschirmfreigabe wird übersprungen.");
      }
      return { stream: fakeColorStream("#141418"), mode: "mobile-placeholder" };
    }
    // iPad: always go through the OS stream picker so sharing is explicit.
    // Desktop Originals can use silent canvas capture; cross-origin still needs display capture.
    const forceDisplay = isIPad() || needsDisplayCapture(entry);
    if (!forceDisplay) {
      try {
        const canvasStream = await captureCanvasStream(frame);
        if (canvasStream) return { stream: canvasStream, mode: "canvas" };
      } catch (error) {
        /* cross-origin iframe: fall through to display capture */
      }
      if (typeof onExplain === "function") {
        onExplain("Kein Canvas erreichbar — bitte diesen Tab für die Freigabe wählen.");
      }
    } else if (typeof onExplain === "function") {
      if (isIPad()) onExplain("iPad: Bitte diesen Tab für die Bildschirmfreigabe wählen.");
      else onExplain("CS2 Retakes ist cross-origin — bitte diesen Tab freigeben.");
    }
    if (!canDisplayCapture()) {
      const err = new Error("display-unsupported");
      err.code = "display-unsupported";
      throw err;
    }
    const stream = await captureDisplayStream(cropElement, null);
    return { stream, mode: "display" };
  }

  function stopStream(stream) {
    if (!stream) return;
    stream.getTracks().forEach((track) => {
      try { track.stop(); } catch (error) {}
    });
  }

  function createSession(options) {
    const {
      supabaseUrl,
      supabaseKey,
      roomId,
      gameKey,
      isHost,
      onStatus,
      onRemoteStream,
      onError,
      onPeerLeft,
      onRoomFull
    } = options;

    const selfId = peerId();
    let client = null;
    let channel = null;
    let pc = null;
    let localStream = null;
    let makingOffer = false;
    let ignoreOffer = false;
    let disposed = false;
    let remotePeerId = null;
    const polite = !isHost;
    let status = "connecting";

    function setStatus(next) {
      status = next;
      if (typeof onStatus === "function") onStatus(next, { remotePeerId });
    }

    function emitError(error) {
      if (typeof onError === "function") onError(error);
    }

    async function ensurePeerConnection() {
      if (pc) return pc;
      pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      pc.onicecandidate = (event) => {
        if (!event.candidate || !channel) return;
        channel.send({
          type: "broadcast",
          event: "signal",
          payload: { kind: "ice", from: selfId, candidate: event.candidate.toJSON() }
        });
      };
      pc.ontrack = (event) => {
        const stream = event.streams && event.streams[0]
          ? event.streams[0]
          : new MediaStream([event.track]);
        if (typeof onRemoteStream === "function") onRemoteStream(stream);
        setStatus("verbunden");
      };
      pc.onconnectionstatechange = () => {
        if (!pc) return;
        if (pc.connectionState === "connected") setStatus("verbunden");
        else if (pc.connectionState === "disconnected" || pc.connectionState === "failed") {
          setStatus("getrennt");
        }
      };
      if (localStream) {
        localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
      }
      return pc;
    }

    async function handleSignal(payload) {
      if (!payload || payload.from === selfId || disposed) return;
      remotePeerId = payload.from;
      const connection = await ensurePeerConnection();
      try {
        if (payload.kind === "offer") {
          const offerCollision = makingOffer || connection.signalingState !== "stable";
          ignoreOffer = !polite && offerCollision;
          if (ignoreOffer) return;
          await connection.setRemoteDescription(payload.description);
          const answer = await connection.createAnswer();
          await connection.setLocalDescription(answer);
          channel.send({
            type: "broadcast",
            event: "signal",
            payload: {
              kind: "answer",
              from: selfId,
              description: connection.localDescription
            }
          });
          setStatus("verbunden");
        } else if (payload.kind === "answer") {
          await connection.setRemoteDescription(payload.description);
          setStatus("verbunden");
        } else if (payload.kind === "ice" && payload.candidate) {
          try {
            await connection.addIceCandidate(payload.candidate);
          } catch (error) {
            if (!ignoreOffer) throw error;
          }
        } else if (payload.kind === "bye") {
          remotePeerId = null;
          setStatus("getrennt");
          if (typeof onPeerLeft === "function") onPeerLeft();
        }
      } catch (error) {
        emitError(error);
      }
    }

    async function maybeOffer() {
      if (disposed || !remotePeerId) return;
      const connection = await ensurePeerConnection();
      if (!localStream || connection.signalingState !== "stable") return;
      try {
        makingOffer = true;
        const offer = await connection.createOffer();
        await connection.setLocalDescription(offer);
        channel.send({
          type: "broadcast",
          event: "signal",
          payload: {
            kind: "offer",
            from: selfId,
            description: connection.localDescription
          }
        });
      } catch (error) {
        emitError(error);
      } finally {
        makingOffer = false;
      }
    }

    async function start(stream) {
      localStream = stream;
      setStatus("wartet auf Freund");
      const createClient = await loadSupabase();
      client = createClient(supabaseUrl, supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false }
      });
      channel = client.channel("coplay:" + roomId, {
        config: {
          broadcast: { self: false },
          presence: { key: selfId }
        }
      });

      channel.on("broadcast", { event: "signal" }, ({ payload }) => {
        handleSignal(payload);
      });

      channel.on("presence", { event: "sync" }, () => {
        if (disposed || !channel) return;
        const state = channel.presenceState() || {};
        const peers = Object.keys(state);
        if (peers.length > 2 && peers.includes(selfId)) {
          const ranked = peers
            .map((id) => {
              const metas = state[id] || [];
              const at = metas[0] && metas[0].at ? Number(metas[0].at) : Number.MAX_SAFE_INTEGER;
              return { id, at };
            })
            .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
          const keep = new Set(ranked.slice(0, 2).map((item) => item.id));
          if (!keep.has(selfId)) {
            if (typeof onRoomFull === "function") onRoomFull();
            return;
          }
        }
        const remote = peers.find((id) => id !== selfId) || null;
        if (!remote) {
          remotePeerId = null;
          setStatus("wartet auf Freund");
          return;
        }
        if (remotePeerId !== remote) {
          remotePeerId = remote;
          setStatus("verbindet…");
          if (selfId < remotePeerId) maybeOffer();
        }
      });

      channel.on("presence", { event: "leave" }, ({ key }) => {
        if (key && key === remotePeerId) {
          remotePeerId = null;
          setStatus("getrennt");
          if (typeof onPeerLeft === "function") onPeerLeft();
        }
      });

      await new Promise((resolve, reject) => {
        const failTimer = global.setTimeout(() => reject(new Error("subscribe-timeout")), 15000);
        channel.subscribe(async (statusName) => {
          if (statusName === "SUBSCRIBED") {
            try {
              const existing = Object.keys(channel.presenceState() || {});
              if (existing.filter((id) => id !== selfId).length >= 2) {
                global.clearTimeout(failTimer);
                if (typeof onRoomFull === "function") onRoomFull();
                reject(new Error("full"));
                return;
              }
              await channel.track({
                peer: selfId,
                game: gameKey,
                host: Boolean(isHost),
                at: Date.now()
              });
              global.clearTimeout(failTimer);
              resolve();
            } catch (error) {
              global.clearTimeout(failTimer);
              reject(error);
            }
          } else if (statusName === "CHANNEL_ERROR" || statusName === "TIMED_OUT") {
            global.clearTimeout(failTimer);
            reject(new Error(statusName));
          }
        });
      });

      await ensurePeerConnection();
      return {
        roomId,
        selfId
      };
    }

    async function replaceLocalStream(stream) {
      stopStream(localStream);
      localStream = stream;
      if (!pc) {
        await ensurePeerConnection();
        return;
      }
      const senders = pc.getSenders();
      const videoTrack = stream.getVideoTracks()[0];
      const videoSender = senders.find((sender) => sender.track && sender.track.kind === "video");
      if (videoSender && videoTrack) await videoSender.replaceTrack(videoTrack);
      else if (videoTrack) pc.addTrack(videoTrack, stream);
      if (remotePeerId && selfId < remotePeerId) await maybeOffer();
    }

    async function dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (channel) {
          channel.send({
            type: "broadcast",
            event: "signal",
            payload: { kind: "bye", from: selfId }
          });
        }
      } catch (error) {}
      try {
        if (channel) await channel.unsubscribe();
      } catch (error) {}
      try {
        if (client) client.removeAllChannels();
      } catch (error) {}
      if (pc) {
        try { pc.close(); } catch (error) {}
      }
      stopStream(localStream);
      pc = null;
      channel = null;
      client = null;
      localStream = null;
      setStatus("getrennt");
    }

    return {
      start,
      replaceLocalStream,
      dispose,
      getStatus: () => status,
      selfId,
      roomId
    };
  }

  function buildInviteUrl(roomId, gameKey) {
    const url = new URL(global.location.href);
    url.searchParams.set("room", roomId);
    url.searchParams.set("game", gameKey);
    return url.toString();
  }

  function readInviteFromLocation() {
    try {
      const params = new URLSearchParams(global.location.search);
      const room = (params.get("room") || "").trim();
      const game = (params.get("game") || "").trim();
      if (!room || !game) return null;
      return { roomId: room, gameKey: game };
    } catch (error) {
      return null;
    }
  }

  function clearInviteFromLocation() {
    try {
      const url = new URL(global.location.href);
      if (!url.searchParams.has("room") && !url.searchParams.has("game")) return;
      url.searchParams.delete("room");
      url.searchParams.delete("game");
      global.history.replaceState({}, "", url.pathname + url.search + url.hash);
    } catch (error) {}
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return;
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }

  function canNativeShare() {
    return typeof navigator.share === "function";
  }

  async function shareOrCopyInvite(url, options) {
    const title = (options && options.title) || "Zusammen spielen";
    const text = (options && options.text) || "Spiel mit mir — Link öffnen:";
    if (canNativeShare()) {
      try {
        const payload = { title, text, url };
        if (navigator.canShare && !navigator.canShare(payload)) {
          await navigator.share({ title, url });
        } else {
          await navigator.share(payload);
        }
        return "shared";
      } catch (error) {
        if (error && (error.name === "AbortError" || error.name === "NotAllowedError")) {
          return "cancelled";
        }
      }
    }
    await copyText(url);
    return "copied";
  }

  global.ArcadeCoPlay = {
    STORAGE_KEY,
    isEnabled,
    setEnabled,
    isSupportedEntry,
    needsDisplayCapture,
    captureLocalStream,
    captureCanvasStream,
    captureDisplayStream,
    fakeColorStream,
    stopStream,
    createSession,
    randomRoomId,
    buildInviteUrl,
    readInviteFromLocation,
    clearInviteFromLocation,
    copyText,
    canNativeShare,
    shareOrCopyInvite,
    loadSupabase,
    isIPad,
    isPhoneCaptureBlocked,
    canDisplayCapture
  };
})(typeof window !== "undefined" ? window : globalThis);
