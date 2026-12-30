// Загружается только в отдельном окне кинотеатра. Плеер может находиться
// внутри iframe другого домена. Каждый кадр видит лишь своё HTML-видео.
(() => {
  if (window.__bhCinema) return;
  const ids = new WeakMap();
  const frames = new Map();
  const PICK_RE = /^[fpe]=\d{1,4}(?:,[fpe]=\d{1,4}){0,2}$/;

  const area = (element) => {
    const rect = element.getBoundingClientRect();
    return Math.max(0, Math.min(rect.right, innerWidth) - Math.max(0, rect.left))
      * Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(0, rect.top));
  };
  function local() {
    let best = null;
    for (const media of document.querySelectorAll("video")) {
      if (window.__bhCinemaAds?.isAd(media)) continue;
      if (!Number.isFinite(media.duration) || media.duration <= 0 || !media.videoWidth) continue;
      const size = area(media);
      if (size < 4096 || size <= (best?.size ?? 0)) continue;
      if (!ids.has(media)) ids.set(media, crypto.randomUUID().replaceAll("-", ""));
      best = {
        media, size, key: ids.get(media), position: media.currentTime,
        duration: media.duration, paused: media.paused || media.ended || media.readyState < 3,
      };
    }
    return best;
  }

  // Кадры сообщают время родителю. Старые сообщения от удалённого плеера
  // быстро теряют силу. Адрес видео, cookies и содержимое страницы не читаем.
  function selected() {
    let best = local();
    for (const [source, child] of frames) {
      if (!child.frame.isConnected || performance.now() - child.at > 1200) {
        frames.delete(source);
        continue;
      }
      const size = Math.min(child.size, area(child.frame));
      if (size >= 4096 && size > (best?.size ?? 0)) best = { ...child, size, source };
    }
    return best;
  }

  function follow(target) {
    const video = selected();
    if (!video || target?.key !== video.key || typeof target.paused !== "boolean"
        || !Number.isFinite(target.position) || target.position < 0) return;
    if (video.source) {
      video.source.postMessage({ type: "bh-clock-follow", target }, video.origin);
      return;
    }
    const media = video.media;
    if (target.paused && !media.paused) media.pause();
    const drift = Math.abs(media.currentTime - target.position);
    if (!media.seeking && drift > (target.paused ? 0.35 : 1.2)) {
      media.currentTime = Math.min(media.duration, target.position);
    }
    if (!target.paused && media.paused && !media.ended) media.play().catch(() => {});
  }

  // ---- Режим «Только плеер» и синхронизация выбранной части/серии/плеера ----
  let playerOnlyWanted = true;
  let playerOnlyActive = false;
  let hasPlayer = false;
  let currentRoot = null;
  let currentFrame = null;
  let desiredPick = null;
  let pickAttempts = 0;
  let pickTimer = 0;

  const IGNORED_FRAME_SRC = /doubleclick|googlesyndication|an\.yandex|adfox|vk\.com\/widget|t\.me\/|disqus|recaptcha|hcaptcha|turnstile|challenges\.cloudflare/i;
  const STOP_ANCESTOR = "h1, h2, h3, header, footer, nav, article, form, .ya-share2, [class*='share'], [class*='social'], [id*='comment'], [class*='comment'], a[href*='vk.com/share'], a[href*='ok.ru/dk'], a[href*='t.me/share'], a[href*='whatsapp.com'], a[href*='twitter.com/intent'], a[href*='x.com/intent'], a[href*='facebook.com/sharer']";
  const SWITCHER_HINT = "button, [role='tab'], li, [data-player], [class*='tab'], [class*='player'], select";
  const PLAYER_ONLY_STYLE = [
    'html[data-bh-player-only="1"], html[data-bh-player-only="1"] body { overflow: hidden !important; margin: 0 !important; padding: 0 !important; background: #000 !important; width: 100vw !important; height: 100vh !important; }',
    'html[data-bh-player-only="1"] body :not([data-bh-player-ancestor]):not([data-bh-player-root]):not([data-bh-player-root] *) { display: none !important; }',
    'html[data-bh-player-only="1"] [data-bh-player-ancestor] { position: static !important; display: block !important; width: 100% !important; max-width: none !important; min-width: 0 !important; height: 100% !important; max-height: none !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: #000 !important; overflow: visible !important; transform: none !important; filter: none !important; float: none !important; }',
    'html[data-bh-player-only="1"] [data-bh-player-root] { position: fixed !important; inset: 0 !important; z-index: 2147483640 !important; width: 100vw !important; height: 100vh !important; max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: #000 !important; display: flex !important; flex-direction: column !important; box-sizing: border-box !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] { display: grid !important; grid-template-columns: minmax(0, 1fr) auto !important; grid-template-rows: auto auto minmax(0, 1fr) !important; align-items: stretch !important; justify-content: stretch !important; background: #111 !important; overflow: hidden !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-players { grid-row: 1 !important; grid-column: 1 / -1 !important; width: 100% !important; max-width: none !important; min-width: 0 !important; background: #111 !important; margin: 0 !important; order: unset !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-controls { display: none !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-episodes { grid-row: 2 !important; grid-column: 1 / -1 !important; width: 100% !important; max-width: none !important; background: #111 !important; margin: 0 !important; order: unset !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-frame { grid-row: 3 !important; grid-column: 1 !important; width: 100% !important; height: 100% !important; min-height: 0 !important; min-width: 0 !important; aspect-ratio: auto !important; margin: 0 !important; display: flex !important; order: unset !important; background: #000 !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-frame iframe { width: 100% !important; height: 100% !important; aspect-ratio: auto !important; flex: 1 1 auto !important; border: 0 !important; display: block !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-films { grid-row: 3 !important; grid-column: 2 !important; width: 280px !important; max-width: 35vw !important; height: 100% !important; min-height: 0 !important; aspect-ratio: auto !important; overflow-y: auto !important; overflow-x: hidden !important; background: #111 !important; margin: 0 !important; order: unset !important; }',
    'html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-films[style*="display: none"], html[data-bh-player-only="1"] .kinobalancer[data-bh-player-root] > .kinobalancer-films[style*="display:none"], html[data-bh-player-only="1"] .kinobalancer.hide_films[data-bh-player-root] > .kinobalancer-films { display: none !important; }',
    'html[data-bh-player-only="1"] [data-bh-player-slot]:not(.kinobalancer-frame):not([hidden]):not([style*="display: none"]):not([style*="display:none"]) { position: relative !important; display: flex !important; flex-direction: column !important; flex: 1 1 auto !important; width: 100% !important; height: 100% !important; min-height: 0 !important; max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; aspect-ratio: auto !important; background: #000 !important; }',
    'html[data-bh-player-only="1"] [data-bh-player-frame]:not([hidden]):not([style*="display: none"]):not([style*="display:none"]) { position: static !important; flex: 1 1 auto !important; width: 100% !important; height: 100% !important; min-height: 0 !important; max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important; display: block !important; background: #000 !important; }',
  ].join("\n");

  function isActiveButton(btn) {
    if (!btn) return false;
    if (btn.classList?.contains?.("active")) return true;
    return btn.getAttribute?.("aria-selected") === "true";
  }

  function findActiveIndex(buttons) {
    for (let i = 0; i < buttons.length; i++) {
      if (isActiveButton(buttons[i])) return i;
    }
    return -1;
  }

  function pickScope() {
    return currentRoot || document.querySelector?.(".kinobalancer") || document;
  }

  function readPick() {
    if (window !== parent) return "";
    const scope = pickScope();
    if (!scope?.querySelectorAll) return "";
    const parts = [];
    const films = scope.querySelectorAll(".kinobalancer-films .btn");
    const players = scope.querySelectorAll(".kinobalancer-players .btn");
    const episodes = scope.querySelectorAll(".kinobalancer-episodes .btn");
    const isKb = films.length > 0 || players.length > 0 || episodes.length > 0
      || !!scope.classList?.contains?.("kinobalancer");
    if (isKb) {
      const f = findActiveIndex(films);
      const p = findActiveIndex(players);
      const e = findActiveIndex(episodes);
      if (f >= 0) parts.push("f=" + f);
      if (p >= 0) parts.push("p=" + p);
      if (e >= 0) parts.push("e=" + e);
    } else if (currentRoot?.querySelectorAll) {
      const tabs = currentRoot.querySelectorAll(".tabs-sel > *, [role='tab']");
      const p = findActiveIndex(tabs);
      if (p >= 0) parts.push("p=" + p);
    }
    return parts.join(",");
  }

  function readTitle() {
    const scope = pickScope();
    const filmText = scope?.querySelector?.(".kinobalancer-films .btn.active")?.textContent?.trim();
    const epText = scope?.querySelector?.(".kinobalancer-episodes .btn.active")?.textContent?.trim();
    if (filmText && epText && epText !== filmText) {
      return (filmText + " — " + epText).slice(0, 120);
    }
    if (filmText) return filmText.slice(0, 120);
    const title = document.querySelector?.("h1")?.textContent
      || document.querySelector?.('meta[property="og:title"]')?.content
      || document.title || "";
    return title.trim().slice(0, 120);
  }

  function read() {
    const current = selected();
    if (!current) return null;
    const { key, position, duration, paused } = current;
    return { key, position, duration, paused, title: readTitle() };
  }

  function stopApplyPick() {
    desiredPick = null;
    pickAttempts = 0;
    if (pickTimer && typeof clearInterval === "function") {
      clearInterval(pickTimer);
    }
    pickTimer = 0;
  }

  function getPickButtons(kind) {
    const scope = pickScope();
    if (!scope?.querySelectorAll) return [];
    if (kind === "f") return scope.querySelectorAll(".kinobalancer-films .btn");
    if (kind === "e") return scope.querySelectorAll(".kinobalancer-episodes .btn");
    const kbPlayers = scope.querySelectorAll(".kinobalancer-players .btn");
    if (kbPlayers.length > 0) return kbPlayers;
    if (currentRoot?.querySelectorAll) {
      return currentRoot.querySelectorAll(".tabs-sel > *, [role='tab']");
    }
    return [];
  }

  function tickApplyPick() {
    if (!desiredPick || window !== parent) {
      stopApplyPick();
      return;
    }
    if (++pickAttempts > 40) {
      stopApplyPick();
      return;
    }
    const order = ["f", "p", "e"];
    let allDone = true;
    for (const kind of order) {
      if (!(kind in desiredPick)) continue;
      const idx = desiredPick[kind];
      const buttons = getPickButtons(kind);
      const btn = buttons[idx];
      if (!btn) {
        allDone = false;
        continue;
      }
      if (!isActiveButton(btn)) {
        btn.click?.();
        return;
      }
    }
    if (allDone) {
      stopApplyPick();
    }
  }

  function applyPick(spec) {
    if (window !== parent || typeof spec !== "string" || !PICK_RE.test(spec)) return false;
    const map = {};
    for (const pair of spec.split(",")) {
      const [k, v] = pair.split("=");
      map[k] = Number(v);
    }
    desiredPick = map;
    pickAttempts = 0;
    if (pickTimer && typeof clearInterval === "function") {
      clearInterval(pickTimer);
      pickTimer = 0;
    }
    tickApplyPick();
    if (desiredPick && typeof setInterval === "function") {
      pickTimer = setInterval(tickApplyPick, 300);
    }
    return true;
  }

  let playerOnlyStyleEl = null;
  function attachPlayerOnlyStyle() {
    if (window !== parent || !document.createElement) return;
    if (!playerOnlyStyleEl) {
      playerOnlyStyleEl = document.createElement("style");
      playerOnlyStyleEl.id = "bh-cinema-player-only-style";
      playerOnlyStyleEl.textContent = PLAYER_ONLY_STYLE;
    }
    if (!playerOnlyStyleEl.isConnected) {
      (document.head || document.documentElement)?.appendChild?.(playerOnlyStyleEl);
    }
  }

  function isIgnoredFrame(el) {
    const src = el.getAttribute?.("src") || "";
    return !!src && IGNORED_FRAME_SRC.test(src);
  }

  function isVisibleBox(el) {
    if (!el || el.isConnected === false) return false;
    if (typeof getComputedStyle === "function") {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
      } catch {}
    }
    if (typeof el.getBoundingClientRect !== "function") return false;
    const rect = el.getBoundingClientRect();
    const w = rect.width ?? Math.max(0, (rect.right ?? 0) - (rect.left ?? 0));
    const h = rect.height ?? Math.max(0, (rect.bottom ?? 0) - (rect.top ?? 0));
    return w >= 260 && h >= 160;
  }

  function boxArea(el) {
    const rect = el.getBoundingClientRect();
    const w = rect.width ?? Math.max(0, (rect.right ?? 0) - (rect.left ?? 0));
    const h = rect.height ?? Math.max(0, (rect.bottom ?? 0) - (rect.top ?? 0));
    return w * h;
  }

  function findPrimaryPlayer() {
    let best = null;
    let bestArea = 0;
    const now = typeof performance === "object" && typeof performance.now === "function"
      ? performance.now()
      : 0;
    for (const [source, child] of frames) {
      if (!child.frame?.isConnected || now - child.at > 1200) {
        frames.delete(source);
        continue;
      }
      if (!isVisibleBox(child.frame)) continue;
      const a = boxArea(child.frame);
      if (a > bestArea) {
        best = child.frame;
        bestArea = a;
      }
    }
    if (best) return best;
    for (const video of document.querySelectorAll?.("video") ?? []) {
      if (window.__bhCinemaAds?.isAd(video)) continue;
      if (!isVisibleBox(video)) continue;
      const a = boxArea(video);
      if (a > bestArea) {
        best = video;
        bestArea = a;
      }
    }
    for (const frame of document.querySelectorAll?.("iframe") ?? []) {
      if (isIgnoredFrame(frame)) continue;
      if (!isVisibleBox(frame)) continue;
      const a = boxArea(frame);
      if (a > bestArea) {
        best = frame;
        bestArea = a;
      }
    }
    return best;
  }

  function findPlayerRoot(mediaEl) {
    const kb = mediaEl.closest?.(".kinobalancer");
    if (kb && !kb.querySelector?.(STOP_ANCESTOR)) {
      return kb;
    }
    let root = mediaEl;
    const mediaRect = mediaEl.getBoundingClientRect();
    const mediaW = mediaRect.width ?? Math.max(0, (mediaRect.right ?? 0) - (mediaRect.left ?? 0));
    const mediaH = mediaRect.height ?? Math.max(0, (mediaRect.bottom ?? 0) - (mediaRect.top ?? 0));
    let cur = mediaEl.parentElement;
    for (let depth = 0; depth < 4 && cur; depth++) {
      if (cur === document.body || cur === document.documentElement) break;
      if (cur.querySelector?.(STOP_ANCESTOR)) break;
      const r = cur.getBoundingClientRect?.();
      if (!r) break;
      const curW = r.width ?? Math.max(0, (r.right ?? 0) - (r.left ?? 0));
      const curH = r.height ?? Math.max(0, (r.bottom ?? 0) - (r.top ?? 0));
      const extraHeight = curH - mediaH;
      const extraWidth = curW - mediaW;
      const textLen = (cur.textContent || "").replace(/\s+/g, " ").trim().length;
      const hasSwitcher = !!cur.querySelector?.(SWITCHER_HINT);
      const maxExtraW = hasSwitcher ? 420 : 120;
      const maxTextLen = hasSwitcher ? 1200 : 350;
      if (extraHeight >= -4 && extraHeight <= 130 && extraWidth <= maxExtraW
          && textLen <= maxTextLen && (hasSwitcher || extraHeight <= 48)) {
        root = cur;
      }
      cur = cur.parentElement;
    }
    return root;
  }

  function clearMarkers(keepRoot) {
    for (const el of document.querySelectorAll?.("[data-bh-player-slot]") ?? []) {
      el.removeAttribute?.("data-bh-player-slot");
    }
    for (const el of document.querySelectorAll?.("[data-bh-player-frame]") ?? []) {
      el.removeAttribute?.("data-bh-player-frame");
    }
    if (!keepRoot) {
      for (const el of document.querySelectorAll?.("[data-bh-player-root]") ?? []) {
        el.removeAttribute?.("data-bh-player-root");
      }
      for (const el of document.querySelectorAll?.("[data-bh-player-ancestor]") ?? []) {
        el.removeAttribute?.("data-bh-player-ancestor");
      }
      document.documentElement?.removeAttribute?.("data-bh-player-only");
    }
  }

  function applyPlayerOnly() {
    if (window !== parent) return;
    attachPlayerOnlyStyle();
    if (playerOnlyActive && currentRoot && currentRoot.isConnected !== false) {
      const prevFrame = document.querySelector?.("[data-bh-player-frame]");
      if (prevFrame && !isVisibleBox(prevFrame)) {
        clearMarkers(true);
        currentFrame = null;
      }
    }
    const mediaEl = findPrimaryPlayer();
    if (!mediaEl) {
      if (playerOnlyWanted && currentRoot && currentRoot.isConnected !== false) {
        return;
      }
      clearMarkers(false);
      hasPlayer = false;
      playerOnlyActive = false;
      currentRoot = null;
      currentFrame = null;
      return;
    }
    hasPlayer = true;
    if (!playerOnlyWanted) {
      clearMarkers(false);
      playerOnlyActive = false;
      currentRoot = null;
      currentFrame = null;
      return;
    }
    const root = (currentRoot && currentRoot.isConnected !== false && currentRoot.contains?.(mediaEl))
      ? currentRoot
      : findPlayerRoot(mediaEl);
    if (playerOnlyActive && currentRoot === root && currentFrame === mediaEl
        && document.documentElement?.getAttribute?.("data-bh-player-only") === "1") {
      return;
    }
    clearMarkers(false);
    root.setAttribute?.("data-bh-player-root", "1");
    let anc = root.parentElement;
    while (anc && anc !== document.body && anc !== document.documentElement) {
      anc.setAttribute?.("data-bh-player-ancestor", "1");
      anc = anc.parentElement;
    }
    let slot = mediaEl.parentElement;
    while (slot && slot !== root) {
      slot.setAttribute?.("data-bh-player-slot", "1");
      slot = slot.parentElement;
    }
    mediaEl.setAttribute?.("data-bh-player-frame", "1");
    document.documentElement?.setAttribute?.("data-bh-player-only", "1");
    currentRoot = root;
    currentFrame = mediaEl;
    playerOnlyActive = true;
  }

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || e.origin === "null") return;
    if (m.type === "bh-clock-follow" && window !== parent && e.source === parent) {
      follow(m.target);
      return;
    }
    if (m.type !== "bh-clock-video" || !e.source || !/^[a-z0-9]{1,64}$/i.test(m.key)
        || !Number.isFinite(m.position) || !Number.isFinite(m.duration)
        || !Number.isFinite(m.size) || typeof m.paused !== "boolean") return;
    const frame = Array.from(document.querySelectorAll("iframe")).find(f => f.contentWindow === e.source);
    if (!frame) return;
    frames.set(e.source, {
      frame, origin: e.origin, at: performance.now(), size: m.size, key: m.key,
      position: m.position, duration: m.duration, paused: m.paused,
    });
  });

  if (window !== parent) {
    setInterval(() => {
      const current = selected();
      if (!current) return;
      const { size, key, position, duration, paused } = current;
      parent.postMessage({ type: "bh-clock-video", size, key, position, duration, paused }, "*");
    }, 350);
  } else {
    attachPlayerOnlyStyle();
    let intervalStarted = false;
    function startInterval() {
      if (intervalStarted || typeof setInterval !== "function") return;
      intervalStarted = true;
      setInterval(applyPlayerOnly, 1000);
    }
    document.addEventListener?.("DOMContentLoaded", () => {
      attachPlayerOnlyStyle();
      startInterval();
      applyPlayerOnly();
    }, { once: true });
    window.addEventListener?.("load", () => {
      attachPlayerOnlyStyle();
      startInterval();
      applyPlayerOnly();
    }, { once: true });
    if (typeof MutationObserver === "function" && typeof setTimeout === "function") {
      let pending = 0;
      const obs = new MutationObserver(() => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = 0;
          applyPlayerOnly();
        }, 150);
      });
      if (document.documentElement) {
        obs.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["style", "class", "hidden", "src"],
        });
      }
    }
    document.addEventListener?.("click", (e) => {
      const target = e.target;
      if (target?.closest?.(".kinobalancer, [data-bh-player-root]")) {
        if (e.isTrusted) {
          stopApplyPick();
        }
        if (typeof setTimeout === "function") {
          setTimeout(applyPlayerOnly, 80);
          setTimeout(applyPlayerOnly, 350);
        }
      }
    }, true);
    if (document.documentElement) {
      startInterval();
    }
    applyPlayerOnly();
  }

  window.__bhCinema = {
    read,
    follow,
    applyPick,
    snapshot() {
      if (window === parent) applyPlayerOnly();
      return {
        video: read(),
        hasPlayer,
        playerOnly: playerOnlyActive,
        pick: readPick(),
      };
    },
    setPlayerOnly(enabled) {
      playerOnlyWanted = Boolean(enabled);
      if (window === parent) applyPlayerOnly();
      return playerOnlyActive;
    },
  };
})();
