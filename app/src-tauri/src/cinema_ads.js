// Только отдельное окно кинотеатра и его встроенные плееры.
// Не трогаем перемотку фильма и не считаем короткое видео рекламой по длине.
(() => {
  if (window.__bhCinemaAds) return;
  const banners = [
    "ins.adsbygoogle", "[id^='yandex_rtb']", "[id^='adfox_']", "[id^='google_ads_iframe_']",
    "iframe[src*='//an.yandex.ru/']", "iframe[src*='.doubleclick.net/']",
    "iframe[src*='.googlesyndication.com/']", "[data-ad-slot]", "[data-ad-client]",
    ".ad-banner", ".ads-banner", ".adsbygoogle", ".adfox-banner", ".advertisement-banner",
    ".player-banner", ".banner-ads", ".popup-ads", ".ads-popup", ".ad-overlay-banner",
    ".clickunder", ".popunder", "[id^='clickunder-']", ".vast-overlay-banner",
    "[aria-label='Реклама' i]:not(button):not(video):not(iframe)",
  ];
  const adState = [
    ".ad-showing", ".vjs-ad-playing", ".vjs-ad-loading", ".vjs-ad-started",
    ".jw-flag-ads", ".jw-state-advertising", ".plyr--ads-active",
    ".vast-ad-playing", ".vast-playing", ".ima-ad-container", ".preroll-container",
    "[data-ad-playing='true']", "[data-ad-state='playing']", "video.ad-video",
    "video.vast-video", "video[data-ad='true']",
  ].join(",");
  const skipControls = [
    ".vjs-skip-button", ".vjs-skip-ad-button", ".jw-skip", ".ima-skip-button",
    ".vast-skip", ".vast-skip-button", ".skip-ad", ".skip-ads", ".skipAd",
    ".playerjs-skip", ".ad-skip", "[data-action='skip-ad']", "[data-skip-ad]",
  ].join(",");
  const skipLabel = /^(?:пропустить (?:рекламу|объявление|рекламный ролик)|skip ads?)\s*[>›»▶⏭]*$/iu;
  const style = document.createElement("style");
  // Не прячем контейнеры, в которые сайт поместил основной плеер.
  style.textContent = banners.map(s => s + ":not(video):not(:has(video,iframe))").join(",\n")
    + "{display:none!important;pointer-events:none!important}";
  function attach() {
    if (!style.isConnected) (document.head || document.documentElement)?.appendChild(style);
  }
  attach();
  document.addEventListener("DOMContentLoaded", attach, { once: true });

  const muted = new WeakSet();
  const clicked = new WeakSet();
  function isAd(media) {
    return !!media.closest(adState);
  }
  function tick() {
    for (const media of document.querySelectorAll("video")) {
      if (isAd(media)) {
        if (!media.muted) {
          muted.add(media);
          media.muted = true;
        }
      } else if (muted.delete(media)) {
        media.muted = false;
      }
    }
    for (const el of document.querySelectorAll(skipControls + ",button,[role='button'],pjsdiv,[aria-label^='Пропустить рекламу' i]")) {
      if (el.closest("a,form") || el.matches(":disabled,[aria-disabled='true'],[hidden]")) continue;
      const label = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ");
      const named = el.matches(skipControls);
      if (!skipLabel.test(label) && !(named && /^(?:пропустить|skip)?\s*[>›»▶⏭]*$/iu.test(label))) continue;
      if (!named && el.matches("pjsdiv") && el.querySelector("pjsdiv,video,iframe,button,a")) continue;
      if (!el.getClientRects().length || getComputedStyle(el).visibility !== "visible") continue;
      if (clicked.has(el)) continue;
      clicked.add(el);
      el.click();
      // Некоторые плееры используют ту же кнопку в следующем рекламном блоке.
      setTimeout(() => clicked.delete(el), 4000);
      break;
    }
  }
  window.__bhCinemaAds = { isAd };
  setInterval(tick, 400);
})();
