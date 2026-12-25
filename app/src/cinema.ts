import type { PlaybackState } from "./protocol";

export const CINEMAS = [
  { id: "lordfilm", title: "LordFilm", home: "https://filmlord.tv/movie/", mark: "LF", color: "#b53c45" },
  { id: "zona", title: "Zona", home: "https://ru8.zona-tv.link/~bd-11-12", mark: "Z", color: "#246bac" },
] as const;

export type Cinema = (typeof CINEMAS)[number];
export type CinemaPage = { site: Cinema; url: string };
export type WebVideo = {
  key: string;
  title: string;
  duration: number;
  position: number;
  paused: boolean;
};
export type Snapshot = { path: string; video: WebVideo | null };

/** Ссылки на кинотеатры открываем только в отдельном окне. */
export function cinemaPage(raw: string): CinemaPage | null {
  try {
    const url = new URL(raw);
    const site = CINEMAS.find((item) => new URL(item.home).origin === url.origin);
    if (!site || url.protocol !== "https:" || url.username || url.password) return null;
    return { site, url: url.href };
  } catch {
    return null;
  }
}

// В протоколе комнаты это название, как для локального файла. Старые клиенты
// не передадут страницу в mpv. Участник открывает её только по своей кнопке.
function publicPath(path: string) {
  return /^\/(?!\/)[a-zA-Z0-9._~%/-]{0,500}$/.test(path)
    && !/%(?:2f|5c|3f|23|0[ad])/i.test(path)
    && !path.includes("..");
}

export function cinemaMedia(site: Cinema, path: string, rawTitle: string) {
  const cleaned = rawTitle.replace(/[\u0000-\u001f|\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, 100);
  const title = cleaned && !/https?:|[?&#=]/i.test(cleaned) ? cleaned : "Видео";
  const page = publicPath(path) ? path : new URL(site.home).pathname;
  return "[" + site.title + "] " + title + " | " + page;
}

export function cinemaRoom(media: string | null) {
  const match = media?.match(/^\[(LordFilm|Zona)\] ([^|\r\n]{1,100}) \| (\/.*)$/);
  if (!match || !publicPath(match[3])) return null;
  const site = CINEMAS.find((item) => item.title === match[1]);
  if (!site) return null;
  const url = new URL(match[3], site.home);
  if (url.pathname !== match[3] || url.origin !== new URL(site.home).origin) return null;
  return { site, url: url.href, title: match[2] };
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
