// Загружается только в отдельном окне кинотеатра. Плеер может находиться
// внутри iframe другого домена. Каждый кадр видит лишь своё HTML-видео.
(() => {
  if (window.__bhCinema) return;
  const ids = new WeakMap();
  const frames = new Map();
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
  }
  window.__bhCinema = {
    read() {
      const current = selected();
      if (!current) return null;
      const { key, position, duration, paused } = current;
      const title = document.querySelector("h1")?.textContent
        || document.querySelector('meta[property="og:title"]')?.content || document.title || "";
      return { key, position, duration, paused, title: title.trim().slice(0, 120) };
    },
    follow,
  };
})();
