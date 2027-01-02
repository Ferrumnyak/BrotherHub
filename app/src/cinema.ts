import type { PlaybackState } from "./protocol";

export const CINEMAS = [
  { id: "lordfilm", title: "LordFilm", home: "https://filmlord.tv/movie/", mark: "LF", color: "#b53c45" },
  { id: "zona", title: "Zona", home: "https://ru8.zona-tv.link/~bd-11-12", mark: "Z", color: "#246bac" },
] as const;

export type Cinema = (typeof CINEMAS)[number];
export type CinemaPage = { site: Cinema; url: string; pick?: string };
export type WebVideo = {
  key: string;
  title: string;
  duration: number;
  position: number;
  paused: boolean;
};
export type Snapshot = {
  host: string;
  path: string;
  video: WebVideo | null;
  hasPlayer?: boolean;
  playerOnly?: boolean;
  pick?: string;
};

export function validPick(pick?: string): string {
  return pick && /^[fpe]=\d{1,4}(?:,[fpe]=\d{1,4}){0,2}$/.test(pick) ? pick : "";
}

const BLOCKED_TLDS = new Set([
  "localhost", "local", "internal", "home", "lan", "arpa", "invalid", "test", "example",
]);
const SECOND_LEVEL_SUFFIXES = new Set(["co", "com", "net", "org", "pp"]);

export function cinemaDefaultHost(site: Cinema): string {
  return new URL(site.home).hostname;
}

function siteLabel(host: string): string | null {
  if (host.length < 4 || host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2 || labels.length > 5) return null;
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.startsWith("xn--")) {
      return null;
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,24}$/.test(tld) || BLOCKED_TLDS.has(tld)) return null;
  return labels.length >= 3 && tld.length === 2 && SECOND_LEVEL_SUFFIXES.has(labels[labels.length - 2])
    ? labels[labels.length - 3]
    : labels[labels.length - 2];
}

export function cinemaHostSite(host: string): Cinema | null {
  const sld = siteLabel(host);
  if (!sld) return null;
  if (sld.includes("lordfilm") || sld.includes("filmlord")) return CINEMAS[0];
  if (sld.split("-").some((part) => /^zona(?:\d*|tv|film|films|kino|plus|hd)$/.test(part))) {
    return CINEMAS[1];
  }
  return null;
}

/** Ссылки на кинотеатры открываем только в отдельном окне. */
export function cinemaPage(raw: string): CinemaPage | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    const site = cinemaHostSite(url.hostname);
    if (!site) return null;
    return { site, url: url.href };
  } catch {
    return null;
  }
}

function isKnownPlayerUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (path.startsWith("/embed/") && host.startsWith("api.") && host.split(".").length === 3) return true;
  if (path.endsWith("/iframe") && (path.includes("/serial/") || path.includes("/movie/") || path.includes("/video/"))) {
    return true;
  }
  if (url.searchParams.has("token_movie") || host.includes("alloha") || host.endsWith("stravers.live")) return true;
  if ((host.includes("kodik") || host.includes("kodikplayer"))
    && (path.includes("/serial/") || path.includes("/seria/") || path.includes("/video/")
      || path.includes("/film/") || path.includes("find-player") || path.includes("/uv/"))) {
    return true;
  }
  if (host.includes("vibix") || host.includes("videoframe") || path.includes("/embed-kp/") || path.includes("/embed-imdb/")) {
    return true;
  }
  if (path.includes("/balancer-api/iframe") && url.searchParams.has("movie_id") && url.searchParams.has("token")) {
    return true;
  }
  if (host.endsWith(".obrut.show") && path.includes("/embed/") && path.includes("/content/")) {
    return true;
  }
  return host.includes("lumex") || host.includes("videoseed");
}

function isLordfilmFamilyHost(host: string): boolean {
  if (host === "filmlord.tv" || host.endsWith(".filmlord.tv")) return false;
  const sld = siteLabel(host);
  return !!sld && (sld.includes("lordfilm") || sld.includes("lordserial") || sld.includes("filmlord"));
}

/** Ссылки LordFilm и Zona разбирает `sites.rs` напрямую в mpv, без окна сайта. */
export function isDirectSiteUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    return isLordfilmFamilyHost(host)
      || cinemaHostSite(host)?.id === "zona"
      || isKnownPlayerUrl(url);
  } catch {
    return false;
  }
}

// В протоколе комнаты это название, как для локального файла. Старые клиенты
// не передадут страницу в mpv. Участник открывает её только по своей кнопке.
function publicPath(path: string) {
  return /^\/(?!\/)[a-zA-Z0-9._~%/-]{0,500}$/.test(path)
    && !/%(?:2f|5c|3f|23|0[ad])/i.test(path)
    && !path.includes("..");
}

export function cinemaMedia(site: Cinema, path: string, rawTitle: string, host?: string, pick?: string) {
  const cleaned = rawTitle.replace(/[\u0000-\u001f|\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, 100);
  const title = cleaned && !/https?:|[?&#=]/i.test(cleaned) ? cleaned : "Видео";
  const defaultHost = cinemaDefaultHost(site);
  const suffix = validPick(pick);
  const tail = suffix ? " | " + suffix : "";
  if (!host || host === defaultHost) {
    const page = publicPath(path) ? path : new URL(site.home).pathname;
    return "[" + site.title + "] " + title + " | " + page + tail;
  }
  if (cinemaHostSite(host)?.id === site.id) {
    const page = publicPath(path) ? path : "/";
    return "[" + site.title + "] " + title + " | " + host + page + tail;
  }
  return "[" + site.title + "] " + title + " | " + new URL(site.home).pathname + tail;
}

export function cinemaRoom(media: string | null) {
  const match = media?.match(/^\[(LordFilm|Zona)\] ([^|\r\n]{1,100}) \| ([^|\r\n]+?)(?: \| ([fpe]=\d{1,4}(?:,[fpe]=\d{1,4}){0,2}))?$/);
  if (!match) return null;
  const site = CINEMAS.find((item) => item.title === match[1]);
  if (!site) return null;
  const location = match[3];
  let host: string;
  let path: string;
  if (location.startsWith("/")) {
    host = cinemaDefaultHost(site);
    path = location;
  } else {
    const slash = location.indexOf("/");
    if (slash <= 0) return null;
    host = location.slice(0, slash);
    path = location.slice(slash);
  }
  if (!publicPath(path) || cinemaHostSite(host)?.id !== site.id) return null;
  const url = new URL(path, "https://" + host);
  if (url.hostname !== host || url.pathname !== path || url.origin !== "https://" + host) return null;
  return { site, host, url: url.href, title: match[2], pick: match[4] || "" };
}

export interface TimedState {
  playback: PlaybackState;
  at: number;
}

export function positionAt(state: TimedState, now: number) {
  const { position, paused } = state.playback;
  return position + (paused ? 0 : Math.max(0, now - state.at) / 1000);
}

/** Кроме периодической сверки сразу передаём паузу и перемотку. */
export function shouldSync(last: TimedState | null, video: WebVideo, now: number) {
  return !last || last.playback.paused !== video.paused
    || Math.abs(positionAt(last, now) - video.position) > 0.8
    || (!video.paused && now - last.at >= 1800);
}
