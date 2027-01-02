import {
  CSSProperties,
  FormEvent,
  ReactNode,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import {
  currentMonitor,
  getCurrentWindow,
  LogicalSize,
  PhysicalPosition,
  PhysicalSize,
  UserAttentionType,
} from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import {
  isUrl,
  type ChatReply,
  type ClientMsg,
  type Control,
  type Cover,
  type PlaybackInfo,
  type Member,
  type MemberId,
  type PlaybackState,
  type PlayerKey,
  type PlayerStatus,
  type ServerMsg,
  type Suggestion,
  type Track,
  type VoiceAccess,
} from "./protocol";
import { pageTitle, SITES, siteOf, videoLink, type Site } from "./browse";
import { CINEMAS, cinemaDefaultHost, cinemaPage, cinemaRoom, isDirectSiteUrl, type CinemaPage } from "./cinema";
import { CinemaBar } from "./CinemaBar";
import { EMOJI_GROUPS, recentEmoji, rememberEmoji } from "./emoji";
import { savedTheme, setTheme, THEMES, type ThemeId } from "./theme";
import { IS_ANDROID, IS_MAC } from "./platform";
import { MAX_PTT_DELAY_MS, normalizePttDelay, virtualKey } from "./hotkey";
import { isTv } from "./tv";
import { onRemoteMic, remoteMicActive, stopRemoteMic } from "./remoteMic";
import { checkForUpdate, installUpdate, setBeforeUpdate, useAppVersion, useUpdate } from "./update";
import { knownTitle, rememberTitle, requestTitle, useTitles } from "./titles";
import { EmojiGlyph, RichText } from "./RichText";
import { RouletteWheel, SPIN_MS } from "./Roulette";
import { STICKERS, StickerArt, stickerFromMessage, stickerMessage } from "./stickers";
import { ReactionPicker, ReactionsLayer } from "./Reactions";
import { setSoundsEnabled, sound, soundsEnabled } from "./sounds";
import { keyName, listMicrophones, listOutputs, SHARE_MODES, VoiceClient, type ScreenShare, type ShareMode, type VoiceStatus } from "./voice";
import { clearRoomHistory, loadRoomMessages, MAX_LINES, saveRoomMessage } from "./chatHistory";
import { countLabel, EMPTY_DRAFT, MAX_MESSAGE, updateThreads, type Draft, type Peer, type Threads } from "./chatSession";
import { ChatTimeline } from "./ChatTimeline";
import usePlayerSetup from "./PlayerSetup";
import { Icon, type IconName } from "./Icon";
import { RoomStage, VoicePrint } from "./RoomStage";
import { avatarTint } from "./memberStatus";

type VoiceMode = "open" | "ptt";

/** Значок у события в чате. */
type EventIcon = "enter" | "leave" | "play" | "pause" | "seek" | "media" | "host" | "suggest" | "roulette";

type ChatLine =
  | {
      key: number;
      kind: "chat";
      name: string;
      text: string;
      mine: boolean;
      at: number;
      /** Ответ на сообщение: кто и что написал. */
      reply?: ChatReply | null;
      /** Обратились ко мне: @имя или ответ на моё сообщение. */
      mention?: boolean;
    }
  | {
      key: number;
      kind: "system";
      /** `{title}` в тексте заменяется названием `media`, когда оно станет известно. */
      text: string;
      icon: EventIcon;
      media?: string;
    };

/** ТВ: сколько секунд пульт передаёт звук после нажатия кнопки микрофона. */
const REMOTE_TALK_S = 15;

// Пользователь может выбрать цвет инициала в своём профиле.
const SEAT_COLORS = ["#6E4A3A", "#3F5260", "#4E5A3C", "#5B3F5C", "#6A5130", "#3E4E4A", "#5E3A40", "#46466A"];

function initial(name: string): string {
  const words = name.trim().split(/\s+/);
  const first = [...words[0]][0] ?? "?";
  const last = words.length > 1 ? [...words[words.length - 1]][0] : "";
  return (first + last).toUpperCase();
}

function Keycap({ code }: { code: number }) {
  const name = keyName(code);
  const short = name.replace("Боковая кнопка мыши ", "Боковая ").replace("Колёсико мыши", "Колёсико");
  return <kbd title={name} aria-label={name}>{short}</kbd>;
}

/** «1 человек», «2 человека», «5 человек». */
function people(n: number): string {
  const d = n % 10;
  const dd = n % 100;
  const word = d >= 2 && d <= 4 && (dd < 12 || dd > 14) ? "человека" : "человек";
  return `${n} ${word}`;
}

/** Высота панели поверх видео в мини-окне. */
const MINI_OVERLAY_HEIGHT = 84;
/** Размер мини-окна (внутренняя часть, без заголовка). */
const MINI_WIDTH = 480;
const MINI_HEIGHT = 340;
/** Уже этого окно считается узким: чат прячется сам. */
const NARROW_WIDTH = 760;
/** Автозапуск: сколько ждать, пока видео откроется у всех. */
const AUTOPLAY_WAIT_MS = 15_000;
/** Через сколько прячется сообщение об ошибке. */
const ERROR_HIDE_MS = 7_000;

/** Что нужно панели плеера поверх видео (событие `overlay-state`). */
interface OverlayState {
  /** Панель поверх мини-окна, а не полного экрана. */
  mini: boolean;
  canControl: boolean;
  controlHint: string;
  title: string;
  status: string;
  tracks: Track[];
  quality: string;
  qualityEnabled: boolean;
  canShareSubtitles: boolean;
  lordfilm: LordfilmCatalog | null;
  canPickLordfilm: boolean;
  media: string | null;
}

interface LordfilmEpisode {
  episode: string;
  title: string | null;
}

interface LordfilmSeason {
  season: number;
  episodes: LordfilmEpisode[];
}

interface LordfilmPart {
  id: string;
  name: string;
  seasons: LordfilmSeason[];
}

interface LordfilmCatalog {
  parts: LordfilmPart[];
  part: string | null;
  season: number | null;
  episode: string | null;
  title: string | null;
}

function isUtvMedia(media: string): boolean {
  try {
    const host = new URL(media).hostname.toLowerCase();
    return host === "u-tv.ru" || host.endsWith(".u-tv.ru");
  } catch {
    return false;
  }
}

function lordfilmMediaUrl(
  media: string,
  part: string,
  season: number | null,
  episode: string | null,
): string {
  const url = new URL(media);
  url.searchParams.set("bh_part", part);
  if (season != null && episode) {
    url.searchParams.set("bh_season", String(season));
    url.searchParams.set("bh_episode", episode);
  } else {
    url.searchParams.delete("bh_season");
    url.searchParams.delete("bh_episode");
  }
  return url.toString();
}

function hostNameOf(members: Member[], host: MemberId | null): string | undefined {
  return members.find((m) => m.id === host)?.name;
}

/** Подпись под названием фильма в панели плеера. */
function playbackStatus(
  playback: PlaybackState | null,
  isHost: boolean,
  hostName: string | undefined,
): string {
  if (!playback?.media) return isHost ? "Выбери, что смотрим" : "Ждём, что выберут";
  if (playback.paused) return isHost ? "На паузе" : `${hostName ?? "Ведущий"} поставил на паузу`;
  return "Смотрите вместе";
}

/** Название видео с сайта, а пока оно не пришло — коротко ссылка. */
function mediaTitle(media: string): string {
  const web = cinemaRoom(media);
  if (web) return web.site.title + " · " + web.title;
  const known = knownTitle(media);
  if (known) return known;
  if (!isUrl(media)) return media;
  requestTitle(media);
  return shortLink(media);
}

/** Ссылку показываем коротко: сайт и начало пути. */
function shortLink(media: string): string {
  if (!isUrl(media)) return media;
  try {
    const u = new URL(media);
    const path = u.pathname.length > 24 ? `${u.pathname.slice(0, 24)}…` : u.pathname;
    return `${u.hostname.replace(/^www\./, "")}${path === "/" ? "" : path}`;
  } catch {
    return media;
  }
}

// При сборке установщика можно вшить адрес сервера друзей:
//   $env:VITE_DEFAULT_SERVER = "wss://example.com"; npm run bundle
const DEFAULT_SERVER = import.meta.env.VITE_DEFAULT_SERVER || "wss://bw.sokolovds.com";
/** Страничка приглашения (папка site/ репозитория на GitHub Pages). */
const INVITE_PAGE = "https://ferrumnyak.github.io/BrotherHub/";

/** Сохранённый адрес сервера; устаревший или явно ошибочный заменяем на адрес по умолчанию. */
function savedServer(): string {
  const saved = load("server", DEFAULT_SERVER).trim();
  const outdated =
    !saved ||
    saved.includes("127.0.0.1") ||
    saved.includes("localhost") ||
    // Адрес голосового сервера вписывать сюда не нужно — его присылает сервер.
    saved.includes("livekit");
  return outdated ? DEFAULT_SERVER : saved;
}

const VIDEO_EXTENSIONS = [
  "mkv", "mp4", "avi", "mov", "webm", "m4v", "wmv", "flv", "ts", "m2ts", "mpg", "mpeg",
];

function load(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* не страшно, просто не запомним */
  }
}

/** Постоянный случайный номер этого устройства: по нему сервер узнаёт
 *  того, кто создал комнату, и возвращает ему пульт. */
function deviceId(): string {
  let id = load("device", "");
  if (!/^[0-9a-f]{32}$/.test(id)) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    save("device", id);
  }
  return id;
}

function send(msg: ClientMsg) {
  return invoke("send", { msg });
}

function control(c: Control) {
  return invoke("player_control", { control: c });
}

function formatTime(seconds: number): string {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const SUBTITLE_EXTENSIONS = ["srt", "ass", "ssa", "vtt", "sub", "sup"];

/** Выбрать файл субтитров. */
async function pickSubtitleFile(): Promise<string | null> {
  const path = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Субтитры", extensions: SUBTITLE_EXTENSIONS }],
  });
  return typeof path === "string" ? path : null;
}

/** Качество ссылок: высота кадра; пусто — авто (до 1080p). */
const QUALITIES: Array<{ value: string; label: string }> = [
  { value: "", label: "авто" },
  { value: "2160", label: "4K" },
  { value: "1440", label: "1440p" },
  { value: "1080", label: "1080p" },
  { value: "720", label: "720p" },
  { value: "480", label: "480p" },
  { value: "360", label: "360p" },
];

const CHANNEL_NAMES: Record<number, string> = { 1: "1.0", 2: "2.0", 6: "5.1", 8: "7.1" };

/** «Дубляж · RU · AC3 5.1 · внешняя» */
function trackLabel(t: Track): string {
  const parts: string[] = [];
  if (t.title) parts.push(t.title);
  if (t.lang) parts.push(t.lang.toUpperCase());
  const tech = [t.codec?.toUpperCase(), t.channels ? CHANNEL_NAMES[t.channels] ?? `${t.channels}ch` : null]
    .filter(Boolean)
    .join(" ");
  if (tech) parts.push(tech);
  if (t.external) parts.push("отдельный файл");
  return parts.length ? parts.join(" · ") : `Дорожка ${t.id}`;
}

/** Выбрать видеофайл в стандартном окне Windows. */
async function pickVideoFile(): Promise<string | null> {
  const path = await open({
    multiple: false,
    directory: false,
    filters: [
      { name: "Видео", extensions: VIDEO_EXTENSIONS },
      { name: "Все файлы", extensions: ["*"] },
    ],
  });
  return typeof path === "string" ? path : null;
}

/** Выбор темы оформления. */
export function ThemePicker() {
  const [theme, setThemeState] = useState<ThemeId>(savedTheme);
  return (
    <div className="theme-picker" role="group" aria-label="Тема">
      {THEMES.map((t) => (
        <button
          key={t.id}
          type="button"
          aria-pressed={theme === t.id}
          className={theme === t.id ? "theme-chip active" : "theme-chip"}
          onClick={() => {
            setTheme(t.id);
            setThemeState(t.id);
          }}
          title={t.title}
        >
          <span className="theme-swatch" aria-hidden="true" style={{ background: t.swatch[1] }} />
          {t.title}
        </button>
      ))}
    </div>
  );
}

type DpiStatus = {
  available: boolean;
  enabled: boolean;
  running: boolean;
  profile: string | null;
  speed: number;
  baseline: number;
};

/** Скорость в байтах в секунду — по-человечески. */
function formatSpeed(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} МБ/с`;
  return `${Math.round(bytes / 1024)} КБ/с`;
}

/**
 * Ускорение YouTube (обход замедления, dpi.rs): поиск лучших настроек по
 * кнопке и выключатель. На компьютере, телефоне и ТВ.
 */
function DpiSettings() {
  const [status, setStatus] = useState<DpiStatus | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke<DpiStatus>("dpi_status").then(setStatus).catch(() => {});
    const off = listen<{ done: number; total: number }>("dpi-progress", (e) => setProgress(e.payload));
    return () => {
      off.then((f) => f());
    };
  }, []);

  if (!status || !status.available) return null;

  const findBest = async () => {
    setBusy(true);
    setError(null);
    setProgress(null);
    try {
      setStatus(await invoke<DpiStatus>("dpi_find_best"));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await invoke<DpiStatus>("dpi_set_enabled", { enabled }));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  let hint: string;
  if (busy && progress) {
    hint =
      progress.done === 0
        ? "Готовлю проверку…"
        : `Проверяю способы: ${progress.done} из ${progress.total}. Это займёт около минуты.`;
  } else if (busy) {
    hint = "Готовлю проверку…";
  } else if (status.profile && status.enabled) {
    hint = `Включено: ${formatSpeed(status.speed)} вместо ${formatSpeed(status.baseline)} без обхода.`;
  } else if (status.profile) {
    hint = "Выключено. Найденный способ можно включить снова.";
  } else if (status.baseline > 0) {
    hint = `Замедления не видно (${formatSpeed(status.baseline)}) — обход не нужен.`;
  } else {
    hint = "Если YouTube грузится медленно, нажми кнопку — приложение подберёт способ обхода замедления. Работает только для BrotherHub, остальные программы не затрагивает.";
  }

  return (
    <div className="setting">
      <span className="setting-label">Ускорение YouTube</span>
      {status.profile && (
        <label className="setting-check">
          <input
            type="checkbox"
            checked={status.enabled}
            disabled={busy}
            onChange={(e) => toggle(e.target.checked)}
          />
          Обход замедления YouTube
        </label>
      )}
      <button type="button" className="quiet" disabled={busy} onClick={findBest}>
        {busy ? "Ищу…" : "Найти лучший обход"}
      </button>
      <span className="setting-hint">{hint}</span>
      {status.enabled && !status.running && !busy && (
        <span className="setting-hint error-text">Обход сейчас не работает — нажми «Найти лучший обход».</span>
      )}
      {error && <span className="setting-hint error-text">{error}</span>}
    </div>
  );
}

/**
 * Открыть папку с логами. В ней папка «1» — этот запуск, «2» — предыдущий
 * и так далее: её и нужно прислать, если что-то сломалось.
 */
export function LogsButton() {
  // На телефоне и ТВ папки с логами не открыть (журнал — в adb logcat).
  if (IS_ANDROID) return null;
  return (
    <button
      type="button"
      className="quiet"
      title="Папка «1» — этот запуск, «2» — предыдущий. Пришли её, если что-то не работает."
      onClick={() => invoke("open_logs").catch(() => {})}
    >
      Открыть папку с логами
    </button>
  );
}

/** Подпись к кнопке обновления: «Обновить» или ход установки. */
function updateLabel(installing: number | null | undefined, version: string) {
  if (installing === undefined) return `Обновить до ${version}`;
  if (installing === null || installing >= 1) return "Устанавливаю…";
  return `Скачиваю ${Math.round(installing * 100)}%`;
}

/** Кнопка в шапке зала, когда вышла новая версия. */
function UpdatePill() {
  const u = useUpdate();
  if (!u.available) return null;
  return (
    <button
      className="ghost update-pill"
      disabled={u.installing !== undefined}
      onClick={installUpdate}
      aria-label={updateLabel(u.installing, u.available.version)}
      title={u.error ?? `Обновить до ${u.available.version} и перезапустить BrotherHub`}
    >
      <Icon name="download" size={18} />
      {updateLabel(u.installing, u.available.version)}
    </button>
  );
}

/** Карточка на экране входа, когда вышла новая версия. */
function UpdateCard() {
  const u = useUpdate();
  if (!u.available) return null;
  return (
    <div className="update-card">
      <div>
        <strong>Вышла версия {u.available.version}</strong>
        {u.available.notes && (
          <details>
            <summary>Что нового</summary>
            <p>{u.available.notes}</p>
          </details>
        )}
      </div>
      <button
        type="button"
        className="primary"
        disabled={u.installing !== undefined}
        onClick={installUpdate}
      >
        {u.installing === undefined ? "Обновить" : updateLabel(u.installing, u.available.version)}
      </button>
    </div>
  );
}

/** Версия и «Проверить обновления» внизу экрана входа. */
function LoginVersion() {
  const version = useAppVersion();
  const u = useUpdate();
  return (
    <div className="login-version">
      <span>BrotherHub {version ?? ""}</span>
      {!u.available && (
        <button
          type="button"
          className="link-button"
          disabled={u.checking}
          onClick={() => checkForUpdate(true)}
        >
          {u.checking ? "Проверяю…" : u.upToDate ? "Это последняя версия" : "Проверить обновления"}
        </button>
      )}
      {u.error && <span className="error-text">{u.error}</span>}
    </div>
  );
}

/** Версия и ручная проверка обновлений — в настройках. */
function AppVersion() {
  const version = useAppVersion();
  const u = useUpdate();
  return (
    <div className="setting">
      <span className="setting-label">BrotherHub {version ?? ""}</span>
      {u.available ? (
        <button className="quiet" disabled={u.installing !== undefined} onClick={installUpdate}>
          {updateLabel(u.installing, u.available.version)}
        </button>
      ) : (
        <button className="quiet" disabled={u.checking} onClick={() => checkForUpdate(true)}>
          {u.checking ? "Проверяю…" : u.upToDate ? "Это последняя версия" : "Проверить обновления"}
        </button>
      )}
      {u.error && <span className="setting-hint error-text">{u.error}</span>}
    </div>
  );
}

/** Обложка вместо видео, когда играет музыка без картинки. */
function CoverView({ cover, paused }: { cover: Cover; paused: boolean }) {
  return (
    <div className="cover-view">
      {cover.image && (
        <div className="cover-backdrop" style={{ backgroundImage: `url("${cover.image}")` }} />
      )}
      <div className={paused ? "cover-art" : "cover-art playing"}>
        {cover.image ? (
          <img src={cover.image} alt="" draggable={false} />
        ) : (
          <span className="cover-note" aria-hidden="true">♪</span>
        )}
      </div>
      <div className="cover-text">
        {cover.title && <strong>{cover.title}</strong>}
        {cover.artist && <span>{cover.artist}</span>}
      </div>
    </div>
  );
}

/** Плитки площадок для выбора видео. */
function SitePicker({ onPick, onCinema }: {
  onPick: (site: Site) => void;
  onCinema: (page: CinemaPage) => void;
}) {
  return (
    <div className="site-picker">
      <div className="site-tiles">
        {SITES.map((site) => (
          <button key={site.id} className="site-tile" onClick={() => onPick(site)}>
            <span className="site-mark big" style={{ background: site.color }}>
              {site.mark}
            </span>
            <span className="site-name">{site.title}</span>
            <span className="site-hint">{site.hint}</span>
          </button>
        ))}
        {!IS_ANDROID && CINEMAS.map((site) => (
          <button key={site.id} className="site-tile" onClick={() => onCinema({ site, url: site.home })}
            title={site.home}>
            <span className="site-mark big" style={{ background: site.color }}>{site.mark}</span>
            <span className="site-name">{site.title}</span>
            <span className="site-hint">Пробный режим</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function LoginArt() {
  return (
    <div className="login-art">
      <div className="login-brand">
        <span className="wordmark">BrotherHub</span>
        <p>Голосовые комнаты для друзей</p>
        <VoicePrint />
        <div className="login-features">
          <span><Icon name="cast" size={18} />Показ экрана</span>
          <span><Icon name="chat" size={18} />Сообщения</span>
          <span><Icon name="film" size={18} />Кинозал</span>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [server, setServer] = useState(savedServer);
  const [name, setName] = useState(() => load("name", ""));
  const [room, setRoom] = useState(() => load("room", "brotherhood"));
  const [password, setPassword] = useState(() => load("password", ""));
  const [connecting, setConnecting] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [showMic, setShowMic] = useState(false);
  const [showServer, setShowServer] = useState(false);
  const [showThemes, setShowThemes] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [siteCheck, setSiteCheck] = useState<string | null>(null);

  const [joinedRoom, setJoinedRoom] = useState<string | null>(null);
  const [me, setMe] = useState<MemberId | null>(null);
  const [host, setHost] = useState<MemberId | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [playback, setPlayback] = useState<PlaybackState | null>(null);
  const [lordfilmCatalog, setLordfilmCatalog] = useState<LordfilmCatalog | null>(null);
  const [player, setPlayer] = useState<PlayerStatus>({ running: false, loaded: null });
  // Плеер запустился — возвращаем громкость, которая была в прошлый раз.
  useEffect(() => {
    if (!player.running) return;
    const v = Number(load("playerVolume", ""));
    if (load("playerVolume", "") !== "" && Number.isFinite(v)) {
      control({ type: "volume", value: Math.min(Math.max(v, 0), 130) }).catch(() => {});
    }
  }, [player.running]);
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [directLines, setDirectLines] = useState<Record<number, ChatLine[]>>({});
  const [recipient, setRecipient] = useState<MemberId | null>(null);
  const [threads, dispatchThread] = useReducer(updateThreads, new Map() as Threads);
  const currentDraft = threads.get(recipient)?.draft ?? EMPTY_DRAFT;
  const { text: draft, reply: replyTo } = currentDraft;
  const sending = useRef(new WeakSet<Draft>());
  const setDraft = (text: string) => dispatchThread({ type: "edit", peer: recipient, patch: { text } });
  const setReplyTo = (reply: ChatReply | null) => dispatchThread({ type: "edit", peer: recipient, patch: { reply } });
  const thread = recipient === null ? lines : directLines[recipient] ?? [];
  const linesRef = useRef(thread);
  linesRef.current = thread;
  const [rememberChat, setRememberChat] = useState(() => load("rememberChat", "0") === "1");
  const chatKey = useRef("");
  const [cinema, setCinema] = useState(false);
  // Кто печатает: id → до какого времени показывать.
  const [typing, setTyping] = useState<Map<MemberId, number>>(new Map());
  const typingSentRef = useRef(0);
  // Мой статус («отошёл») и аватарка.
  const [myStatus, setMyStatus] = useState<string | null>(null);
  const [myAvatar, setMyAvatar] = useState<string | null>(() => load("avatar", "") || null);
  const oldServerWarnedRef = useRef(false);
  const [url, setUrl] = useState("");
  const [chatOpen, setChatOpen] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  // Мини-окно поверх всех окон: только видео и короткая панель.
  const [mini, setMini] = useState(false);
  // Полоса заголовка (TitleBar) прячется в полном экране и сжимается в мини-окне.
  useEffect(() => {
    const html = document.documentElement;
    html.classList.toggle("is-fullscreen", fullscreen);
    html.classList.toggle("is-mini", mini);
  }, [fullscreen, mini]);
  const miniRestore = useRef<{
    size: PhysicalSize;
    position: PhysicalPosition;
    maximized: boolean;
    chat: boolean;
  } | null>(null);
  // Трансляция экрана: чужая, которую показываем, и показываю ли я свою.
  const [screenShare, setScreenShare] = useState<ScreenShare | null>(null);
  const [sharing, setSharing] = useState(false);
  const [offer, setOffer] = useState<string | null>(null);
  const [watching, setWatching] = useState(false);
  const [shareMode, setShareMode] = useState<ShareMode>(() => {
    const saved = load("shareMode", "");
    return saved === "economy" || saved === "high" ? saved : "standard";
  });
  const [shareVolume, setShareVolume] = useState(() => Number(load("shareVolume", "1")));
  /** Открыто окно выбора, что показывать. */
  const [picking, setPicking] = useState(false);
  // Выбор видео на площадках: плитки площадок или открытый сайт.
  const [browsing, setBrowsing] = useState<"pick" | "site" | CinemaPage | null>(null);
  const webCinema = typeof browsing === "object" ? browsing : null;
  const [browserUrl, setBrowserUrl] = useState<string | null>(null);
  const [browseNote, setBrowseNote] = useState<string | null>(null);
  const screenRef = useRef<HTMLVideoElement>(null);
  // Что посмотреть: общий список, рулетка и вкладка справа.
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const suggestionsRef = useRef<Suggestion[]>([]);
  suggestionsRef.current = suggestions;
  const [sideTab, setSideTab] = useState<"chat" | "suggest" | "history">("chat");
  // Пришли новые названия видео — перерисовать чат, списки и рулетку.
  useTitles();
  // Обложка трека без картинки (музыка с SoundCloud и т.п.).
  const [cover, setCover] = useState<Cover | null>(null);
  // Что смотрели в этой комнате (хранится у каждого своё).
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  // Доиграло — включить следующее из «Что посмотреть» (решает тот, у кого пульт).
  const [autoNext, setAutoNext] = useState(() => load("autoNext", "1") === "1");
  const autoplayedRef = useRef<string | null>(null);
  // Рулетку запустили: когда закрутится и кто запустил.
  const [roulettePending, setRoulettePending] = useState<{ at: number; by: string } | null>(null);
  const [spin, setSpin] = useState<{ list: Suggestion[]; winner: number; by: string } | null>(
    null,
  );
  const [spinIndex, setSpinIndex] = useState<number | null>(null);
  const [spinDone, setSpinDone] = useState(false);
  // Секретный пульт админа и «подкрученные» шансы (id предложения → вес).
  const [adminOpen, setAdminOpen] = useState(false);
  const [weights, setWeights] = useState<Map<number, number>>(new Map());
  const [panelKey, setPanelKey] = useState(() => load("panelKey", ""));
  // Автозапуск: у кого уже открылось видео, и чего ждём.
  const [loadedBy, setLoadedBy] = useState<Map<MemberId, string>>(new Map());
  const autoplayRef = useRef<{ media: string; since: number } | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [recent, setRecent] = useState<string[]>(recentEmoji);
  /** Раздел смайликов: -1 — недавние. */
  const [emojiGroup, setEmojiGroup] = useState(0);
  const [stickersOpen, setStickersOpen] = useState(false);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const [mentionIndex, setMentionIndex] = useState<number | null>(0);
  const [caretPosition, setCaretPosition] = useState<number | null>(null);
  const [info, setInfo] = useState<PlaybackInfo | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [memberMenu, setMemberMenu] = useState<MenuAnchor | null>(null);
  const [quality, setQuality] = useState(() => load("quality", ""));
  const [controlsHidden, setControlsHidden] = useState(false);
  const overControlsRef = useRef(false);

  // Голос
  const [voiceAccess, setVoiceAccess] = useState<VoiceAccess | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>("off");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [speakers, setSpeakers] = useState<Set<string>>(new Set());
  const [voiceMode, setVoiceMode] = useState<VoiceMode>(() =>
    !IS_ANDROID && load("voiceMode", "open") === "ptt" ? "ptt" : "open",
  );
  const [joinMuted, setJoinMuted] = useState(() => load("joinMuted", "0") === "1");
  const [micOn, setMicOn] = useState(!joinMuted);
  const [micError, setMicError] = useState<string | null>(null);
  const [network, setNetwork] = useState<"ok" | "weak" | "reconnecting">("ok");
  const [sounds, setSounds] = useState(soundsEnabled);
  const [closeToTray, setCloseToTray] = useState(() => load("closeToTray", "0") === "1");
  useEffect(() => {
    invoke("tray_close_to_tray", { enabled: closeToTray }).catch(() => {});
  }, [closeToTray]);
  // Окно вернулось из трея — окна поверх видео заново встают на места.
  const [shownTick, setShownTick] = useState(0);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let active = true;
    listen("app-shown", () => setShownTick((t) => t + 1)).then((u) =>
      active ? (unlisten = u) : u(),
    );
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);
  const [threshold, setThreshold] = useState(() => {
    const value = Number(load("micThreshold", "0"));
    return [-55, -45, -35].includes(value) ? value : 0;
  });
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [outputId, setOutputId] = useState(() => load("voiceOutput", ""));
  const [noise, setNoise] = useState<"standard" | "strong">(() =>
    load("noise", "strong") === "standard" ? "standard" : "strong",
  );
  // Щелчок при включении и выключении микрофона (не при входе в голос).
  const micSoundRef = useRef<boolean | null>(null);
  const [deafened, setDeafened] = useState(false);
  const [pttKey, setPttKey] = useState<number | null>(() => {
    const v = Number(load("pttKey", ""));
    return v > 0 ? v : null;
  });
  const [pttDelayMs, setPttDelayMs] = useState(() => normalizePttDelay(Number(load("pttDelayMs", "0"))));
  // Передача может продолжаться и после отпускания кнопки.
  const [pttActive, setPttActive] = useState(false);
  // Клавиша «вкл/выкл микрофон» для режима «всегда включён».
  const [muteKey, setMuteKey] = useState<number | null>(() => {
    const v = Number(load("muteKey", ""));
    return load("muteKey", "") !== "" && Number.isFinite(v) ? v : null;
  });
  const [capture, setCapture] = useState<VoiceMode | null>(null);
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const [voiceSettings, setVoiceSettings] = useState(false);
  const [settingsPage, setSettingsPage] = useState<"voice" | "app">("voice");
  const settingsOpener = useRef<HTMLElement | null>(null);
  const restoreChat = useRef(true);
  const memberOpener = useRef<HTMLElement | null>(null);
  const chatToggle = useRef<HTMLButtonElement>(null);
  const settingsPane = useRef<HTMLDivElement>(null);

  useEffect(() => {
    settingsPane.current?.scrollTo(0, 0);
  }, [settingsPage]);

  function showAudioSettings() {
    if (!chatOpen || !voiceSettings) {
      settingsOpener.current = document.activeElement as HTMLElement | null;
      restoreChat.current = chatOpen;
    }
    setSettingsPage("voice");
    setVoiceSettings(true);
    setChatOpen(true);
    requestAnimationFrame(() => settingsPane.current?.querySelector<HTMLElement>(".settings-nav button")?.focus());
  }

  function closeSettings() {
    setVoiceSettings(false);
    setChatOpen(restoreChat.current);
    requestAnimationFrame(() => settingsOpener.current?.focus({ preventScroll: true }));
  }

  function closeChat() {
    setChatOpen(false);
    requestAnimationFrame(() => chatToggle.current?.focus({ preventScroll: true }));
  }
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [micDevice, setMicDevice] = useState(() => load("micDevice", ""));
  const [volumes, setVolumes] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(load("volumes", "{}")) as Record<string, number>;
    } catch {
      return {};
    }
  });
  const voiceRef = useRef<VoiceClient | null>(null);
  if (voiceRef.current === null) {
    voiceRef.current = new VoiceClient({
      onStatus: (status, err) => {
        setVoiceStatus(status);
        setVoiceError(err ?? null);
      },
      onSpeakers: setSpeakers,
      onOffer: (id, watch) => { setOffer(id); setWatching(watch); },
      onNetwork: setNetwork,
      onMicError: (message) => {
        setMicError(message);
        if (message) setMicOn(false);
      },
      onError: (message) => setVoiceError(message),
      onScreenShare: setScreenShare,
      onLocalScreenShare: setSharing,
    });
  }
  const voice = voiceRef.current;
  const voiceStatusRef = useRef(voiceStatus);
  voiceStatusRef.current = voiceStatus;

  const meRef = useRef<MemberId | null>(null);
  const membersRef = useRef<Member[]>([]);
  membersRef.current = members;
  const keyRef = useRef(0);
  const videoRef = useRef<HTMLDivElement>(null);
  // «СДВГ-режим»: сбоку от фильма без звука крутится второй ролик
  // (Subway Surfers, мыло, ковры…). У каждого свой, друзьям не уходит.
  const [adhd, setAdhd] = useState(() => load("adhd", "") === "1");
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
  const miniRef = useRef(false);
  const overlaySession = useRef(0);
  miniRef.current = mini;

  const isHost = me !== null && me === host;
  const isHostRef = useRef(false);
  isHostRef.current = isHost;

  const addSystem = (text: string, icon: EventIcon, media?: string) =>
    setLines((l) => [...l.slice(1 - MAX_LINES), { key: ++keyRef.current, kind: "system", text, icon, media }]);

  // Подписка на события от Rust-части приложения.
  useEffect(() => {
    const nextKey = () => ++keyRef.current;
    const system = (text: string, icon: EventIcon, media?: string) =>
      setLines((l) => [...l.slice(1 - MAX_LINES), { key: nextKey(), kind: "system", text, icon, media }]);
    const nameOf = (id: MemberId) =>
      membersRef.current.find((m) => m.id === id)?.name ?? "кто-то";

    const onMessage = (msg: ServerMsg) => {
      switch (msg.type) {
        case "welcome": {
          meRef.current = msg.you;
          setMe(msg.you);
          setHost(msg.host);
          setJoinedRoom(msg.room);
          setMembers(msg.members);
          setPlayback(msg.playback);
          setSuggestions(msg.suggestions ?? []);
          if (!msg.resumed) setMyStatus(null);
          setRoulettePending(
            msg.roulette ? { at: Date.now() + msg.roulette.seconds * 1000, by: msg.roulette.by } : null,
          );
          setReconnecting(false);
          const historyKey = JSON.stringify([load("server", ""), msg.room, load("name", "")]);
          const fresh = !msg.resumed || chatKey.current !== historyKey;
          if (fresh) {
            chatKey.current = historyKey;
            setLoadedBy(new Map());
            setRecipient(null);
            dispatchThread({ type: "reset" });
            setDirectLines({});
            setCinema(false);
            if (!isTv() && window.innerWidth < NARROW_WIDTH) setChatOpen(false);
            setSideTab("chat");
            setVoiceSettings(false);
            setMicOn(load("joinMuted", "0") !== "1" && !isTv());
            setTyping(new Map());
            const previous = load("rememberChat", "0") === "1" ? loadRoomMessages(historyKey) : [];
            setLines(previous.map((m) => ({ ...m, kind: "chat", key: nextKey() })));
          } else {
            // За время обрыва связи участник мог выйти без события member_left у нас.
            const present = new Set(msg.members.map((m) => m.id));
            dispatchThread({ type: "resume", members: present });
            setDirectLines((chats) => Object.fromEntries(
              Object.entries(chats).filter(([id]) => present.has(Number(id))),
            ));
          }
          if (msg.resumed) {
            // Вернулись на своё место: чат и голос оставляем как были.
            system("Связь восстановлена", "enter");
            if (voiceStatusRef.current !== "connected") setVoiceAccess(msg.voice);
            break;
          }
          setVoiceAccess(msg.voice);
          system(`Ты в комнате «${msg.room}»`, "enter");
          break;
        }
        case "voice_access":
          setVoiceAccess(msg.voice);
          break;
        case "member_status":
          setMembers((m) => m.map((x) => (x.id === msg.id ? { ...x, online: msg.online } : x)));
          break;
        case "member_joined":
          setMembers((m) => [...m, msg.member]);
          system(`${msg.member.name} теперь в комнате`, "enter");
          sound.join();
          break;
        case "member_left":
          setDirectLines((chats) => {
            const next = { ...chats };
            delete next[msg.id];
            return next;
          });
          dispatchThread({ type: "left", peer: msg.id });
          sound.leave();
          system(
            msg.kicked ? `Из комнаты исключили ${nameOf(msg.id)}` : `${nameOf(msg.id)} покидает комнату`,
            "leave",
          );
          setMembers((m) => m.filter((x) => x.id !== msg.id));
          break;
        case "kicked":
          invoke("disconnect");
          setVoiceAccess(null);
          setJoinedRoom(null);
          setError(`${msg.by} исключил тебя из комнаты`);
          break;
        case "host_changed":
          setHost(msg.host);
          system(
            msg.host === meRef.current
              ? "Теперь пульт у тебя"
              : `Пульт теперь у ${nameOf(msg.host)}`,
            "host",
          );
          break;
        case "direct":
        case "chat": {
          const mine = msg.from === meRef.current;
          const peer = msg.type === "direct" ? (mine ? msg.to : msg.from) : null;
          if (msg.type === "direct" && !mine && msg.to !== meRef.current) break;
          const myName = membersRef.current.find((m) => m.id === meRef.current)?.name ?? "";
          const mention =
            !mine &&
            myName !== "" &&
            (msg.text.toLowerCase().includes(`@${myName.toLowerCase()}`) ||
              msg.reply?.name === myName);
          const data = { at: Date.now(), name: msg.name, text: msg.text, mine, reply: msg.reply ?? null };
          const line: ChatLine = { ...data, key: nextKey(), kind: "chat", mention };
          if (!mine) dispatchThread({ type: "incoming", peer });
          if (peer !== null) {
            setDirectLines((chats) => ({ ...chats, [peer]: [...(chats[peer] ?? []).slice(1 - MAX_LINES), line] }));
            if (!mine) sound.mention();
            break;
          }
          setLines((l) => [...l.slice(1 - MAX_LINES), line]);
          if (load("rememberChat", "0") === "1") saveRoomMessage(chatKey.current, data);
          setTyping((t) => {
            if (!t.has(msg.from)) return t;
            const next = new Map(t);
            next.delete(msg.from);
            return next;
          });
          if (mention) {
            sound.mention();
            getCurrentWindow()
              .isFocused()
              .then((focused) => {
                if (!focused) getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
              })
              .catch(() => {});
          }
          break;
        }
        case "typing":
          setTyping((t) => new Map(t).set(msg.id, Date.now() + 5000));
          break;
        case "member_profile":
          setMembers((m) =>
            m.map((x) => (x.id === msg.id ? { ...x, status: msg.status, avatar: msg.avatar } : x)),
          );
          break;
        case "playback": {
          setPlayback(msg.playback);
          const at = formatTime(msg.playback.position);
          const by = msg.by ?? "";
          // Новое видео по ссылке запустится само, когда откроется у всех
          // (это делает ведущий, см. эффект автозапуска). Любое ручное
          // действие ведущего автозапуск отменяет.
          if (msg.action === "set_media") {
            const media = msg.playback.media;
            if (cinemaRoom(media)) setLoadedBy(new Map());
            autoplayRef.current =
              media && isUrl(media) ? { media, since: Date.now() } : null;
          } else if (msg.action) {
            if (autoplayRef.current) {
              invoke("ui_log", { message: `автозапуск отменён: ${msg.action} от ${by}` }).catch(() => {});
            }
            autoplayRef.current = null;
          }
          switch (msg.action) {
            case "set_media":
              system(
                msg.playback.media ? `${by} включил «{title}»` : `${by} закрыл видео`,
                "media",
                msg.playback.media ?? undefined,
              );
              break;
            case "play":
              system(`${by} запустил на ${at}`, "play");
              break;
            case "pause":
              system(`${by} поставил на паузу на ${at}`, "pause");
              break;
            case "seek":
              system(`${by} перемотал на ${at}`, "seek");
              break;
          }
          break;
        }
        case "error":
          // Старый сервер не знает новых сообщений — говорим об этом один раз.
          if (msg.message.includes("unknown variant")) {
            if (!oldServerWarnedRef.current) {
              oldServerWarnedRef.current = true;
              setError("Сервер старой версии — часть новых функций заработает после его обновления");
            }
            break;
          }
          setError(msg.message);
          break;
        case "suggestions": {
          const known = new Set(suggestionsRef.current.map((x) => x.id));
          for (const x of msg.list) {
            if (!known.has(x.id)) system(`${x.name} предлагает «{title}»`, "suggest", x.media);
          }
          suggestionsRef.current = msg.list;
          setSuggestions(msg.list);
          break;
        }
        case "roulette_countdown":
          setRoulettePending({ at: Date.now() + msg.seconds * 1000, by: msg.by });
          system(`${msg.by} запустил рулетку — закрутится через минуту, накидывайте, что посмотреть`, "roulette");
          setSideTab("suggest");
          break;
        case "roulette_cancelled":
          setRoulettePending(null);
          system(msg.by ? `${msg.by} отменил рулетку` : "Рулетка отменилась: список опустел", "roulette");
          break;
        case "roulette": {
          setRoulettePending(null);
          const list = suggestionsRef.current;
          const winner = list.findIndex((x) => x.id === msg.winner);
          if (winner < 0) break;
          system(`${msg.by} крутит рулетку…`, "roulette");
          setSideTab("suggest");
          setSpinDone(false);
          setSpin({ list, winner, by: msg.by });
          break;
        }
        case "member_loaded":
          setLoadedBy((m) => new Map(m).set(msg.id, msg.media));
          break;
        case "member_voice":
          setMembers((m) =>
            m.map((x) =>
              x.id === msg.id ? { ...x, in_voice: msg.in_voice, mic: msg.mic, deaf: msg.deaf } : x,
            ),
          );
          break;
      }
    };

    let active = true;
    const unlisteners: Array<() => void> = [];
    const keep = (unlisten: () => void) => (active ? unlisteners.push(unlisten) : unlisten());

    listen<ServerMsg>("server-message", (e) => onMessage(e.payload)).then(keep);
    listen<PlayerStatus>("player-status", (e) => setPlayer(e.payload)).then(keep);
    listen<string>("player-error", (e) => setError(e.payload)).then(keep);
    listen<string>("site-check", (e) => setSiteCheck(e.payload)).then(keep);
    listen("site-check-done", () => setSiteCheck(null)).then(keep);
    listen<boolean>("ptt", (e) => setPttActive(e.payload)).then(keep);
    listen<number>("ptt-captured", (e) => acceptKey(e.payload)).then(keep);
    listen("mute-toggle", () => setMicOn((on) => !on)).then(keep);
    listen<Track[]>("player-tracks", (e) => setTracks(e.payload)).then(keep);
    listen<Cover | null>("player-cover", (e) => setCover(e.payload)).then(keep);
    listen<PlayerKey>("player-key", (e) => onKeyRef.current(e.payload)).then(keep);
    listen("reconnecting", () => setReconnecting(true)).then(keep);
    listen("disconnected", () => {
      setReconnecting(false);
      setVoiceAccess(null);
      setJoinedRoom(null);
      setError("Не получилось восстановить связь с сервером. Проверь интернет и зайди снова");
    }).then(keep);

    invoke<PlayerStatus>("player_status").then((s) => active && setPlayer(s));

    return () => {
      active = false;
      unlisteners.forEach((u) => u());
    };
  }, []);

  useEffect(() => {
    if (joinedRoom) return;
    chatKey.current = "";
    setLines([]);
    setDirectLines({});
    setRecipient(null);
    dispatchThread({ type: "reset" });
  }, [joinedRoom]);

  async function run(action: () => Promise<unknown>) {
    try {
      await action();
    } catch (err) {
      setError(String(err));
    }
  }

  async function handleConnect(e: FormEvent) {
    e.preventDefault();
    if (capture) return;
    await connectTo(server, room);
  }

  // Обновление из зала: запомнить комнату и пропуск, после перезапуска
  // вернуться на своё место (тот же участник — без «двойника» в списке).
  useEffect(() => {
    setBeforeUpdate(async () => {
      if (!joinedRoom) return;
      const token = await invoke<string | null>("connection_token").catch(() => null);
      save("rejoin", JSON.stringify({ server, room: joinedRoom, token, at: Date.now() }));
    });
    return () => setBeforeUpdate(null);
  }, [joinedRoom, server]);

  useEffect(() => {
    let saved: { server: string; room: string; token: string | null; at: number } | null = null;
    try {
      saved = JSON.parse(load("rejoin", "null"));
    } catch {
      saved = null;
    }
    save("rejoin", "null");
    // Только сразу после обновления — через 10 минут это уже не «вернуться».
    if (!saved || Date.now() - saved.at > 10 * 60_000 || !name.trim()) return;
    setServer(saved.server);
    setRoom(saved.room);
    connectTo(saved.server, saved.room, saved.token);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function connectTo(server: string, room: string, resume: string | null = null) {
    setError(null);
    setConnecting(true);
    save("server", server);
    save("name", name);
    save("room", room);
    save("password", password);
    try {
      await invoke("connect", {
        server,
        room,
        name,
        password: password || null,
        avatar: myAvatar,
        resume,
        device: deviceId(),
      });
    } catch (err) {
      setError(String(err));
    } finally {
      setConnecting(false);
    }
  }

  function openThread(id: MemberId | null) {
    setMentionIndex(0);
    setCaretPosition(null);
    if (recipient !== id) {
      setStickersOpen(false);
      setEmojiOpen(false);
    }
    setRecipient(id);
    setVoiceSettings(false);
    setSideTab("chat");
    setChatOpen(true);
    if (!IS_ANDROID) requestAnimationFrame(() => draftRef.current?.focus({ preventScroll: true }));
  }

  const recipientMember = members.find((m) => m.id === recipient);
  const unavailable = recipient !== null && (!recipientMember?.online || !recipientMember.direct);
  const sendText = (text: string, reply?: ChatReply | null) => {
    if (recipient === null) return send({ type: "chat", text, reply });
    if (unavailable || reconnecting) return Promise.reject("Собеседник недоступен");
    return send({ type: "direct", to: recipient, text, reply });
  };

  async function handleLeave() {
    if (fullscreen) await applyFullscreen(false);
    setVoiceAccess(null);
    await invoke("disconnect");
    setJoinedRoom(null);
    setMembers([]);
    setPlayback(null);
    setHost(null);
  }

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || unavailable || reconnecting || sending.current.has(currentDraft)) return;
    sending.current.add(currentDraft);
    setEmojiOpen(false);
    typingSentRef.current = 0;
    try {
      await sendText(text, replyTo);
      dispatchThread({ type: "sent", peer: recipient, draft: currentDraft });
    } catch (err) {
      setError(String(err));
    } finally {
      sending.current.delete(currentDraft);
    }
  }

  /** Пишу сообщение — раз в 3 секунды сообщаем остальным «печатает». */
  function onDraftChange(value: string, caret: number) {
    setMentionIndex(0);
    setCaretPosition(caret);
    setDraft(value);
    const now = Date.now();
    if (recipient === null && value.trim() && now - typingSentRef.current > 3000) {
      typingSentRef.current = now;
      send({ type: "typing" }).catch(() => {});
    }
  }

  /** Ответить на сообщение из чата. */
  function startReply(line: { name: string; text: string }) {
    const sticker = stickerFromMessage(line.text);
    const text = sticker ? `Стикер «${sticker.title}»` : line.text;
    setReplyTo({ name: line.name, text: text.length > 120 ? `${text.slice(0, 120)}…` : text });
    setSideTab("chat");
    requestAnimationFrame(() => draftRef.current?.focus());
  }

  // Проверяем слово именно у курсора, в том числе при правке в середине сообщения.
  const mentionQuery = (() => {
    const caret = caretPosition ?? draft.length;
    const m = /(^|\s)@([^\s@]*)$/.exec(draft.slice(0, caret));
    return m ? m[2].toLowerCase() : null;
  })();
  const mentionOptions =
    mentionQuery === null || recipient !== null || mentionIndex === null
      ? []
      : members
          .filter((m) => m.id !== me && m.name.toLowerCase().startsWith(mentionQuery))
          .slice(0, 6);
  const selectedMention = mentionIndex !== null && mentionIndex < mentionOptions.length ? mentionIndex : 0;

  function insertMention(name: string) {
    const input = draftRef.current;
    const caret = input?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret).replace(/@([^\s@]*)$/, () => `@${name} `);
    const next = before + draft.slice(caret);
    if (next.length > MAX_MESSAGE) return;
    setCaretPosition(before.length);
    setDraft(next);
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(before.length, before.length);
    });
  }

  // Строчка «… печатает» гаснет сама, если человек перестал печатать.
  useEffect(() => {
    if (typing.size === 0) return;
    const t = setInterval(() => {
      const now = Date.now();
      setTyping((map) => {
        const next = new Map([...map].filter(([, until]) => until > now));
        return next.size === map.size ? map : next;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [typing.size]);

  // «Ответить» из меню правой кнопки.
  useEffect(() => {
    const onReply = (e: Event) => {
      const key = (e as CustomEvent<number>).detail;
      const line = linesRef.current.find((l) => l.key === key);
      if (line && line.kind === "chat") startReply(line);
    };
    window.addEventListener("bh-reply", onReply);
    return () => window.removeEventListener("bh-reply", onReply);
  }, [recipient]);

  // Статус и аватарка — всем в зале.
  function changeProfile(status: string | null, avatar: string | null) {
    setMyStatus(status);
    setMyAvatar(avatar);
    save("avatar", avatar ?? "");
    if (joinedRoom) run(() => send({ type: "profile", status, avatar }));
  }

  async function handleOpenFile() {
    const path = await pickVideoFile();
    if (path) await run(() => invoke("open_file", { path }));
  }

  async function handleOpenUrl(e: FormEvent) {
    e.preventDefault();
    const link = url.trim();
    if (!link) return;
    const page = isDirectSiteUrl(link) ? null : cinemaPage(link);
    if (page && !IS_ANDROID) {
      setUrl("");
      setBrowsing(page);
      return;
    }
    if (!isHost) {
      await handleSuggest();
      return;
    }
    if (await offerPlaylist(link, "watch")) return;
    await run(() => invoke("open_url", { url: link }));
    setUrl("");
  }

  // ----- Плейлист или сезон сериала по ссылке -----

  const [playlistOffer, setPlaylistOffer] = useState<{
    link: string;
    mode: "watch" | "suggest";
    entries: { url: string; title: string | null }[];
  } | null>(null);
  const [playlistLoading, setPlaylistLoading] = useState(false);

  /** Ссылка на плейлист — предложить взять все серии. `true` — предложили. */
  async function offerPlaylist(link: string, mode: "watch" | "suggest"): Promise<boolean> {
    if (!looksLikePlaylist(link)) return false;
    setPlaylistLoading(true);
    try {
      const entries = await invoke<{ url: string; title: string | null }[]>("playlist_entries", {
        url: link,
      });
      if (entries.length < 2) return false;
      for (const e of entries) rememberTitle(e.url, e.title);
      setPlaylistOffer({ link, mode, entries });
      setUrl("");
      return true;
    } catch {
      return false; // не вышло — просто как одно видео
    } finally {
      setPlaylistLoading(false);
    }
  }

  async function acceptPlaylist(all: boolean) {
    const offer = playlistOffer;
    if (!offer) return;
    setPlaylistOffer(null);
    const [first, ...rest] = offer.entries;
    if (!all) {
      // Только одно видео: то, что в ссылке, или первая серия.
      const single = /[?&]v=/.test(offer.link) ? offer.link : first.url;
      if (offer.mode === "watch") await run(() => invoke("open_url", { url: single }));
      else await run(() => send({ type: "suggest", media: single }));
      return;
    }
    if (offer.mode === "watch") {
      await run(() => invoke("open_url", { url: first.url }));
      if (rest.length > 0) await run(() => send({ type: "suggest_many", media: rest.map((e) => e.url) }));
    } else {
      await run(() => send({ type: "suggest_many", media: offer.entries.map((e) => e.url) }));
    }
    setSideTab("suggest");
    if (!mini) setChatOpen(true);
  }

  // «Позвать»: приглашение для друга в буфер обмена (без пароля).
  // Ссылка ведёт на страничку, которая открывает BrotherHub сразу в этой
  // комнате, а если приложения нет — предлагает скачать.
  const [invited, setInvited] = useState(false);
  async function copyInvite() {
    const params = new URLSearchParams({ room: joinedRoom ?? "" });
    if (server !== DEFAULT_SERVER) params.set("server", server);
    const text = `Присоединяйся к комнате «${joinedRoom}» в BrotherHub — ${INVITE_PAGE}?${params}`;
    try {
      await navigator.clipboard.writeText(text);
      setInvited(true);
      setTimeout(() => setInvited(false), 2000);
    } catch {
      setError("Не удалось скопировать приглашение");
    }
  }

  async function handleSuggest() {
    const link = url.trim();
    if (!link) return;
    if (!isUrl(link)) {
      setError("Ссылка должна начинаться с http:// или https://");
      return;
    }
    if (await offerPlaylist(link, "suggest")) return;
    await run(() => send({ type: "suggest", media: link }));
    setUrl("");
    setSideTab("suggest");
    if (!mini) setChatOpen(true);
  }

  function insertEmoji(emoji: string) {
    const input = draftRef.current;
    const at = input?.selectionStart ?? draft.length;
    const end = input?.selectionEnd ?? at;
    const next = draft.slice(0, at) + emoji + draft.slice(end);
    if (next.length > MAX_MESSAGE) return;
    setRecent(rememberEmoji(emoji));
    setCaretPosition(at + emoji.length);
    setDraft(next);
    requestAnimationFrame(() => {
      input?.focus();
      const pos = at + emoji.length;
      input?.setSelectionRange(pos, pos);
    });
  }

  // Подтверждение — в самом меню участника (см. MemberMenu).
  async function handleTransfer(m: Member) {
    await run(() => send({ type: "transfer_host", to: m.id }));
  }

  async function handleKick(m: Member) {
    await run(() => send({ type: "kick", id: m.id }));
  }

  // ----- Полный экран и панель чата -----

  /** `auto` — полный экран от поворота телефона (повернул обратно — вышел). */
  async function applyFullscreen(next: boolean, auto = false) {
    if (next && miniRef.current) await applyMini(false);
    invoke("ui_log", { message: next ? "полный экран: вход" : "полный экран: выход" }).catch(() => {});
    if (IS_ANDROID) {
      // Телефон: альбомная ориентация без системных панелей, панель плеера —
      // поверх видео в том же интерфейсе.
      // Страница могла быть прокручена к чату — видео должно встать сверху.
      document.body.scrollTop = 0;
      window.scrollTo(0, 0);
      autoFullscreenRef.current = next && auto;
      await invoke("mobile_fullscreen", { on: next, lock: !auto }).catch(() => {});
      setFullscreen(next);
      setChatOpen(!next);
      return;
    }
    try {
      if (IS_MAC) await invoke("window_fullscreen", { on: next });
      else await getCurrentWindow().setFullscreen(next);
    } catch (err) {
      setError(String(err));
      return;
    }
    setFullscreen(next);
    setChatOpen(!next);
  }

  /** Мини-окно: маленькое, поверх всех окон, в правом нижнем углу экрана. */
  async function applyMini(next: boolean) {
    const win = getCurrentWindow();
    try {
      if (next) {
        if (fullscreenRef.current) await applyFullscreen(false);
        const maximized = await win.isMaximized();
        miniRestore.current = {
          size: await win.innerSize(),
          position: await win.outerPosition(),
          maximized,
          chat: chatOpen,
        };
        if (maximized) await win.unmaximize();
        setChatOpen(false);
        setMini(true);
        await win.setSize(new LogicalSize(MINI_WIDTH, MINI_HEIGHT));
        await win.setAlwaysOnTop(true);
        const monitor = await currentMonitor();
        if (monitor) {
          const outer = await win.outerSize();
          const gap = Math.round(16 * monitor.scaleFactor);
          const area = monitor.workArea;
          await win.setPosition(
            new PhysicalPosition(
              area.position.x + area.size.width - outer.width - gap,
              area.position.y + area.size.height - outer.height - gap,
            ),
          );
        }
      } else {
        const restore = miniRestore.current;
        miniRestore.current = null;
        await win.setAlwaysOnTop(false);
        // Мини-окно развернули на весь экран — сначала вернуть обычное
        // состояние: размер у развёрнутого окна Windows меняет неправильно,
        // и интерфейс переставал реагировать на клики.
        const grown = await win.isMaximized();
        if (grown) await win.unmaximize();
        setMini(false);
        setChatOpen(restore?.chat ?? true);
        if (restore) {
          await win.setSize(restore.size);
          await win.setPosition(restore.position);
        }
        if (grown || restore?.maximized) await win.maximize();
      }
    } catch (err) {
      setError(String(err));
    }
  }

  const onKey = (key: PlayerKey) => {
    if (key === "fullscreen") applyFullscreen(!fullscreenRef.current);
    else if (key === "exit-fullscreen") {
      if (fullscreenRef.current) applyFullscreen(false);
      else if (miniRef.current) applyMini(false);
    } else if (key === "toggle-chat" && !miniRef.current) {
      if (chatOpen && !voiceSettings) closeChat();
      else openThread(recipient);
    }
  };
  const onKeyRef = useRef(onKey);
  onKeyRef.current = onKey;

  function acceptKey(code: number) {
    const mode = captureRef.current;
    if (!mode) return;
    captureRef.current = null;
    if (mode === "open") setMuteKey(code);
    else setPttKey(code);
    save(mode === "open" ? "muteKey" : "pttKey", String(code));
    setCapture(null);
  }

  // Назначение не зависит от фонового обработчика клавиатуры Windows.
  // Пробел/Enter не должны повторно нажать кнопку, F — открыть плеер.
  useEffect(() => {
    if (IS_ANDROID) return;
    const onDown = (e: KeyboardEvent) => {
      const code = virtualKey(e);
      if (captureRef.current) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat && code !== null) acceptKey(code);
        return;
      }
      if (!joinedRoom) return;
      const bound = voiceMode === "ptt" ? pttKey : muteKey;
      if (!code || code !== bound) return;
      const field = e.target as HTMLElement | null;
      if (field?.matches("input,textarea,select,[contenteditable=true]")) return;
      if (["Space", "Enter", "NumpadEnter", "Tab", "KeyF", "ArrowLeft", "ArrowRight", "Escape"].includes(e.code)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", onDown, true);
    return () => window.removeEventListener("keydown", onDown, true);
  }, [joinedRoom, voiceMode, pttKey, muteKey]);

  // Те же клавиши, когда фокус в интерфейсе (а не в окне видео).
  useEffect(() => {
    if (!joinedRoom) return;
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
      const onButton = target?.tagName === "BUTTON";
      // blockBrowserMenu уже отменил действие браузера для Ctrl+J в сборке Windows.
      // Переключаем панель один раз, даже если сочетание удерживают.
      if (e.ctrlKey && e.code === "KeyJ" && !e.altKey && !e.shiftKey && !mini) {
        e.preventDefault();
        if (!e.repeat) onKeyRef.current("toggle-chat");
        return;
      }
      if (e.defaultPrevented) return;
      if (webCinema || cinemaRoom(playback?.media ?? null)) return;
      if (!playback?.media && !fullscreen && !mini) return;
      if (e.code === "Space" && !typing && !onButton) {
        e.preventDefault();
        control({ type: "toggle_pause" }).catch((err) => setError(String(err)));
      } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !typing && !isTv()) {
        e.preventDefault();
        const delta = e.key === "ArrowLeft" ? -5 : 5;
        control({ type: "seek_by", delta }).catch((err) => setError(String(err)));
      } else if (e.key === "Escape") {
        onKeyRef.current("exit-fullscreen");
      } else if (e.key === "Tab" && target === document.body && !e.shiftKey) {
        e.preventDefault();
        onKeyRef.current("toggle-chat");
      } else if (e.code === "KeyF" && !typing && !e.ctrlKey && !e.altKey) {
        onKeyRef.current("fullscreen");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [joinedRoom, playback?.media, fullscreen, mini, webCinema]);

  // В полном экране и в мини-окне панель плеера лежит поверх видео и
  // прячется, если мышь не двигается (в мини-окне — и когда мышь ушла с окна).
  useEffect(() => {
    if (!fullscreen && !mini) {
      setControlsHidden(false);
      return;
    }
    const win = getCurrentWindow();
    // Новый сеанс панели поверх видео (см. overlay.rs).
    const session = ++overlaySession.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (visible: boolean) => {
      setControlsHidden(!visible);
      if (IS_ANDROID) return;
      emit("overlay-visible", visible).catch(() => {});
      // В полном экране панель накрывает всё видео и всегда ловит мышь:
      // только так можно спрятать курсор (над mpv он не прячется).
      // В мини-окне спрятанная панель пропускает клики к окну.
      invoke("overlay_interactive", { interactive: mini ? visible : true }).catch(() => {});
      // В полном экране вместе с панелью прячем и курсор.
      if (!mini) invoke("player_cursor", { hidden: !visible }).catch(() => {});
    };
    const poke = () => {
      show(true);
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          // На телефоне «мышь над панелью» после касания так и остаётся —
          // там прячем всегда, следующее касание покажет снова.
          if (!overControlsRef.current || IS_ANDROID) show(false);
        },
        mini ? 1800 : 3000,
      );
    };
    const onCursor = async ([x, y]: [number, number]) => {
      if (!mini) {
        poke();
        return;
      }
      try {
        const pos = await win.outerPosition();
        const size = await win.outerSize();
        const inside =
          x >= pos.x && y >= pos.y && x < pos.x + size.width && y < pos.y + size.height;
        if (inside) poke();
        else if (!overControlsRef.current) {
          clearTimeout(timer);
          show(false);
        }
      } catch {
        poke();
      }
    };
    poke();
    invoke("watch_cursor", { enabled: true }).catch(() => {});
    let unlisten: (() => void) | undefined;
    let active = true;
    listen<[number, number]>("cursor-moved", (e) => onCursor(e.payload)).then((u) =>
      active ? (unlisten = u) : u(),
    );
    window.addEventListener("mousemove", poke);
    window.addEventListener("keydown", poke);
    window.addEventListener("pointerdown", poke);
    return () => {
      window.removeEventListener("pointerdown", poke);
      active = false;
      clearTimeout(timer);
      unlisten?.();
      invoke("overlay_close", { session }).catch(() => {});
      invoke("player_cursor", { hidden: false }).catch(() => {});
      invoke("watch_cursor", { enabled: false }).catch(() => {});
      window.removeEventListener("mousemove", poke);
      window.removeEventListener("keydown", poke);
    };
  }, [fullscreen, mini]);

  // Панель смайликов закрывается кликом мимо неё.
  useEffect(() => {
    if (!emojiOpen && !stickersOpen) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".composer")) {
        setEmojiOpen(false);
        setStickersOpen(false);
      }
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [emojiOpen, stickersOpen]);

  // Ошибки прячутся сами через несколько секунд.
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), ERROR_HIDE_MS);
    return () => clearTimeout(t);
  }, [error]);

  // Остальные видят, выключен ли у меня микрофон или звук.
  useEffect(() => {
    if (!joinedRoom) return;
    const inVoice = voiceStatus === "connected";
    send({
      type: "voice_state",
      in_voice: inVoice,
      mic: inVoice && !deafened && !micError && (voiceMode === "ptt" || micOn),
      deaf: inVoice && deafened,
    }).catch(() => {});
  }, [joinedRoom, voiceStatus, micOn, deafened, voiceMode, micError]);

  // Автозапуск: ведущий запускает новое видео, когда оно открылось у всех
  // в зале (но ждёт не дольше AUTOPLAY_WAIT_MS).
  useEffect(() => {
    const pending = autoplayRef.current;
    if (!isHost || me === null || !pending || !playback) return;
    if (playback.media !== pending.media || !playback.paused) return;
    if (loadedBy.get(me) !== pending.media) return; // у самого ещё не открылось
    const start = () => {
      if (autoplayRef.current !== pending) return;
      autoplayRef.current = null;
      invoke("ui_log", { message: "автозапуск: запускаю" }).catch(() => {});
      control({ type: "play" }).catch((err) => setError(String(err)));
    };
    const everyone = members
      .filter((m) => m.online)
      .every((m) => loadedBy.get(m.id) === pending.media);
    const left = AUTOPLAY_WAIT_MS - (Date.now() - pending.since);
    if (everyone || left <= 0) {
      start();
      return;
    }
    const t = setTimeout(start, left);
    return () => clearTimeout(t);
  }, [isHost, me, playback, loadedBy, members]);

  // Рулетка: колесо крутится SPIN_MS и останавливается на выпавшем.
  // Потом тот, у кого пульт, сам включает выпавшее.
  useEffect(() => {
    if (!spin) return;
    const winner = spin.list[spin.winner];
    const done = setTimeout(() => {
      setSpinDone(true);
      setSpinIndex(spin.winner);
      addSystem("Рулетка выбрала «{title}»", "roulette", winner.media);
      if (isHostRef.current) {
        run(() => invoke("open_url", { url: winner.media }));
      }
    }, SPIN_MS + 200);
    const clear = setTimeout(() => {
      setSpin(null);
      setSpinIndex(null);
      setSpinDone(false);
    }, SPIN_MS + 3500);
    return () => {
      clearTimeout(done);
      clearTimeout(clear);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spin]);

  // Шансы уходят на сервер, как только меняются они или список.
  // Крутит колесо тот, у кого пульт, но сервер возьмёт эти шансы.
  const rigSent = useRef(false);
  useEffect(() => {
    if (!joinedRoom) {
      rigSent.current = false;
      return;
    }
    const w = spinWeights(suggestions, weights);
    if (w.length === 0 && !rigSent.current) return;
    const t = setTimeout(() => {
      rigSent.current = w.length > 0;
      send({ type: "rig", weights: w, key: panelKey || null }).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [joinedRoom, suggestions, weights, panelKey]);

  // Секретный пульт админа: Shift + \ + 1 одновременно. Позволяет
  // «подкрутить» шансы рулетки — их учитывает только тот, у кого пульт.
  useEffect(() => {
    const down = new Set<string>();
    const onDown = (e: KeyboardEvent) => {
      down.add(e.code);
      if (e.shiftKey && down.has("Backslash") && down.has("Digit1")) {
        e.preventDefault();
        down.clear();
        setAdminOpen((o) => !o);
        setChatOpen(true);
        setSideTab("suggest");
      }
    };
    const onUp = (e: KeyboardEvent) => down.delete(e.code);
    const onBlur = () => down.clear();
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Окно сузили — чат прячется сам, чтобы видео не стало крошечным.
  // Обратно его можно открыть кнопкой или Ctrl+J.
  useEffect(() => {
    if (!joinedRoom) return;
    let wasNarrow = window.innerWidth < NARROW_WIDTH;
    const onResize = () => {
      const narrow = window.innerWidth < NARROW_WIDTH;
      if (!isTv() && narrow && !wasNarrow && !miniRef.current) setChatOpen(false);
      wasNarrow = narrow;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [joinedRoom]);

  // Чужая трансляция экрана — в элемент <video> на месте плеера.
  useEffect(() => {
    const el = screenRef.current;
    if (!screenShare || !el) return;
    screenShare.track.attach(el);
    return () => {
      screenShare.track.detach(el);
    };
  }, [screenShare]);

  // Вышли из зала (или выгнали) в мини-окне — возвращаем обычное окно.
  useEffect(() => {
    if (!joinedRoom && miniRef.current) applyMini(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joinedRoom]);

  // Вышли из зала или голос отключился — показ экрана заканчивается.
  useEffect(() => {
    if (voiceStatus !== "connected") setScreenShare(null);
  }, [voiceStatus]);

  async function toggleScreenShare() {
    if (sharing) {
      await voice.stopScreenShare();
      return;
    }
    // Окно выбора экрана открывается под окном видео mpv — на время выбора
    // видео прячем, иначе выбора не видно.
    setPicking(true);
    await invoke("set_video_rect", { rect: null }).catch(() => {});
    try {
      await voice.startScreenShare(shareMode);
    } finally {
      setPicking(false);
    }
  }

  // Качество ссылок: запоминается и применяется сразу, даже к открытому видео.
  useEffect(() => {
    invoke("set_quality", { height: quality ? Number(quality) : null }).catch(() => {});
  }, [quality]);

  function changeQuality(value: string) {
    setQuality(value);
    save("quality", value);
  }

  // Меню действий с участником закрывается кликом мимо него и клавишей Esc.
  useEffect(() => {
    if (memberMenu === null) return;
    const close = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".member-menu") && !target.closest(".hall li.clickable, .voice-person, .my-profile")) {
        setMemberMenu(null);
      }
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMemberMenu(null);
        memberOpener.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [memberMenu]);

  function toggleMemberMenu(m: Member, row: HTMLElement) {
    if (memberMenu?.id === m.id) {
      setMemberMenu(null);
      return;
    }
    const r = row.getBoundingClientRect();
    memberOpener.current = row;
    const width = Math.min(window.innerWidth - 16, Math.max(Math.min(r.width, 320), m.id === me ? 280 : 240));
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    setMemberMenu({ id: m.id, top: r.top, bottom: r.bottom, left, width });
  }

  // ----- Голос -----

  // Подключение к голосовому каналу комнаты.
  useEffect(() => {
    if (!voiceAccess) {
      voice.disconnect();
      setVoiceStatus("off");
      return;
    }
    voice.connect(voiceAccess.url, voiceAccess.token, micDevice);
    return () => {
      voice.disconnect();
    };
    // Микрофон переключается отдельно, без переподключения.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceAccess]);

  // Передаём ли свой голос.
  useEffect(() => {
    if (voiceStatus !== "connected") return;
    const talking = voiceMode === "open" ? micOn : pttActive;
    voice.setMic(talking && !deafened);
  }, [voiceStatus, voiceMode, micOn, pttActive, deafened, voice]);

  useEffect(() => voice.setDeafened(deafened), [deafened, voice]);
  useEffect(() => voice.setShareVolume(shareVolume), [shareVolume, voice]);

  // Громкость каждого участника (запоминается по нику).
  useEffect(() => {
    for (const m of members) {
      if (m.id !== me) voice.setVolume(String(m.id), volumes[m.name] ?? 1);
    }
  }, [members, volumes, me, voice]);

  // Ссылка-приглашение brotherhub://join?room=…: сразу в эту комнату.
  const inviteRef = useRef<(link: string) => void>(() => {});
  inviteRef.current = (link: string) => {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      return;
    }
    const nextRoom = url.searchParams.get("room")?.trim();
    if (!nextRoom) return;
    const nextServer = url.searchParams.get("server")?.trim() || server;
    if (joinedRoom === nextRoom && nextServer === server) return;
    setRoom(nextRoom);
    setServer(nextServer);
    (async () => {
      if (joinedRoom !== null) await handleLeave();
      // Без имени не войти — оставляем экран входа с заполненной комнатой.
      if (name.trim()) await connectTo(nextServer, nextRoom);
    })();
  };
  useEffect(() => {
    const take = () =>
      invoke<string | null>("deep_link_take")
        .then((link) => link && inviteRef.current(link))
        .catch(() => {});
    take();
    let unlisten: (() => void) | undefined;
    let active = true;
    listen("deep-link", take).then((u) => (active ? (unlisten = u) : u()));
    // На телефоне ссылку ловит Android: проверяем, когда приложение снова на экране.
    const onVisible = () => {
      if (document.visibilityState === "visible") take();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      unlisten?.();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // Шумоподавление — при каждом подключении к голосу и при смене в настройках.
  useEffect(() => {
    if (voiceStatus === "connected") voice.setNoise(noise,
      voiceMode === "open" && !IS_ANDROID && threshold ? threshold : null);
  }, [noise, threshold, voiceMode, voiceStatus, voice]);

  useEffect(() => {
    if (voiceStatus !== "connected" || IS_ANDROID || !("setSinkId" in HTMLMediaElement.prototype)) return;
    let active = true;
    voice.switchOutput(outputId).then((ok) => {
      if (!active) return;
      if (!ok && outputId) setOutputId("");
      save("voiceOutput", ok ? outputId : "");
    });
    return () => {active = false;};
  }, [voiceStatus, outputId, voice]);

  useEffect(() => {
    const connected = voiceStatus === "connected" && voiceMode === "open";
    if (!connected) {
      micSoundRef.current = null;
      return;
    }
    if (micSoundRef.current !== null && micSoundRef.current !== micOn) {
      if (micOn) sound.micOn();
      else sound.micOff();
    }
    micSoundRef.current = micOn;
  }, [micOn, voiceStatus, voiceMode]);

  // ТВ: микрофон — кнопка на пульте (remoteMic.ts, PlayerPlugin). Кнопка
  // микрофона в интерфейсе и значок у друзей показывают, идёт ли звук с пульта.
  const deafenedRef = useRef(deafened);
  deafenedRef.current = deafened;
  /** Сколько секунд пульт ещё передаёт звук (`null` — микрофон пульта выключен). */
  const [remoteLeft, setRemoteLeft] = useState<number | null>(null);
  const remoteStartRef = useRef<number | null>(null);
  useEffect(() => {
    const w = window as unknown as { __bhRemoteMicPress?: () => boolean };
    w.__bhRemoteMicPress = () => {
      if (voiceStatusRef.current !== "connected") {
        setError("Микрофон пульта работает, когда подключён голос");
        return false;
      }
      if (deafenedRef.current) {
        setError("Звук выключен — включи его, чтобы говорить");
        return false;
      }
      return true;
    };
    const off = onRemoteMic((on, err) => {
      remoteStartRef.current = on ? performance.now() : null;
      setRemoteLeft(on ? REMOTE_TALK_S : null);
      setMicOn(on);
      if (err) setVoiceError(err);
      else if (on) setVoiceError(null);
    });
    return () => {
      delete w.__bhRemoteMicPress;
      off();
    };
  }, []);
  // Обратный отсчёт: пульт передаёт звук ~15 с от нажатия.
  const remoteTalking = remoteLeft !== null;
  useEffect(() => {
    if (!remoteTalking) return;
    const t = window.setInterval(() => {
      const start = remoteStartRef.current;
      if (start === null) return;
      const left = Math.max(0, Math.ceil(REMOTE_TALK_S - (performance.now() - start) / 1000));
      setRemoteLeft((prev) => (prev === null ? null : left));
    }, 250);
    return () => window.clearInterval(t);
  }, [remoteTalking]);
  useEffect(() => {
    if (!isTv()) return;
    if ((voiceStatus !== "connected" || deafened) && remoteMicActive()) stopRemoteMic();
    if (voiceStatus === "connected") setMicOn(remoteMicActive() && !deafened);
  }, [voiceStatus, deafened]);

  // ТВ: «Назад» на пульте сначала закрывает открытое (меню, смайлики,
  // настройки, «Обзор», полный экран); `false` — закрывать нечего, Kotlin
  // выходит из приложения (PlayerPlugin.routeKey).
  useEffect(() => {
    const w = window as unknown as { __bhBack?: () => boolean };
    w.__bhBack = () => {
      // Повторное нажатие кнопки микрофона пульт не присылает (пока передаёт
      // голос) — выключить микрофон пульта можно «Назад».
      if (remoteMicActive()) stopRemoteMic();
      else if (memberMenu) setMemberMenu(null);
      else if (emojiOpen) setEmojiOpen(false);
      else if (stickersOpen) setStickersOpen(false);
      else if (voiceSettings) setVoiceSettings(false);
      else if (browsing) closeBrowser();
      else if (fullscreenRef.current || miniRef.current) onKeyRef.current("exit-fullscreen");
      else return false;
      return true;
    };
    return () => {
      delete w.__bhBack;
    };
  });

  // Изменение задержки не сбрасывает зажатую кнопку.
  useEffect(() => {
    if (IS_ANDROID) return;
    invoke("ptt_set_delay", { ms: pttDelayMs }).catch((e) => setError(String(e)));
  }, [pttDelayMs]);

  // Глобальная кнопка «нажми и говори» работает, только пока мы в комнате.
  useEffect(() => {
    if (IS_ANDROID) return;
    const active = joinedRoom !== null && !deafened && !capture && voiceMode === "ptt" && pttKey !== null;
    setPttActive(false);
    invoke("ptt_set_key", { key: active ? pttKey : null }).catch((e) => setError(String(e)));
  }, [joinedRoom, voiceMode, pttKey, capture, deafened]);

  useEffect(() => {
    if (IS_ANDROID) return;
    const enabled = !!capture && capture === voiceMode && (!joinedRoom || (chatOpen && voiceSettings));
    if (!enabled) setCapture(null);
    invoke("ptt_capture", { enabled }).catch((e) => setError(String(e)));
  }, [capture, joinedRoom, chatOpen, voiceSettings, voiceMode]);

  // Клавиша «вкл/выкл микрофон» — тоже глобальная, тоже только в комнате.
  useEffect(() => {
    if (IS_ANDROID) return;
    const active = joinedRoom !== null && !capture && voiceMode === "open" && muteKey !== null;
    invoke("mute_set_key", { key: active ? muteKey : null }).catch((e) => setError(String(e)));
  }, [joinedRoom, voiceMode, muteKey, capture]);

  useEffect(() => {
    if (!voiceSettings) return;
    let active = true;
    const refresh = async () => {
      const inputs = await listMicrophones();
      if (active) setMics(inputs);
      if (!IS_ANDROID) {
        const devices = await listOutputs();
        if (active) setOutputs(devices);
      }
    };
    void refresh();
    navigator.mediaDevices?.addEventListener("devicechange", refresh);
    return () => {
      active = false;
      navigator.mediaDevices?.removeEventListener("devicechange", refresh);
    };
  }, [voiceSettings]);

  function changeVoiceMode(mode: VoiceMode) {
    setCapture(null);
    setVoiceMode(mode);
    save("voiceMode", mode);
  }

  function changePttDelay(ms: number) {
    const value = normalizePttDelay(ms);
    setPttDelayMs(value);
    save("pttDelayMs", String(value));
  }

  function changeMic(deviceId: string) {
    setMicDevice(deviceId);
    save("micDevice", deviceId);
    voice.switchMic(deviceId);
  }

  function changeVolume(name: string, value: number) {
    setVolumes((v) => {
      const next = { ...v, [name]: value };
      save("volumes", JSON.stringify(next));
      return next;
    });
  }

  // Позиция и длительность для панели управления.
  useEffect(() => {
    if (!joinedRoom || !player.running) {
      setInfo(null);
      setTracks([]);
      return;
    }
    let active = true;
    const poll = () => {
      // Свёрнутое приложение не перерисовываем зря.
      if (document.hidden) return;
      invoke<PlaybackInfo>("player_info")
        .then((i) => {
          if (!active) return;
          // Ничего не поменялось — не перерисовываем весь зал.
          setInfo((old) =>
            old &&
            old.paused === i.paused &&
            old.ended === i.ended &&
            old.volume === i.volume &&
            old.title === i.title &&
            old.duration === i.duration &&
            Math.abs((old.position ?? -1) - (i.position ?? -1)) < 0.25
              ? old
              : i,
          );
        })
        .catch(() => {});
    };
    poll();
    // На телефоне — реже: меньше работы, а полоса перемотки и так плавная.
    const timer = setInterval(poll, IS_ANDROID ? 700 : 400);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [joinedRoom, player.running]);

  // Сообщения поверх видео, пока панель чата скрыта.
  useEffect(() => {
    invoke("set_chat_overlay", { enabled: joinedRoom !== null && !chatOpen }).catch(() => {});
  }, [joinedRoom, chatOpen]);

  // Телефон: повернул горизонтально во время видео — сразу полный экран,
  // обратно вертикально — выход из него.
  const autoFullscreenRef = useRef(false);
  const rotateRef = useRef<() => void>(() => {});
  rotateRef.current = () => {
    if (!IS_ANDROID || isTv()) return;
    const type = screen.orientation?.type ?? "";
    const landscape = type ? type.startsWith("landscape") : window.innerWidth > window.innerHeight;
    if (landscape && !fullscreenRef.current && joinedRoom !== null && playback?.media && !browsing) {
      applyFullscreen(true, true);
    } else if (!landscape && fullscreenRef.current && autoFullscreenRef.current) {
      applyFullscreen(false);
    }
  };
  useEffect(() => {
    if (!IS_ANDROID) return;
    const on = () => rotateRef.current();
    screen.orientation?.addEventListener("change", on);
    return () => screen.orientation?.removeEventListener("change", on);
  }, []);

  // Телефон: пока ты в зале, приложение работает и свёрнутым (фильм и голос
  // не обрываются) — Android показывает об этом уведомление.
  useEffect(() => {
    if (!IS_ANDROID) return;
    invoke("mobile_keep_alive", {
      room: joinedRoom,
      mic: voiceStatus === "connected",
    }).catch(() => {});
  }, [joinedRoom, voiceStatus]);

  // Android: СДВГ-режим включён — ролики готовим заранее, ещё до входа в
  // зал (на ТВ yt-dlp разбирает ролик долго).
  useEffect(() => {
    if (IS_ANDROID && adhd) invoke("adhd_prepare").catch(() => {});
  }, [adhd]);

  // Второй плеер для СДВГ-режима живёт, пока режим включён и мы в зале.
  useEffect(() => {
    if (!adhd || joinedRoom === null) return;
    invoke("adhd_start").catch((err) => {
      setError(String(err));
      setAdhd(false);
    });
    return () => {
      invoke("adhd_stop").catch(() => {});
      invoke("set_side_rect", { rect: null }).catch(() => {});
    };
  }, [adhd, joinedRoom]);

  function toggleAdhd() {
    setAdhd((on) => {
      save("adhd", on ? "" : "1");
      return !on;
    });
  }

  // Окно видео mpv лежит поверх области .video — сообщаем, где она.
  useEffect(() => {
    const el = videoRef.current;
    // Пока идёт трансляция экрана, окно mpv прячем — на его месте трансляция.
    const show =
      joinedRoom !== null &&
      player.running &&
      el !== null &&
      !screenShare &&
      !watching &&
      !sharing &&
      !picking &&
      browsing === null &&
      cover === null &&
      (playback?.media ?? null) !== null;
    const update = () => {
      if (!show || !el) {
        invoke("set_video_rect", { rect: null }).catch(() => {});
        invoke("set_side_rect", { rect: null }).catch(() => {});
        return;
      }
      const r = el.getBoundingClientRect();
      const k = window.devicePixelRatio || 1;
      // Углы — как у области видео в интерфейсе.
      const radius = Math.round((fullscreen ? 0 : mini ? 10 : 16) * k);
      // СДВГ-режим: фильм слева, ролик справа (ролики чаще вертикальные).
      const split = adhd && !mini;
      const gap = split ? 8 : 0;
      // Высокая область (телефон вертикально) — ролик снизу, как в тиктоке;
      // широкая — справа (ролики чаще вертикальные).
      const below = split && r.height > r.width * 0.7;
      // Фильм — ровно 16:9 по высоте (без чёрных полос), ролику — остаток.
      const mainWidth =
        split && !below ? Math.min(Math.round(r.height * (16 / 9)), Math.round(r.width * 0.75)) : r.width;
      const mainHeight = below ? Math.round(r.width * (9 / 16)) : r.height;
      invoke("set_video_rect", {
        rect: {
          x: Math.round(r.left * k),
          y: Math.round(r.top * k),
          width: Math.round((mainWidth - (split && !below ? gap / 2 : 0)) * k),
          height: Math.round((mainHeight - (below ? gap / 2 : 0)) * k),
        },
        radius,
      }).catch(() => {});
      invoke("set_side_rect", {
        rect: !split
          ? null
          : below
            ? {
                x: Math.round(r.left * k),
                y: Math.round((r.top + mainHeight + gap / 2) * k),
                width: Math.round(r.width * k),
                height: Math.round((r.height - mainHeight - gap / 2) * k),
              }
            : {
                x: Math.round((r.left + mainWidth + gap / 2) * k),
                y: Math.round(r.top * k),
                width: Math.round((r.width - mainWidth - gap / 2) * k),
                height: Math.round(r.height * k),
              },
        radius,
      }).catch(() => {});
    };
    update();
    if (!show || !el) return;
    // Прокрутка и изменение размера сыплют событиями десятки раз в секунду —
    // двигаем видео не чаще одного раза за кадр.
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    window.addEventListener("resize", schedule);
    // На телефоне страница прокручивается — видео под ней едет следом.
    window.addEventListener("scroll", schedule, true);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      invoke("set_video_rect", { rect: null }).catch(() => {});
      invoke("set_side_rect", { rect: null }).catch(() => {});
    };
  }, [joinedRoom, player.running, chatOpen, fullscreen, mini, screenShare, watching, sharing, picking, browsing, cover, playback?.media, adhd]);

  // Вернулись из трея с открытым «Обзором» — показать сайт обратно.
  useEffect(() => {
    if (shownTick === 0 || (browsing !== "site" && !webCinema)) return;
    const rect = videoArea();
    if (rect) invoke("browser_place", { rect, personal: !!webCinema }).catch(() => {});
  }, [shownTick]);

  // Видео закрыли — обложка прошлого трека не нужна.
  useEffect(() => {
    if ((playback?.media ?? null) === null) setCover(null);
  }, [playback?.media]);

  // Окно реакций лежит над областью видео всё время, пока мы в зале
  // (кроме «Обзора»: там поверх видео сайт).
  useEffect(() => {
    const el = videoRef.current;
    if (joinedRoom === null || browsing !== null || !el) {
      invoke("reactions_place", { rect: null }).catch(() => {});
      return;
    }
    const place = () => {
      const r = el.getBoundingClientRect();
      const k = window.devicePixelRatio || 1;
      invoke("reactions_place", {
        rect: {
          x: Math.round(r.left * k),
          y: Math.round(r.top * k),
          width: Math.round(r.width * k),
          height: Math.round(r.height * k),
        },
      }).catch(() => {});
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [joinedRoom, browsing, chatOpen, fullscreen, mini, shownTick]);

  // История: при входе в комнату — её список, при открытии видео — запись.
  useEffect(() => {
    setHistory(joinedRoom ? loadHistory(joinedRoom) : []);
  }, [joinedRoom]);
  useEffect(() => {
    const media = playback?.media ?? null;
    if (!joinedRoom || !media || player.loaded !== media || !info?.title) return;
    rememberTitle(media, info.title);
    setHistory((list) => {
      if (list[0]?.media === media && list[0].title === info.title) return list;
      const next = [
        { media, title: info.title ?? mediaTitle(media), at: Date.now() },
        ...list.filter((h) => h.media !== media),
      ].slice(0, HISTORY_SIZE);
      saveHistory(joinedRoom, next);
      return next;
    });
  }, [joinedRoom, playback?.media, player.loaded, info?.title]);

  // ----- Продолжить с места -----
  // Где остановились в длинных видео (у каждого своё; по ссылке).
  const [resumeOffer, setResumeOffer] = useState<{ media: string; at: number } | null>(null);
  const resumeAskedRef = useRef<string | null>(null);
  const resumeSavedRef = useRef(0);
  useEffect(() => {
    const media = playback?.media ?? null;
    const pos = info?.position ?? null;
    const dur = info?.duration ?? null;
    if (!media || !isUrl(media) || player.loaded !== media || pos === null || !dur) return;
    // Предложить продолжить — тому, у кого пульт, в самом начале видео.
    if (isHost && resumeAskedRef.current !== media && pos < 10) {
      resumeAskedRef.current = media;
      const at = loadResume(media);
      setResumeOffer(at !== null && at > 60 && at < dur - 60 ? { media, at } : null);
    }
    if (resumeOffer && resumeOffer.media !== media) setResumeOffer(null);
    if (resumeOffer && pos > resumeOffer.at - 5) setResumeOffer(null);
    // Запоминаем место раз в 5 секунд, только в длинных видео.
    if (dur < 600 || Math.abs(pos - resumeSavedRef.current) < 5) return;
    resumeSavedRef.current = pos;
    saveResume(media, info?.ended || pos > dur - 60 ? null : pos > 30 ? pos : null);
  }, [playback?.media, player.loaded, info?.position, info?.duration, info?.ended, isHost, resumeOffer]);

  // За ~25 секунд до конца заранее готовим следующее из очереди — у всех,
  // чтобы оно открылось сразу, без нескольких секунд чёрного экрана.
  const prefetchedRef = useRef<string | null>(null);
  useEffect(() => {
    const next = suggestions[0]?.media;
    const dur = info?.duration ?? 0;
    const pos = info?.position ?? 0;
    if (!next || !isUrl(next) || !playback?.media || player.loaded !== playback.media) return;
    if (dur < 30 || dur - pos > 25 || prefetchedRef.current === next) return;
    prefetchedRef.current = next;
    invoke("prefetch_media", { url: next }).catch(() => {});
  }, [suggestions, info?.duration, info?.position, playback?.media, player.loaded]);

  // Доиграло до конца — у того, у кого пульт, включается следующее из списка.
  // «Доиграло» считаем, только если это видео при нас уже шло (не было в
  // конце): сразу после переключения плеер ещё полсекунды сообщает «конец»
  // про прошлое видео — и раньше из-за этого пропускалось следующее в очереди.
  const playingRef = useRef<string | null>(null);
  useEffect(() => {
    const media = playback?.media ?? null;
    if (media && player.loaded === media && info && !info.ended && (info.position ?? 0) > 0.5) {
      playingRef.current = media;
    }
  }, [playback?.media, player.loaded, info]);
  useEffect(() => {
    const media = playback?.media ?? null;
    if (!isHost || !autoNext || !info?.ended || !media || player.loaded !== media) return;
    if (playingRef.current !== media) return;
    if (autoplayedRef.current === media || suggestions.length === 0 || spin !== null) return;
    autoplayedRef.current = media;
    const next = suggestions[0];
    invoke("ui_log", { message: `очередь: следующее — ${next.media}` }).catch(() => {});
    run(async () => {
      await invoke("open_url", { url: next.media });
      // Запустится само, когда откроется у всех (эффект автозапуска).
      if (!autoplayRef.current || autoplayRef.current.media !== next.media) {
        autoplayRef.current = { media: next.media, since: Date.now() };
      }
    });
  }, [info?.ended, isHost, autoNext, playback?.media, player.loaded, suggestions, spin]);

  // В полном экране и в мини-окне панель плеера — отдельное окно поверх низа
  // области видео. Ставим его всегда в этих режимах — и над фильмом, и над
  // трансляцией экрана. Номер сеанса запоминаем: команды от уже закрытого
  // режима (окно меняет размер при выходе) панель заново не откроют.
  useEffect(() => {
    if (IS_ANDROID || (!fullscreen && !mini)) return;
    const el = videoRef.current;
    if (!el) return;
    const session = overlaySession.current;
    const place = () => {
      const r = el.getBoundingClientRect();
      const k = window.devicePixelRatio || 1;
      // Полный экран — панель на всё видео (чтобы прятать курсор),
      // мини-окно — только полоса снизу.
      const h = mini ? Math.min(MINI_OVERLAY_HEIGHT, r.height) : r.height;
      invoke("overlay_place", {
        session,
        rect: {
          x: Math.round(r.left * k),
          y: Math.round((r.bottom - h) * k),
          width: Math.round(r.width * k),
          height: Math.round(h * k),
        },
      }).catch((err) => setError(String(err)));
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [fullscreen, mini, chatOpen, shownTick]);

  // Вне полного экрана и мини-окна панели быть не должно — на всякий случай
  // закрываем ещё раз, если что-то её оставило.
  useEffect(() => {
    if (fullscreen || mini) return;
    invoke("overlay_close", { session: overlaySession.current }).catch(() => {});
  }, [fullscreen, mini]);

  // ----- Встроенный браузер: сайт лежит поверх области .video -----

  function videoArea() {
    const el = videoRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const k = window.devicePixelRatio || 1;
    return {
      x: Math.round(r.left * k),
      y: Math.round(r.top * k),
      width: Math.round(r.width * k),
      height: Math.round(r.height * k),
      // Сайты рассчитаны на широкое окно: в узкой области уменьшаем страницу,
      // чтобы она помещалась по ширине (как будто окно шириной ~1280).
      zoom: Math.round(Math.min(1, Math.max(0.6, r.width / 1280)) * 100) / 100,
    };
  }

  async function openSite(site: Site) {
    const rect = videoArea();
    if (!rect) return;
    setBrowseNote(null);
    setBrowserUrl(site.home);
    setBrowsing("site");
    try {
      await invoke("browser_open", { url: site.home, rect });
    } catch (err) {
      setError(String(err));
      setBrowsing("pick");
    }
  }

  function closeBrowser() {
    setBrowsing(null);
    setBrowseNote(null);
  }

  /** «Обзор» — туда же, где был в прошлый раз: спрятанная страница
   *  возвращается как есть, а после перезапуска открывается последний адрес. */
  async function reopenBrowser() {
    const rect = videoArea();
    if (!rect) return;
    setBrowseNote(null);
    try {
      if (await invoke<boolean>("browser_show", { rect })) {
        setBrowsing("site");
        return;
      }
    } catch {
      // Не вышло — откроем заново.
    }
    const last = load("browseUrl", "");
    if (last && siteOf(last)) {
      setBrowserUrl(last);
      setBrowsing("site");
      try {
        await invoke("browser_open", { url: last, rect });
        return;
      } catch {
        save("browseUrl", "");
      }
    }
    setBrowsing("pick");
  }

  // В полном экране, мини-окне и вне зала браузер не нужен.
  useEffect(() => {
    if (fullscreen || mini || joinedRoom === null) setBrowsing(null);
  }, [fullscreen, mini, joinedRoom]);

  // Из полного экрана вышли не нашей кнопкой (Win+↓, перетащили окно, Windows
  // сама) — приложение должно это заметить. Иначе оно продолжало считать
  // себя в полном экране: панель-окно оставалась поверх кнопок.
  useEffect(() => {
    // На телефоне полный экран — не окно, а поворот и скрытые панели.
    // На macOS «простой» полный экран окно само не покидает.
    if (!fullscreen || IS_ANDROID || IS_MAC) return;
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let active = true;
    win
      .onResized(async () => {
        if (fullscreenRef.current && !(await win.isFullscreen())) {
          invoke("ui_log", { message: "полный экран: окно вышло само" }).catch(() => {});
          setFullscreen(false);
          setChatOpen(true);
        }
      })
      .then((u) => (active ? (unlisten = u) : u()));
    return () => {
      active = false;
      unlisten?.();
    };
  }, [fullscreen]);

  // Мини-окно развернули на весь экран — значит, мини-режим больше не нужен.
  useEffect(() => {
    if (!mini) return;
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let active = true;
    win
      .onResized(async () => {
        if (miniRef.current && (await win.isMaximized())) applyMini(false);
      })
      .then((u) => (active ? (unlisten = u) : u()));
    return () => {
      active = false;
      unlisten?.();
    };
  }, [mini]);

  // У кинотеатров отдельное окно без истории обычного «Обзора».
  useEffect(() => {
    if (!webCinema) return;
    const rect = videoArea();
    if (!rect) return;
    let active = true;
    invoke("cinema_open", { url: webCinema.url, rect }).catch((err) => {
      if (!active) return;
      setError(String(err));
      setBrowsing("pick");
    });
    return () => {
      active = false;
      invoke("cinema_close").catch(() => {});
    };
  }, [webCinema]);

  useEffect(() => {
    if (browsing !== "site" && !webCinema) return;
    const el = videoRef.current;
    const update = () => {
      const rect = videoArea();
      if (rect) invoke("browser_place", { rect, personal: !!webCinema }).catch(() => {});
    };
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const observer = new ResizeObserver(schedule);
    if (el) observer.observe(el);
    window.addEventListener("resize", schedule);
    // На телефоне страница прокручивается — сайт едет следом.
    window.addEventListener("scroll", schedule, true);
    const poll = webCinema ? undefined : setInterval(() => {
      invoke<string | null>("browser_url")
        .then((u) => {
          setBrowserUrl(u);
          // Запоминаем, где остановились, — вернёмся сюда же.
          if (u && siteOf(u)) save("browseUrl", u);
        })
        .catch(() => {});
    }, 600);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      clearInterval(poll);
      // Не закрываем, а прячем: в следующий раз вернёмся на ту же страницу.
      if (!webCinema) invoke("browser_hide").catch(() => {});
      setBrowserUrl(null);
    };
  }, [browsing]);

  // Вышли из зала — страницу закрываем совсем (адрес всё равно запомнен).
  useEffect(() => {
    if (joinedRoom === null) invoke("browser_close").catch(() => {});
  }, [joinedRoom]);

  const pageVideo = browsing === "site" ? videoLink(browserUrl) : null;
  // Название того, что включим (SoundCloud и Яндекс сообщают его со страницы).
  const pageVideoTitle = pageVideo ? (pageTitle(browserUrl) ?? knownTitle(pageVideo) ?? null) : null;
  useEffect(() => {
    if (pageVideo && pageVideoTitle) rememberTitle(pageVideo, pageVideoTitle);
  }, [pageVideo, pageVideoTitle]);

  async function watchFromBrowser() {
    if (!pageVideo) return;
    if (!isHost) {
      await suggestFromBrowser();
      return;
    }
    closeBrowser();
    await run(() => invoke("open_url", { url: pageVideo }));
  }

  async function suggestFromBrowser() {
    if (!pageVideo) return;
    await run(() => send({ type: "suggest", media: pageVideo }));
    setBrowseNote("Добавлено в «Что посмотреть»");
    setTimeout(() => setBrowseNote(null), 2500);
  }

  // ----- Связь с панелью поверх видео -----

  // Название — как его отдал сайт (YouTube, SoundCloud…), а пока не
  // открылось — из ссылки.
  const nowMedia = playback?.media ?? null;
  const nowTitle = nowMedia
    ? lordfilmCatalog?.title
      ? lordfilmCatalog.title
      : info?.title && player.loaded === nowMedia
        ? info.title
        : mediaTitle(nowMedia)
    : "Ничего не выбрано";

  const overlayState: OverlayState = {
    mini,
    canControl: isHost && player.running && player.loaded === (playback?.media ?? null),
    controlHint: isHost ? "Сначала открой видео" : `Пульт у ${hostNameOf(members, host) ?? "другого"}`,
    title: nowTitle,
    status: playbackStatus(playback, isHost, hostNameOf(members, host)),
    tracks,
    quality,
    qualityEnabled: playback?.media != null && isUrl(playback.media),
    canShareSubtitles: isHost && (playback?.media ?? null) !== null,
    lordfilm: lordfilmCatalog,
    canPickLordfilm: isHost && !!lordfilmCatalog,
    media: playback?.media ?? null,
  };
  const overlayJson = JSON.stringify(overlayState);
  const overlayJsonRef = useRef(overlayJson);
  overlayJsonRef.current = overlayJson;

  useEffect(() => {
    if (fullscreen || mini) emit("overlay-state", JSON.parse(overlayJson)).catch(() => {});
  }, [overlayJson, fullscreen, mini]);

  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];
    const keep = (u: () => void) => (active ? unlisteners.push(u) : u());
    listen("overlay-ready", () => {
      emit("overlay-state", JSON.parse(overlayJsonRef.current)).catch(() => {});
    }).then(keep);
    listen<boolean>("overlay-hover", (e) => (overControlsRef.current = e.payload)).then(keep);
    listen<PlayerKey>("overlay-key", (e) => onKeyRef.current(e.payload)).then(keep);
    listen<string>("overlay-quality", (e) => {
      setQuality(e.payload);
      save("quality", e.payload);
    }).then(keep);
    listen<string>("overlay-error", (e) => setError(e.payload)).then(keep);
    listen<string>("overlay-lordfilm", (e) => {
      if (!isHostRef.current) return;
      run(() => invoke("open_url", { url: e.payload }));
    }).then(keep);
    return () => {
      active = false;
      unlisteners.forEach((u) => u());
    };
  }, []);

  useEffect(() => {
    const media = playback?.media ?? null;
    if (!media || !isUrl(media) || isUtvMedia(media)) {
      setLordfilmCatalog(null);
      return;
    }
    let cancelled = false;
    invoke<LordfilmCatalog>("lordfilm_catalog", { url: media })
      .then((catalog) => {
        if (!cancelled) setLordfilmCatalog(catalog);
      })
      .catch(() => {
        if (!cancelled) setLordfilmCatalog(null);
      });
    return () => {
      cancelled = true;
    };
  }, [playback?.media]);

  const cinemaOpen = !!joinedRoom && (cinema || !!playback?.media || !!browsing || sideTab !== "chat" || isTv());
  const setup = usePlayerSetup(cinemaOpen);

  // На входе и в комнате редактируем одни и те же настройки.
  // До подключения работают только назначение кнопки и сохранение выбора.
  const isPtt = voiceMode === "ptt";
  const assignedKey = isPtt ? pttKey : muteKey;
  const openLabel = threshold ? "По голосу" : "Открытый";
  const micExpanded = showMic || !!capture;
  const micControls = !IS_ANDROID && (
    <>
      <fieldset className="mic-modes">
        <legend>Режим микрофона</legend>
        <div className="mic-options">
          <label className="radio">
            <input type="radio" name="voice-mode" checked={!isPtt} onChange={() => changeVoiceMode("open")} />
            <Icon name="mic" />
            {openLabel}
          </label>
          <label className="radio">
            <input type="radio" name="voice-mode" checked={isPtt} onChange={() => changeVoiceMode("ptt")} />
            <Icon name="keyboard" />
            Нажми и говори
          </label>
        </div>
      </fieldset>
      <div className="mic-binding">
        <button type="button" className="quiet" aria-pressed={!!capture}
          title={capture ? "Отменить назначение" : "Клавиша или кнопка мыши работает и в других окнах"}
          onClick={() => setCapture(capture ? null : voiceMode)}>
          <Icon name={isPtt ? "keyboard" : "mic-off"} />
          {capture ? "Нажми клавишу или кнопку мыши…" : (
            <>
              <span>{isPtt ? "Кнопка речи" : "Клавиша микрофона"}</span>
              {assignedKey !== null ? <Keycap code={assignedKey} /> : <strong>Назначить</strong>}
            </>
          )}
        </button>
        {(capture || assignedKey !== null) && (
          <button type="button" className="icon" title={capture ? "Отменить" : "Убрать клавишу"}
            aria-label={capture ? "Отменить назначение" : "Убрать клавишу"} onClick={() => {
              if (capture) { setCapture(null); return; }
              if (isPtt) setPttKey(null);
              else setMuteKey(null);
              save(isPtt ? "pttKey" : "muteKey", "");
            }}>
            <Icon name="close" />
          </button>
        )}
      </div>
      {isPtt && (
        <div className="setting ptt-delay">
          <label className="setting-label">
            Задержка после отпускания
            <span>
              <input
                type="number" min={0} max={MAX_PTT_DELAY_MS} step={1}
                value={pttDelayMs}
                onFocus={(e) => e.currentTarget.select()}
                onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
                onChange={(e) => changePttDelay(e.target.valueAsNumber)}
              />
              мс
            </span>
          </label>
          <input
            type="range" min={0} max={MAX_PTT_DELAY_MS} step={1}
            value={pttDelayMs} aria-label="Задержка после отпускания"
            aria-valuetext={`${pttDelayMs} мс`}
            style={{ "--progress": `${100 * pttDelayMs / MAX_PTT_DELAY_MS}%` } as CSSProperties}
            onChange={(e) => changePttDelay(e.target.valueAsNumber)}
          />
          <span className="setting-hint">
            {pttDelayMs === 0
              ? "Микрофон выключается сразу"
              : `Тебя слышно ещё ${pttDelayMs} мс после отпускания кнопки`}
          </span>
        </div>
      )}
    </>
  );

  if (!joinedRoom) {
    return (
      <main className="login">
        <LoginArt />

        <div className="login-side">
          <form className="login-form" onSubmit={handleConnect}>
            <h1>Вход в комнату</h1>
            <label>
              Твоё имя
              <span className="login-field">
                {name.trim()
                  ? <SeatBadge member={{ name, avatar: myAvatar }} small />
                  : <Icon name="user" size={18} />}
                <input
                  value={name}
                  placeholder="Имя или ник"
                  onChange={(e) => setName(e.target.value)}
                  maxLength={32}
                  required
                  autoFocus
                />
              </span>
            </label>
            <label>
              Название комнаты
              <span className="login-field">
                <Icon name="hash" size={18} />
                <input value={room} onChange={(e) => setRoom(e.target.value)} maxLength={32} required />
              </span>
            </label>
            {!IS_ANDROID && (
              <div className="login-mic">
                <button type="button" className="mic-summary" aria-expanded={micExpanded}
                  aria-controls="mic-preferences" onClick={() => {
                    setCapture(null);
                    setShowMic(!micExpanded);
                  }}>
                  <Icon name={isPtt ? "keyboard" : "mic"} size={18} />
                  Режим микрофона
                  <span>{micExpanded ? "Свернуть" : isPtt ? pttKey === null ? "Назначь кнопку" : "Нажми и говори" : openLabel}</span>
                  <Icon name="chevron" size={16} />
                </button>
                <div id="mic-preferences" hidden={!micExpanded}>{micControls}</div>
              </div>
            )}
            {!isTv() && voiceMode === "open" && (
              <label className="setting-check join-muted">
                <input type="checkbox" checked={joinMuted} onChange={(e) => {
                  setJoinMuted(e.target.checked);
                  save("joinMuted", e.target.checked ? "1" : "0");
                }} />
                Выключить микрофон при входе
              </label>
            )}
            <button type="submit" className="primary" disabled={connecting || !!capture}>
              {connecting ? "Подключаюсь…" : "Войти в комнату"}
              <Icon name="enter" size={18} />
            </button>
            {error && <p className="error" role="alert">{error}</p>}

            <div className="login-extras">
              <details className="server-settings" open={showServer}>
                <summary
                  tabIndex={0}
                  onClick={(e) => {
                    e.preventDefault();
                    setShowThemes(false);
                    setShowServer((s) => !s);
                  }}
                >
                  <Icon name="chevron" size={14} />
                  Сервер и пароль
                </summary>
                <div className="server-fields">
                  <label>
                    Адрес сервера
                    <input value={server} onChange={(e) => setServer(e.target.value)} required />
                  </label>
                  <label>
                    Пароль сервера
                    <input
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Если сервер с паролем"
                      autoComplete="off"
                    />
                  </label>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? "Скрыть пароль" : "Показать пароль"}
                  </button>
                  <LogsButton />
                </div>
              </details>
              <details className="server-settings" open={showThemes}>
                <summary
                  tabIndex={0}
                  onClick={(e) => {
                    e.preventDefault();
                    setShowServer(false);
                    setShowThemes((s) => !s);
                  }}
                >
                  <Icon name="chevron" size={14} />
                  Цвет темы
                </summary>
                <ThemePicker />
              </details>
            </div>
            <UpdateCard />
            <LoginVersion />
          </form>
        </div>
      </main>
    );
  }

  const media = playback?.media ?? null;
  const hostName = members.find((m) => m.id === host)?.name;
  const webRoom = cinemaRoom(media);
  const cinemaViewers = webCinema ? members.filter((member) => member.online && member.id !== host) : [];
  const typedCinema = !IS_ANDROID && url && !isDirectSiteUrl(url.trim()) && cinemaPage(url.trim());
  const needsFile = !webRoom && !isHost && media !== null && !isUrl(media) && player.loaded !== media;
  const needsReopen = !isHost && media !== null && player.loaded === media && !player.running;

  const others = members.length - 1;
  const roomStatus = isHost
    ? others > 0
      ? `Пульт у тебя, в зале ещё ${people(others)}`
      : "Пульт у тебя, в зале пока никого"
    : `Пульт у ${hostName ?? "кого-то"}, в зале ${people(members.length)}`;

  const transmitting =
    voiceStatus === "connected" && !deafened && (voiceMode === "open" ? micOn : pttActive);
  const voiceTitle =
    voiceStatus === "connected"
      ? network === "reconnecting" ? "Восстанавливаю связь…" : network === "weak" ? "Слабая связь" : "На связи"
      : voiceStatus === "connecting"
        ? "Подключаюсь к голосу…"
        : voiceAccess
          ? "Голос отключён"
          : "Голос на сервере не настроен";
  const voiceHint = micError || voiceError
    ? micError || voiceError
    : voiceStatus !== "connected"
      ? ""
      : deafened
        ? "Звук выключен"
        : voiceMode === "ptt"
          ? pttKey !== null
            ? <>{transmitting ? "Микрофон включён" : "Удерживай"} <Keycap code={pttKey} /></>
            : "Назначь кнопку в настройках"
          : micOn && threshold && !IS_ANDROID
            ? `Активация голосом · ${threshold} дБ`
          : micOn
            ? remoteLeft !== null
              ? `Говори — ещё ${remoteLeft} с («Назад» — выключить)`
              : "Микрофон включён"
            : isTv()
              ? "Говорить — кнопка микрофона на пульте"
              : "Микрофон выключен";

  const sharingNow = sharing || watching;
  const lounge = !cinemaOpen && !fullscreen && !mini;
  const centerDock = !fullscreen && !mini && !isTv();
  const inChat = chatOpen && !voiceSettings;
  const totalUnread = [...threads.values()].reduce((sum, t) => sum + t.unread, 0);
  const activeUnread = threads.get(recipient)?.unread ?? 0;
  const nextUnread = [...threads].find(([id, t]) => id !== recipient && t.unread)?.[0];
  const hasDraft = (peer: Peer) => {
    const d = threads.get(peer)?.draft;
    return (!inChat || recipient !== peer) && (d?.reply || d?.text.trim());
  };
  const threadLabel = (peer: Peer, name: string) => {
    const count = threads.get(peer)?.unread;
    return name + (hasDraft(peer) ? " · Черновик" : "") + (count ? ` · Новые (${countLabel(count)})` : "");
  };
  const threadMarks = (peer: Peer) => {
    const count = threads.get(peer)?.unread;
    if (!count && !hasDraft(peer)) return null;
    return <span className="thread-marks" aria-hidden="true">
      {hasDraft(peer) && <Icon name="pencil" size={15} />}
      {!!count && <b className="unread-count">{countLabel(count)}</b>}
    </span>;
  };
  const contacts = members.filter((m) => m.id !== me && m.direct);
  const ownMember = members.find((m) => m.id === me);
  const membersByName = new Map(members.map((member) => [member.name, member]));
  const from = members.find((m) => String(m.id) === offer)?.name ?? "Участник";
  const alone = lounge && !sharingNow && members.length === 1;
  const inVoiceCount = members.filter((m) => m.online && m.in_voice).length;
  const stagePeople = (compact: boolean) => (
    <RoomStage members={members} me={me} speakers={speakers} compact={compact}
      badge={(m, speaking) => <SeatBadge member={m} speaking={speaking} offline={!m.online} />}
      onSelect={(m, el) => toggleMemberMenu(m, el)}
      emptyAction={
        <div className="solo-invite">
          <h2>Пригласи друзей</h2>
          <p>Поделись ссылкой на комнату</p>
          <button className="quiet" onClick={copyInvite}>
            <Icon name={invited ? "check" : "link"} size={18} />
            {invited ? "Ссылка скопирована" : "Скопировать ссылку"}
          </button>
        </div>
      } />
  );
  const dock = (
          <div className="voice-dock" role="group" aria-label="Управление звонком">
            <div className="voice-state" role="status" aria-atomic="true">
              <span className={voiceStatus === "connected" && network === "ok" ? "voice-title on" : "voice-title"}>
                {voiceTitle}
              </span>
              {voiceHint && (
                <span className={voiceError || micError ? "voice-hint error" : "voice-hint"}>{voiceHint}</span>
              )}
            </div>
            {voiceMode === "open" && (
              <button
                className={micOn && !deafened ? "dock mic-live" : "dock off"}
                onClick={() => {
                  // ТВ: включается только кнопкой на пульте (звук идёт с пульта).
                  if (!isTv()) setMicOn((on) => !on);
                  else if (micOn) stopRemoteMic();
                  else setError("Нажми кнопку микрофона на пульте");
                }}
                disabled={voiceStatus !== "connected" || deafened}
                aria-pressed={micOn && !deafened}
                aria-label={micOn ? "Выключить микрофон" : "Включить микрофон"}
                title={
                  (micOn ? "Выключить микрофон" : "Включить микрофон") +
                  (muteKey !== null && voiceMode === "open" ? ` (${keyName(muteKey)})` : "")
                }
              >
                {remoteLeft !== null && micOn && !deafened ? (
                  <span className="mic-left">{remoteLeft}</span>
                ) : (
                  <Icon name={micOn && !deafened ? "mic" : "mic-off"} size={18} />
                )}
                <span className="dock-label">Микрофон</span>
              </button>
            )}
            {voiceMode === "ptt" && (
              <button className={transmitting ? "dock talking" : "dock idle"}
                onClick={showAudioSettings} title="Настроить кнопку речи" aria-label="Настроить кнопку речи">
                <Icon name={transmitting ? "mic" : "mic-off"} size={18} />
                <span className="dock-label">По кнопке</span>
              </button>
            )}
            <button
              className={deafened ? "dock off" : "dock"}
              onClick={() => setDeafened((d) => !d)}
              disabled={voiceStatus !== "connected"}
              aria-label={deafened ? "Включить звук" : "Выключить звук"}
              aria-pressed={!deafened}
              title={deafened ? "Включить звук" : "Выключить звук от всех"}
            >
              <Icon name={deafened ? "headphones-off" : "headphones"} size={18} />
              <span className="dock-label">Звук</span>
            </button>
            <button
              className={voiceSettings ? "dock active" : "dock"}
              onClick={voiceSettings && chatOpen ? closeSettings : showAudioSettings}
              aria-label="Настройки голоса"
              aria-expanded={voiceSettings && chatOpen}
              title="Настройки голоса"
            >
              <Icon name="sliders" size={18} />
              <span className="dock-label">Настройки</span>
            </button>
            {voiceAccess && (voiceStatus === "error" || voiceStatus === "off") && (
              <button className="quiet retry-voice" disabled={reconnecting} onClick={() => {
                if (ownMember?.direct) run(() => send({ type: "refresh_voice" }));
                else setVoiceAccess({ ...voiceAccess });
              }}>Вернуть голос</button>
            )}
            {!IS_ANDROID && centerDock && (!offer || sharing) && (
              <button className={sharing ? "share-main stop" : "share-main"} onClick={toggleScreenShare}
                disabled={voiceStatus !== "connected" || picking || !!browsing}
                aria-label={sharing ? "Остановить показ" : "Показать экран"}
                title={sharing ? "Остановить показ" : browsing ? "Закрой обзор для показа экрана" : "Показать окно со звуком или весь экран без звука"}>
                <Icon name="cast" size={18} /><span>{sharing ? "Остановить показ" : "Показать экран"}</span>
              </button>
            )}
          </div>
  );
  const roomClass = [
    lounge && "lounge",
    sharingNow && "presenting",
    "room",
    fullscreen && "fullscreen",
    mini && "mini",
    !chatOpen && "chat-hidden",
    fullscreen && controlsHidden && "controls-hidden",
    browsing !== null && "browsing",
    adhd && "adhd",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <main className={roomClass}>
      {lounge && (
        <nav className="room-nav" aria-label="Общение">
          <h2>В комнате</h2>
          <button className={inChat && recipient === null ? "current" : ""} aria-current={inChat && recipient === null}
            onClick={() => openThread(null)} aria-label={threadLabel(null, "Общий чат")} title={threadLabel(null, "Общий чат")}>
            <Icon name="chat" size={18} /><span>Общий чат</span>
            {threadMarks(null)}
          </button>
          <button onClick={() => { setCinema(true); setSideTab("chat"); }}>
            <Icon name="film" size={18} /><span>Кинозал</span>
          </button>
          {members.length > 1 && <h2>Личные сообщения</h2>}
          <div className="thread-list">
            {contacts.map((m) => (
              <button key={m.id} className={inChat && recipient === m.id ? "current" : ""} onClick={() => openThread(m.id)}
                title={threadLabel(m.id, m.name)} aria-current={inChat && recipient === m.id}
                aria-label={threadLabel(m.id, m.name)}>
                <SeatBadge member={m} small offline={!m.online} />
                <span>{m.name}</span>
                {threadMarks(m.id)}
              </button>
            ))}
            {!contacts.length && members.length > 1 && <p className="muted">Для личных сообщений обновите приложение и сервер</p>}
          </div>
          {ownMember && <button className="my-profile" onClick={(e) => toggleMemberMenu(ownMember, e.currentTarget)}>
            <SeatBadge member={ownMember} small />
            <span className="profile-caption"><strong>{ownMember.name}</strong><small>{ownMember.status || "Мой профиль"}</small></span>
            <Icon name="more" size={16} />
          </button>}
        </nav>
      )}
      <section className="stage">
        {!fullscreen && !mini && (
          <header className="stage-header">
            {lounge && <span className="room-symbol"><Icon name="wave" size={22} /></span>}
            <div className="room-title">
              <h1 title={joinedRoom}>{joinedRoom}</h1>
              <p>{lounge ? `В разговоре · ${inVoiceCount} из ${members.length}` : roomStatus}</p>
            </div>
            <div className="header-actions">
              <UpdatePill />
              {!media && !browsing && !isTv() && !sharingNow && (
                <button className="ghost cinema-switch" aria-label={cinemaOpen ? "Вернуться к разговору" : "Открыть кинозал"}
                  title={cinemaOpen ? "Вернуться к разговору" : "Открыть кинозал"}
                  onClick={() => {setCinema(!cinemaOpen); setSideTab("chat");}}>
                  <Icon name={cinemaOpen ? "headphones" : "play"} size={16} />
                  {cinemaOpen ? "Разговор" : "Кинозал"}
                </button>
              )}
              {isHost && media !== null && (
                <button
                  className="ghost close-media"
                  onClick={() => run(() => invoke("close_media"))}
                  title="Закрыть видео у всех"
                >
                  <Icon name="close" size={17} />
                  Закрыть видео
                </button>
              )}
              {cinemaOpen && <button
                className={adhd ? "ghost adhd-toggle on" : "ghost adhd-toggle"}
                onClick={toggleAdhd}
                title={
                  adhd
                    ? "Выключить СДВГ-режим"
                    : "СДВГ-режим: сбоку без звука идёт Subway Surfers, мыло, ковры… (только у тебя)"
                }
              >
                <Icon name="panel" />
                {adhd ? "СДВГ: вкл" : "СДВГ"}
              </button>}
              {!alone && <button
                className={invited ? "ghost invite done" : "ghost invite"}
                onClick={copyInvite}
                aria-label={invited ? "Ссылка скопирована" : "Пригласить в комнату"}
                title="Скопировать приглашение для друга"
              >
                <Icon name={invited ? "check" : "invite"} size={18} />
                {invited ? "Скопировано" : "Пригласить"}
              </button>}
              <button
                className="ghost icon-only"
                ref={chatToggle}
                onClick={() => { if (inChat) closeChat(); else openThread(recipient); }}
                aria-keyshortcuts="Control+j"
                title={inChat ? "Скрыть чат (Ctrl+J)" : "Показать чат (Ctrl+J)"}
                aria-label={(inChat ? "Скрыть чат" : "Показать чат") + (totalUnread ? `, непрочитанных ${totalUnread}` : "")}
                aria-expanded={chatOpen && !voiceSettings}
              >
                <Icon name="chat" size={18} />
                {totalUnread > 0 && <span className="unread-count">{countLabel(totalUnread)}</span>}
              </button>
              <button
                className="ghost leave"
                onClick={handleLeave}
                title="Выйти из комнаты"
                aria-label="Выйти из комнаты"
              >
                <Icon name="leave" size={18} />
                <span>Выйти</span>
              </button>
            </div>
          </header>
        )}

        {reconnecting && (
          <div className="notice reconnecting" role="status">
            <span>Связь с сервером пропала. Переподключаюсь — видео пока идёт дальше.</span>
          </div>
        )}
        {!fullscreen && !mini && setup}
        {offer && !sharing && !mini && (
          <div className="notice share-notice">
            <Icon name="cast" size={16} />
            <span>{from} показывает экран</span>
            {watching && <input type="range" min="0" max="1" step="0.05" value={shareVolume}
              aria-label="Громкость демонстрации" onChange={(e) => {
                setShareVolume(Number(e.target.value)); save("shareVolume", e.target.value);
              }} />}
            {screenShare && document.fullscreenEnabled && (
              <button className="quiet icon-only" aria-label="Развернуть показ" title="Развернуть показ"
                onClick={() => screenRef.current?.requestFullscreen().catch(() => setError("Не удалось развернуть показ"))}>
                <Icon name="fullscreen" size={16} />
              </button>
            )}
            <button className="quiet" onClick={() => {
              if (browsing) closeBrowser();
              voice.watchScreen(!watching);
            }}>{watching ? "Не смотреть" : "Смотреть"}</button>
          </div>
        )}
        {cinemaOpen && !webCinema && !sharingNow && !setup && !fullscreen && !mini && (
          <form className="source-bar" onSubmit={handleOpenUrl}>
            <button
              type="button"
              className={browsing ? "browse-open active" : "browse-open"}
              onClick={() => (browsing ? closeBrowser() : reopenBrowser())}
              title="Открыть площадки с видео"
            >
              <Icon name="grid" size={18} />
              Обзор
            </button>
            <label className="source-input">
              <Icon name="link" size={18} />
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={
                  isHost
                    ? "Вставь ссылку на YouTube, VK Видео или Rutube"
                    : "Предложи, что посмотреть: ссылка на видео"
                }
                aria-label="Ссылка на видео"
              />
              {isHost && !typedCinema && (!IS_ANDROID || url.trim() !== "") && (
                <button
                  type="button"
                  className="ghost"
                  disabled={!url.trim()}
                  onClick={handleSuggest}
                  title="Добавить в список «Что посмотреть»"
                >
                  В список
                </button>
              )}
              {(!IS_ANDROID || url.trim() !== "") && (
                <button type="submit" className="go" disabled={!url.trim()}>
                  {typedCinema ? "Открыть сайт" : isHost ? "Смотреть" : "Предложить"}
                </button>
              )}
            </label>
          </form>
        )}
        {!fullscreen && !mini && playlistLoading && (
          <div className="notice" role="status">
            <span>Смотрю, что в плейлисте…</span>
          </div>
        )}
        {!fullscreen && !mini && playlistOffer && (
          <div className="notice playlist-offer">
            <span>
              В плейлисте {playlistOffer.entries.length} видео
              {playlistOffer.entries[0].title ? ` — начиная с «${playlistOffer.entries[0].title}»` : ""}.{" "}
              {playlistOffer.mode === "watch"
                ? "Включить первое, а остальные поставить в очередь?"
                : "Добавить все в «Что посмотреть»?"}
            </span>
            <button className="primary" onClick={() => acceptPlaylist(true)}>
              {playlistOffer.mode === "watch" ? "Да, по порядку" : `Добавить все (${playlistOffer.entries.length})`}
            </button>
            <button className="ghost" onClick={() => acceptPlaylist(false)}>
              Только одно
            </button>
            <button
              className="ghost icon-only"
              onClick={() => setPlaylistOffer(null)}
              aria-label="Отмена"
              title="Отмена"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        )}
        {!fullscreen && !mini && resumeOffer && (
          <div className="notice">
            <span>Ты остановился на {formatTime(resumeOffer.at)}.</span>
            <button
              className="primary"
              onClick={() => {
                control({ type: "seek", position: resumeOffer.at }).catch((err) => setError(String(err)));
                setResumeOffer(null);
              }}
            >
              Продолжить
            </button>
            <button className="ghost" onClick={() => setResumeOffer(null)}>
              С начала
            </button>
          </div>
        )}
        {!fullscreen && !mini && webRoom && !webCinema && (() => {
          const isMirror = webRoom.host !== cinemaDefaultHost(webRoom.site);
          const hint = IS_ANDROID
            ? "Просмотр сайта доступен на компьютере"
            : webRoom.pick
              ? "Открой сайт — серия выберется сама, нажми Play"
              : "Запусти тот же фильм и выбери ту же серию";
          return (
            <div className="notice">
              <span>
                {webRoom.title}{isMirror ? ` (${webRoom.host})` : ""} · {hint}
              </span>
              {!IS_ANDROID && (
                <button className="primary" title={webRoom.url} onClick={() => setBrowsing(webRoom)}>
                  Открыть {isMirror ? webRoom.host : webRoom.site.title}
                </button>
              )}
            </div>
          );
        })()}
        {!fullscreen && !mini && needsFile && (
          <div className="notice">
            <span>
              {hostName ?? "Ведущий"} включил «{media}». Открой у себя этот же файл.
            </span>
            <button className="primary" onClick={handleOpenFile}>
              Выбрать файл
            </button>
          </div>
        )}
        {!fullscreen && !mini && needsReopen && (
          <div className="notice">
            <span>Плеер закрыт.</span>
            <button
              className="primary"
              onClick={() =>
                media && isUrl(media) ? run(() => invoke("open_url", { url: media })) : handleOpenFile()
              }
            >
              Открыть снова
            </button>
          </div>
        )}

        {!fullscreen && !mini && browsing !== null && (
          <div className="browser-bar">
            {(browsing === "site" || webCinema) && (
              <>
                <button className="ghost icon-only" onClick={() => setBrowsing("pick")}
                  title="Все площадки" aria-label="Все площадки">
                  <Icon name="grid" size={18} />
                </button>
                <button
                  className="ghost icon-only"
                  onClick={() => invoke("browser_back", { personal: !!webCinema }).catch(() => {})}
                  title="Назад"
                  aria-label="Назад"
                >
                  <Icon name="back" size={18} />
                </button>
              </>
            )}
            {webCinema ? (
              <CinemaBar key={webCinema.url} site={webCinema.site} url={webCinema.url} playback={playback} isHost={isHost}
                viewers={cinemaViewers.length}
                confirmed={cinemaViewers.filter((member) => loadedBy.get(member.id) === media).length}
              />
            ) : browsing === "site" ? (
              <>
                <div className="site-chips" role="tablist" aria-label="Площадки">
                  {SITES.map((site) => (
                    <button
                      key={site.id}
                      role="tab"
                      aria-selected={siteOf(browserUrl) === site.id}
                      className={siteOf(browserUrl) === site.id ? "site-chip active" : "site-chip"}
                      onClick={() => openSite(site)}
                    >
                      <span className="site-mark" style={{ background: site.color }}>
                        {site.mark}
                      </span>
                      {site.title}
                    </button>
                  ))}
                </div>
                <span className="browser-hint">
                  {browseNote ??
                    (pageVideo
                      ? pageVideoTitle
                        ? `Включим: «${pageVideoTitle}»`
                        : ""
                      : siteOf(browserUrl) === "yandex" && /\/video\/preview/.test(browserUrl ?? "")
                        ? "Не нашёл, с какого сайта это видео: у Яндекса оно может быть только в его плеере"
                        : "Открой видео — и его можно включить в зале")}
                </span>
                {isHost && (
                  <button className="ghost" disabled={!pageVideo} onClick={suggestFromBrowser}>
                    В список
                  </button>
                )}
                <button className="go" disabled={!pageVideo} onClick={watchFromBrowser}>
                  {isHost ? "Смотреть в зале" : "Предложить"}
                </button>
              </>
            ) : (
              <span className="browser-title">{isHost ? "Выбери площадку для просмотра" : "Где ищем, что посмотреть?"}</span>
            )}
            <button
              className="ghost icon-only"
              onClick={closeBrowser}
              title="Закрыть обзор"
              aria-label="Закрыть обзор"
            >
              <Icon name="close" size={18} />
            </button>
          </div>
        )}

        <div className="video" ref={videoRef}>
          {IS_ANDROID && <ReactionsLayer inline />}
          {browsing === "site" || webCinema ? (
            <div className="video-placeholder">Открываю сайт…</div>
          ) : browsing === "pick" ? (
            <SitePicker onPick={openSite} onCinema={setBrowsing} />
          ) : screenShare && !sharing ? (
            <>
              <video ref={screenRef} className="screen-share" autoPlay playsInline muted />
              <span className="screen-badge">
                <Icon name="cast" size={14} />
                Экран показывает{" "}
                {members.find((m) => String(m.id) === screenShare.identity)?.name ?? "кто-то"}
              </span>
            </>
          ) : sharing ? (
            <div className="video-placeholder">
              <p>Ты показываешь экран — друзья видят его вместо плеера.</p>
              <button className="quiet" onClick={toggleScreenShare}>
                Остановить показ
              </button>
            </div>
          ) : watching ? (
            <div className="video-placeholder">Подключаюсь к показу…</div>
          ) : lounge ? (
            stagePeople(false)
          ) : cover && media ? (
            <CoverView cover={cover} paused={info?.paused ?? true} />
          ) : IS_ANDROID && media && player.running && info?.duration != null ? null : (
          <div className="video-placeholder">
            {media
              ? player.running
                ? "Загружаю видео…"
                : `Сейчас смотрят «${mediaTitle(media)}»`
              : isHost
                ? "Нажми «Обзор» или вставь ссылку сверху — видео начнётся у всех одновременно"
                : `Ждём, пока ${hostName ?? "ведущий"} выберет, что смотрим. А пока можно предложить своё через «Обзор»`}
          </div>
          )}
        </div>

        {sharingNow && !fullscreen && !mini && stagePeople(true)}
        {!mini && !setup && !sharingNow && !lounge && !webCinema && !webRoom && browsing !== "pick" && (
        <PlayerControls
          onHover={(over) => (overControlsRef.current = over)}
          info={info}
          canControl={isHost && player.running && player.loaded === media}
          controlHint={isHost ? "Сначала открой видео" : `Пульт у ${hostName ?? "другого"}`}
          title={nowTitle}
          status={playbackStatus(playback, isHost, hostName)}
          scrub={scrub}
          onScrub={setScrub}
          tracks={tracks}
          quality={quality}
          qualityEnabled={media !== null && isUrl(media)}
          onQuality={changeQuality}
          onError={(err) => setError(err)}
          fullscreen={fullscreen}
          onFullscreen={() => applyFullscreen(!fullscreen)}
          onMini={
            IS_ANDROID
              ? () => invoke("mobile_pip").catch(() => {})
              : () => applyMini(true)
          }
          onReact={(emoji) => run(() => send({ type: "react", emoji }))}
          canShareSubtitles={isHost && media !== null}
          lordfilm={lordfilmCatalog}
          canPickLordfilm={isHost && !!lordfilmCatalog}
          onLordfilm={(part, season, episode) => {
            if (!media) return;
            run(() => invoke("open_url", { url: lordfilmMediaUrl(media, part, season, episode) }));
          }}
        />
        )}
        {centerDock && dock}
        {siteCheck && !chatOpen && (
          <p className="error stage-error" role="alert">
            {siteCheck}
          </p>
        )}
        {error && !chatOpen && (
          <p className="error stage-error" onClick={() => setError(null)} title="Скрыть">
            {error}
          </p>
        )}
      </section>

      {chatOpen && (
        <aside className="side" onKeyDown={(e) => {
          if (e.key !== "Escape" || e.defaultPrevented || capture || memberMenu || emojiOpen || stickersOpen) return;
          if (voiceSettings) { e.stopPropagation(); closeSettings(); }
          else if (lounge && !isTv()) { e.stopPropagation(); closeChat(); }
        }}>
          <div className="hall">
            <h2>В зале</h2>
            <ul onScroll={() => setMemberMenu(null)}>
              {members.map((m) => {
                const speaking = speakers.has(String(m.id));
                // По любому — меню: у себя статус и аватарка, у других громкость,
                // а у кого пульт — ещё и управление.
                const manageable = true;
                return (
                  <li
                    key={m.id}
                    className={[manageable && "clickable", memberMenu?.id === m.id && "open"]
                      .filter(Boolean)
                      .join(" ")}
                    role={manageable ? "button" : undefined}
                    tabIndex={manageable ? 0 : undefined}
                    title={
                      m.id === me
                        ? "Статус и аватарка"
                        : isHost
                          ? "Громкость, передать пульт или исключить"
                          : "Громкость этого человека — только у тебя"
                    }
                    aria-haspopup={manageable ? "menu" : undefined}
                    aria-expanded={manageable ? memberMenu?.id === m.id : undefined}
                    onClick={manageable ? (e) => toggleMemberMenu(m, e.currentTarget) : undefined}
                    onKeyDown={
                      manageable
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              toggleMemberMenu(m, e.currentTarget);
                            }
                          }
                        : undefined
                    }
                  >
                    <SeatBadge member={m} speaking={speaking} offline={!m.online} />
                    <span className="seat-name">
                      <span>
                        {m.name}
                        {m.id === me && <span className="muted"> (ты)</span>}
                      </span>
                      {!m.online ? (
                        <span className="seat-role">переподключается…</span>
                      ) : (
                        (m.id === host || m.status) && (
                          <span className="seat-role">
                            {[m.id === host && "держит пульт", m.status].filter(Boolean).join(" · ")}
                          </span>
                        )
                      )}
                    </span>
                    {(m.deaf || (m.in_voice && !m.mic)) && (
                      <span className="seat-icons">
                        {m.in_voice && !m.mic && !m.deaf && (
                          <span title="Микрофон выключен">
                            <Icon name="mic-off" size={15} />
                          </span>
                        )}
                        {m.deaf && (
                          <span title="Выключил звук">
                            <Icon name="headphones-off" size={15} />
                          </span>
                        )}
                      </span>
                    )}
                    {manageable && (
                      <span className="seat-more" aria-hidden="true">
                        <Icon name="more" />
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>

          {voiceSettings ? (
            <div className="voice-settings" ref={settingsPane}>
              <div className="settings-title">
                <h2>Настройки</h2>
                <button className="icon" aria-label="Закрыть настройки" title="Закрыть настройки"
                  onClick={closeSettings}><Icon name="close" size={18} /></button>
                <div className="settings-nav" role="group" aria-label="Раздел настроек">
                  <button aria-pressed={settingsPage === "voice"} onClick={() => setSettingsPage("voice")}>
                    <Icon name="mic" />Голос
                  </button>
                  <button aria-pressed={settingsPage === "app"} onClick={() => { setCapture(null); setSettingsPage("app"); }}>
                    <Icon name="settings" />Приложение
                  </button>
                </div>
              </div>
              {settingsPage === "voice" ? <>
                {micControls}

                {voiceMode === "open" && !IS_ANDROID && (
                  <label className="setting">
                    <span className="setting-label">Активация голосом</span>
                    <select value={threshold} onChange={(e) => {
                      setThreshold(Number(e.target.value)); save("micThreshold", e.target.value);
                    }}>
                      <option value="0">Всегда включён</option>
                      <option value="-55">Тихая речь (−55 дБ)</option>
                      <option value="-45">Обычная речь (−45 дБ)</option>
                      <option value="-35">Громкая речь (−35 дБ)</option>
                    </select>
                  </label>
                )}
                <label className="setting">
                  <span className="setting-label">Шумоподавление</span>
                  <select
                    value={noise}
                    onChange={(e) => {
                      const mode = e.target.value === "standard" ? "standard" : "strong";
                      setNoise(mode);
                      save("noise", mode);
                    }}
                  >
                    <option value="strong">Сильное (RNNoise)</option>
                    <option value="standard">Обычное</option>
                  </select>
                </label>

                <label className="setting">
                  <span className="setting-label">Устройство ввода</span>
                  <select value={micDevice} onChange={(e) => changeMic(e.target.value)}>
                    <option value="">Как в системе</option>
                    {mics
                      .filter((d) => d.deviceId && d.deviceId !== "default")
                      .map((d) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label || "Микрофон"}
                        </option>
                      ))}
                  </select>
                </label>

                {outputs.length > 0 && (
                  <label className="setting">
                    <span className="setting-label">Вывод звука</span>
                    <select value={outputId} disabled={voiceStatus !== "connected"}
                      onChange={(e) => setOutputId(e.target.value)}>
                      <option value="">Как в системе</option>
                      {outputs.filter((d) => d.deviceId && d.deviceId !== "default").map((d, i) => (
                        <option key={d.deviceId} value={d.deviceId}>{d.label || `Устройство ${i + 1}`}</option>
                      ))}
                    </select>
                  </label>
                )}
                {members.some((m) => m.id !== me) && (
                  <div className="setting">
                    <span className="setting-label">Громкость друзей</span>
                    {members
                      .filter((m) => m.id !== me)
                      .map((m) => (
                        <label key={m.id} className="volume-row">
                          <span className="seat-name">{m.name}</span>
                          <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={volumes[m.name] ?? 1}
                            onChange={(e) => changeVolume(m.name, Number(e.target.value))}
                            aria-label={`Громкость ${m.name}`}
                          />
                          <span className="pct">{Math.round((volumes[m.name] ?? 1) * 100)}%</span>
                        </label>
                      ))}
                  </div>
                )}

              </> : <>
                {!IS_ANDROID && (
                  <label className="setting">
                    <span className="setting-label">Качество следующей демонстрации</span>
                    <select value={shareMode} onChange={(e) => {
                      setShareMode(e.target.value as ShareMode); save("shareMode", e.target.value);
                    }}>
                      {Object.entries(SHARE_MODES).map(([id, mode]) => (
                        <option key={id} value={id}>{mode.label} · {mode.bitrate / 1e6} Мбит/с</option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="setting-check">
                  <input type="checkbox" checked={rememberChat} onChange={(e) => {
                    setRememberChat(e.target.checked);
                    save("rememberChat", e.target.checked ? "1" : "0");
                    if (!e.target.checked) clearRoomHistory();
                  }} />
                  <span>Сохранять общий чат на устройстве
                    <small>До 200 сообщений за 7 дней. При отключении история удалится.</small>
                  </span>
                </label>
                <div className="setting">
                  <span className="setting-label">Тема</span>
                  <ThemePicker />
                </div>
                <AppVersion />
                <label className="setting-check">
                  <input
                    type="checkbox"
                    checked={sounds}
                    onChange={(e) => {
                      setSounds(e.target.checked);
                      setSoundsEnabled(e.target.checked);
                      if (e.target.checked) sound.join();
                    }}
                  />
                  Звуки микрофона, входа, выхода и упоминаний
                </label>
                {!IS_ANDROID && (
                <label className="setting-check">
                  <input
                    type="checkbox"
                    checked={closeToTray}
                    onChange={(e) => {
                      setCloseToTray(e.target.checked);
                      save("closeToTray", e.target.checked ? "1" : "0");
                    }}
                  />
                  Сворачивать в трей при закрытии окна
                </label>
                )}
                <DpiSettings />
                {!IS_ANDROID && (
                  <div className="setting">
                    <span className="setting-label">Если что-то не работает</span>
                    <LogsButton />
                  </div>
                )}

              </>}
              <button className="primary" onClick={closeSettings}>
                Готово
              </button>
            </div>
          ) : (
            <>
            {lounge && (
              <div className="thread-heading">
                {recipientMember ? <SeatBadge member={recipientMember} small /> : <Icon name="chat" size={18} />}
                <h2>{recipient === null ? "Общий чат" : recipientMember?.name ?? "Собеседник вышел"}</h2>
                <button className="icon" aria-label="Закрыть чат" title="Закрыть чат"
                  onClick={closeChat}><Icon name="close" size={18} /></button>
              </div>
            )}
            <div className="thread-switch">
              {lounge && <button className="icon back-chat" onClick={closeChat} aria-label="Вернуться к разговору" title="Вернуться к разговору">
                <Icon name="back" size={18} />
              </button>}
              <select aria-label="Выбрать переписку" value={recipient ?? ""}
                onChange={(e) => openThread(e.target.value === "" ? null : Number(e.target.value))}>
                <option value="">{threadLabel(null, "Общий чат")}</option>
                {contacts.map((m) => <option key={m.id} value={m.id}>
                  {threadLabel(m.id, `Лично · ${m.name}`)}
                </option>)}
                {recipient !== null && !recipientMember && <option value={recipient}>Собеседник вышел</option>}
              </select>
              {nextUnread !== undefined && (
                <button type="button" className="next-unread" onClick={() => openThread(nextUnread)}
                  aria-label={`Перейти к непрочитанным сообщениям, всего ${totalUnread - activeUnread}`}
                  title="Открыть переписку с новыми сообщениями">
                  <Icon name="chat" size={18} />
                  <b className="unread-count">{countLabel(totalUnread - activeUnread)}</b>
                </button>
              )}
            </div>
            {recipient !== null && <div className="dm-label">
              <span>{unavailable ? "Собеседник недоступен" : "Личное · до выхода из комнаты"}</span>
              <button className="link-button" onClick={() => openThread(null)}>В общий чат</button>
            </div>}
            {recipient === null && !lounge && <div className="side-tabs" role="tablist">
              <button
                role="tab"
                aria-selected={sideTab === "chat"}
                className={sideTab === "chat" ? "active" : ""}
                onClick={() => setSideTab("chat")}
              >
                Чат
              </button>
              <button
                role="tab"
                aria-selected={sideTab === "suggest"}
                className={sideTab === "suggest" ? "active" : ""}
                onClick={() => setSideTab("suggest")}
              >
                Что посмотреть
                {suggestions.length > 0 && <span className="count">{suggestions.length}</span>}
              </button>
              <button
                role="tab"
                aria-selected={sideTab === "history"}
                className={sideTab === "history" ? "active" : ""}
                onClick={() => setSideTab("history")}
              >
                История
              </button>
            </div>}
            {setup && sideTab !== "chat" ? (<div className="chat-empty">Готовлю кинозал…</div>) : recipient === null && sideTab === "history" ? (
              <HistoryPanel
                list={history}
                isHost={isHost}
                current={playback?.media ?? null}
                onPlay={(h) => run(() => invoke("open_url", { url: h.media }))}
                onSuggest={(h) =>
                  run(async () => {
                    await send({ type: "suggest", media: h.media });
                    setSideTab("suggest");
                  })
                }
                onClear={() => {
                  if (!joinedRoom) return;
                  saveHistory(joinedRoom, []);
                  setHistory([]);
                }}
              />
            ) : recipient === null && sideTab === "suggest" ? (
              <SuggestionsPanel
                list={spin ? spin.list : suggestions}
                me={me}
                isHost={isHost}
                highlight={spinIndex}
                spinning={spin !== null}
                done={spinDone}
                onPlay={(x) => run(() => invoke("open_url", { url: x.media }))}
                onRemove={(x) => run(() => send({ type: "remove_suggestion", id: x.id }))}
                onSpin={() =>
                  run(() =>
                    send({ type: "spin" }),
                  )
                }
                pending={roulettePending}
                canCancel={
                  roulettePending !== null &&
                  (isHost || roulettePending.by === members.find((m) => m.id === me)?.name)
                }
                onCancel={() => run(() => send({ type: "cancel_roulette" }))}
                autoNext={autoNext}
                onAutoNext={(on) => {
                  setAutoNext(on);
                  save("autoNext", on ? "1" : "0");
                }}
                wheel={
                  <RouletteWheel
                    list={spin ? spin.list : suggestions}
                    winner={spin ? spin.winner : null}
                    title={mediaTitle}
                  />
                }
                admin={
                  adminOpen ? (
                    <AdminPanel
                      list={suggestions}
                      weights={weights}
                      onChange={(id, percent) =>
                        setWeights((m) => {
                          const next = new Map(m);
                          if (percent === null) next.delete(id);
                          else next.set(id, percent);
                          return next;
                        })
                      }
                      onReset={() => setWeights(new Map())}
                      panelKey={panelKey}
                      onKey={(k) => {
                        setPanelKey(k);
                        save("panelKey", k);
                      }}
                      onClose={() => setAdminOpen(false)}
                      onSpinNow={() =>
                        send({
                          type: "spin",
                          now: true,
                          weights: spinWeights(suggestions, weights),
                          key: panelKey || null,
                        }).catch(() => {})
                      }
                    />
                  ) : null
                }
              />
            ) : (
            <ChatTimeline
              key={recipient ?? "room"}
              lines={thread}
              unread={activeUnread}
              onRead={() => dispatchThread({ type: "read", peer: recipient })}
              empty={!unavailable && !alone && (
                <div className="chat-empty">
                  <Icon name="chat" size={24} />
                  <span>{recipient === null ? "Напиши первое сообщение" : "Начни личный разговор"}</span>
                </div>
              )}
            >
              {(l) =>
                l.kind === "system" ? (
                  <div key={l.key} data-key={l.key} className="event">
                    <Icon name={EVENT_ICONS[l.icon]} size={12} />
                    <span>{l.media ? l.text.replace("{title}", mediaTitle(l.media)) : l.text}</span>
                  </div>
                ) : (
                  <div
                    key={l.key}
                    data-key={l.key}
                    className={["message", l.mine && "mine", l.mention && "mention"]
                      .filter(Boolean)
                      .join(" ")}
                  >
                    <span className="author">
                      {!l.mine && <SeatBadge member={membersByName.get(l.name) ?? { name: l.name }} small />}
                      {l.name}
                      <time className="message-time">{new Date(l.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</time>
                    </span>
                    {l.reply && (
                      <span className="reply-quote">
                        <strong>{l.reply.name}</strong>
                        <span>{l.reply.text}</span>
                      </span>
                    )}
                    {(() => {
                      const sticker = stickerFromMessage(l.text);
                      return sticker ? (
                        <StickerArt sticker={sticker} size={112} />
                      ) : (
                        <RichText text={l.text} />
                      );
                    })()}
                    <button
                      type="button"
                      className="reply-button"
                      onClick={() => startReply(l)}
                      title="Ответить"
                      aria-label="Ответить"
                    >
                      <Icon name="reply" size={14} />
                    </button>
                  </div>
                )
              }
            </ChatTimeline>
            )}
            </>
          )}

          {siteCheck && (
            <p className="error side-error" role="alert">
              {siteCheck}
            </p>
          )}
          {error && (
            <p className="error side-error" onClick={() => setError(null)} title="Скрыть">
              {error}
            </p>
          )}
          {!voiceSettings && (
            <form className="composer" onSubmit={handleSend}>
              {emojiOpen && (
                <div className="emoji-picker" role="dialog" aria-label="Смайлики">
                  <div className="emoji-grid">
                    {(emojiGroup === -1 ? recent : EMOJI_GROUPS[emojiGroup].list).map((e) => (
                      <button key={e} type="button" onClick={() => insertEmoji(e)} title={e}>
                        <EmojiGlyph emoji={e} />
                      </button>
                    ))}
                  </div>
                  <div className="emoji-tabs" role="tablist">
                    {recent.length > 0 && (
                      <button
                        type="button"
                        role="tab"
                        className={emojiGroup === -1 ? "active" : ""}
                        onClick={() => setEmojiGroup(-1)}
                        title="Недавние"
                      >
                        🕘
                      </button>
                    )}
                    {EMOJI_GROUPS.map((g, i) => (
                      <button
                        key={g.title}
                        type="button"
                        role="tab"
                        className={emojiGroup === i ? "active" : ""}
                        onClick={() => setEmojiGroup(i)}
                        title={g.title}
                      >
                        <EmojiGlyph emoji={g.icon} />
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {stickersOpen && (
                <div className="emoji-picker sticker-picker" role="dialog" aria-label="Стикеры">
                  {STICKERS.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      title={st.title}
                      onClick={() => {
                        setStickersOpen(false);
                        run(() => sendText(stickerMessage(st.id)));
                      }}
                    >
                      <StickerArt sticker={st} size={64} />
                    </button>
                  ))}
                </div>
              )}
              {recipient === null && typing.size > 0 && (
                <div className="typing-line" aria-live="polite">
                  <span className="typing-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  {(() => {
                    const names = [...typing.keys()]
                      .map((id) => members.find((m) => m.id === id)?.name)
                      .filter(Boolean) as string[];
                    if (names.length === 1) return `${names[0]} печатает…`;
                    if (names.length === 2) return `${names[0]} и ${names[1]} печатают…`;
                    return "Несколько человек печатают…";
                  })()}
                </div>
              )}
              {replyTo && (
                <div className="reply-bar">
                  <Icon name="reply" size={14} />
                  <span className="reply-bar-text">
                    Ответ <strong>{replyTo.name}</strong>: {replyTo.text}
                  </span>
                  <button
                    type="button"
                    className="icon"
                    onClick={() => setReplyTo(null)}
                    aria-label="Не отвечать"
                    title="Не отвечать (Esc)"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              )}
              {mentionOptions.length > 0 && (
                <div className="mention-list" id="mentions" role="listbox" aria-label="Кого упомянуть">
                  {mentionOptions.map((m, i) => (
                    <button
                      key={m.id}
                      id={`mention-${m.id}`}
                      type="button"
                      role="option"
                      aria-selected={i === selectedMention}
                      className={i === selectedMention ? "active" : ""}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => insertMention(m.name)}
                    >
                      <SeatBadge member={m} small />
                      {m.name}
                    </button>
                  ))}
                </div>
              )}
              <div className="composer-row">
                <textarea
                  key={recipient ?? "room"}
                  rows={1}
                  ref={draftRef}
                  value={draft}
                  onChange={(e) => onDraftChange(e.target.value, e.target.selectionStart)}
                  onSelect={(e) => setCaretPosition(e.currentTarget.selectionStart)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    if (e.key === "Escape" && mentionOptions.length) {
                      e.stopPropagation();
                      setMentionIndex(null);
                    } else if (mentionOptions.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                      e.preventDefault();
                      const step = e.key === "ArrowDown" ? 1 : -1;
                      setMentionIndex((selectedMention + step + mentionOptions.length) % mentionOptions.length);
                    } else if (!e.shiftKey && (e.key === "Tab" || e.key === "Enter") && mentionOptions.length) {
                      e.preventDefault();
                      if (!e.repeat) insertMention(mentionOptions[selectedMention].name);
                    } else if (e.key === "Enter" && !e.shiftKey && !IS_ANDROID) {
                      e.preventDefault();
                      if (!e.repeat) e.currentTarget.form?.requestSubmit();
                    } else if (e.key === "Escape" && replyTo) {
                      e.stopPropagation();
                      setReplyTo(null);
                    }
                  }}
                  onFocus={() => setSideTab("chat")}
                  disabled={reconnecting || unavailable}
                  placeholder={unavailable ? "Чат недоступен" : reconnecting ? "Ждём подключения…" : recipient !== null ? `Лично · ${recipientMember?.name ?? "вышел"}` : "Написать всем"}
                  aria-label="Сообщение"
                  aria-controls={mentionOptions.length ? "mentions" : undefined}
                  aria-activedescendant={mentionOptions.length ? `mention-${mentionOptions[selectedMention].id}` : undefined}
                  title={IS_ANDROID ? undefined : "Enter — отправить, Shift+Enter — новая строка"}
                  maxLength={MAX_MESSAGE}
                />
                <button
                  type="button"
                  className={emojiOpen ? "icon active" : "icon"}
                  onClick={() => {
                    setStickersOpen(false);
                    setEmojiOpen((o) => !o);
                  }}
                  aria-label="Смайлики"
                  title="Смайлики"
                >
                  <Icon name="smile" size={18} />
                </button>
                <button
                  type="button"
                  className={stickersOpen ? "icon active" : "icon"}
                  onClick={() => {
                    setEmojiOpen(false);
                    setStickersOpen((o) => !o);
                  }}
                  aria-label="Стикеры"
                  title="Стикеры"
                >
                  <Icon name="sticker" size={18} />
                </button>
                <button
                  type="submit"
                  className="send"
                  disabled={!draft.trim() || reconnecting || unavailable}
                  aria-label="Отправить"
                  title={IS_ANDROID ? "Отправить" : "Отправить (Enter)"}
                >
                  <Icon name="send" size={16} />
                </button>
              </div>
            </form>
          )}

          {!centerDock && dock}
        </aside>
      )}
            {memberMenu &&
              (() => {
                const m = members.find((x) => x.id === memberMenu.id);
                if (m && m.id === me) {
                  return (
                    <ProfileMenu
                      key={m.id}
                      member={m}
                      anchor={memberMenu}
                      status={myStatus}
                      avatar={myAvatar}
                      onChange={changeProfile}
                    />
                  );
                }
                return (
                  m && (
                    <MemberMenu
                      key={m.id}
                      member={m}
                      anchor={memberMenu}
                      isHost={isHost}
                      volume={volumes[m.name] ?? 1}
                      onVolume={(v) => changeVolume(m.name, v)}
                      onClose={() => setMemberMenu(null)}
                      onMessage={m.direct && m.online ? () => { setMemberMenu(null); openThread(m.id); } : undefined}
                      onTransfer={() => handleTransfer(m)}
                      onKick={() => handleKick(m)}
                    />
                  )
                );
              })()}
    </main>
  );
}

/**
 * Секретный пульт админа: шанс каждого предложения в процентах.
 * Пустое поле — «как у всех»: остаток процентов делится поровну между ними.
 */
function AdminPanel({
  list,
  weights,
  onChange,
  onReset,
  onClose,
  panelKey,
  onKey,
  onSpinNow,
}: {
  list: Suggestion[];
  weights: Map<number, number>;
  onChange: (id: number, percent: number | null) => void;
  onReset: () => void;
  onClose: () => void;
  panelKey: string;
  onKey: (key: string) => void;
  onSpinNow: () => void;
}) {
  const fixed = list.filter((x) => weights.has(x.id));
  const fixedSum = fixed.reduce((sum, x) => sum + (weights.get(x.id) ?? 0), 0);
  const free = list.length - fixed.length;
  const share = free > 0 ? Math.max(0, 100 - fixedSum) / free : 0;
  const total = fixedSum + share * free;
  return (
    <div className="admin-panel" role="dialog" aria-label="Пульт админа">
      <div className="admin-head">
        <span>🤫 Пульт админа</span>
        <button className="icon" onClick={onClose} aria-label="Закрыть">
          <Icon name="close" />
        </button>
      </div>
      {list.length === 0 ? (
        <p className="suggestions-empty">Список пуст — подкручивать нечего.</p>
      ) : (
        <>
          {list.map((x) => (
            <label key={x.id} className="admin-row">
              <span className="suggestion-title">{mediaTitle(x.media)}</span>
              <input
                type="number"
                min={0}
                max={100}
                step="any"
                inputMode="decimal"
                placeholder={share.toFixed(share < 10 ? 2 : 1)}
                value={weights.has(x.id) ? String(weights.get(x.id)) : ""}
                onChange={(e) => {
                  const v = e.target.value.replace(",", ".").trim();
                  const n = Number(v);
                  onChange(x.id, v === "" || !Number.isFinite(n) ? null : Math.min(Math.max(n, 0), 100));
                }}
              />
              <span className="pct">%</span>
            </label>
          ))}
          <span className={Math.abs(total - 100) > 0.0001 ? "admin-total warn" : "admin-total"}>
            {Math.abs(total - 100) > 0.0001
              ? `В сумме ${+total.toFixed(4)}% — шансы посчитаются пропорционально.`
              : "В сумме 100%."}
          </span>
        </>
      )}
      <input
        type="password"
        className="admin-key"
        placeholder="Слово"
        value={panelKey}
        onChange={(e) => onKey(e.target.value.trim())}
        autoComplete="off"
        aria-label="Слово"
      />
      <div className="admin-foot">
        <span className="suggestion-by">
          Колесо и тот, кто крутит, об этом не узнают.
        </span>
        <button className="quiet" onClick={onReset}>
          Честно
        </button>
        <button className="quiet" onClick={onSpinNow} disabled={list.length === 0}>
          Крутить сейчас
        </button>
      </div>
    </div>
  );
}

/** Шансы для сервера: у каждого предложения свой вес (проценты). */
function spinWeights(list: Suggestion[], percents: Map<number, number>): Array<[number, number]> {
  const fixed = list.filter((x) => percents.has(x.id));
  if (fixed.length === 0) return [];
  const fixedSum = fixed.reduce((sum, x) => sum + (percents.get(x.id) ?? 0), 0);
  const free = list.length - fixed.length;
  const share = free > 0 ? Math.max(0, 100 - fixedSum) / free : 0;
  return list.map((x) => [x.id, percents.get(x.id) ?? share]);
}

/** Список «Что посмотреть» и рулетка по нему. */
// ---------- Где остановились ----------

const RESUME_KEY = "resume";

function loadResumeMap(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(RESUME_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function loadResume(media: string): number | null {
  const at = loadResumeMap()[media];
  return typeof at === "number" ? at : null;
}

/** `null` — досмотрели, место больше не нужно. Храним последние 50 видео. */
function saveResume(media: string, at: number | null) {
  try {
    const map = loadResumeMap();
    delete map[media];
    if (at !== null) map[media] = Math.round(at);
    const entries = Object.entries(map).slice(-50);
    localStorage.setItem(RESUME_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Не сохранилось — не страшно.
  }
}

// ---------- История просмотров ----------

interface HistoryEntry {
  media: string;
  title: string;
  at: number;
}

const HISTORY_SIZE = 50;

function loadHistory(room: string): HistoryEntry[] {
  try {
    const list = JSON.parse(localStorage.getItem(`history:${room}`) ?? "[]");
    return Array.isArray(list) ? list.filter((h) => h && typeof h.media === "string") : [];
  } catch {
    return [];
  }
}

function saveHistory(room: string, list: HistoryEntry[]) {
  try {
    localStorage.setItem(`history:${room}`, JSON.stringify(list));
  } catch {
    // Нет места или хранилище недоступно — история просто не сохранится.
  }
}

/** «Вчера в 21:40», «Сегодня в 18:05», «3 нояб.». */
function whenWatched(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const diff = Math.round((day.getTime() - new Date(d).setHours(0, 0, 0, 0)) / 86_400_000);
  if (diff === 0) return `Сегодня в ${time}`;
  if (diff === 1) return `Вчера в ${time}`;
  return d.toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
}

function HistoryPanel({
  list,
  isHost,
  current,
  onPlay,
  onSuggest,
  onClear,
}: {
  list: HistoryEntry[];
  isHost: boolean;
  current: string | null;
  onPlay: (h: HistoryEntry) => void;
  onSuggest: (h: HistoryEntry) => void;
  onClear: () => void;
}) {
  if (list.length === 0) {
    return (
      <div className="suggestions">
        <p className="suggestions-empty">
          Здесь появится всё, что смотрели в этой комнате, — чтобы быстро вернуться.
        </p>
      </div>
    );
  }
  return (
    <div className="suggestions">
      <ul>
        {list.map((h) => (
          <li key={h.media} className={h.media === current ? "lit" : ""}>
            <span className="suggestion-text">
              <span className="suggestion-title" title={h.media}>
                {h.title}
              </span>
              <span className="suggestion-by">
                {h.media === current ? "Смотрим сейчас" : whenWatched(h.at)}
              </span>
            </span>
            {h.media !== current &&
              (isHost ? (
                <button className="icon" onClick={() => onPlay(h)} title="Включить снова" aria-label="Включить">
                  <Icon name="play" />
                </button>
              ) : (
                <button className="icon" onClick={() => onSuggest(h)} title="Предложить снова" aria-label="Предложить">
                  <Icon name="film" />
                </button>
              ))}
          </li>
        ))}
      </ul>
      <button className="link-button history-clear" onClick={onClear}>
        Очистить историю
      </button>
    </div>
  );
}

function SuggestionsPanel({
  list,
  me,
  isHost,
  highlight,
  spinning,
  done,
  onPlay,
  onRemove,
  onSpin,
  wheel,
  admin,
  autoNext,
  onAutoNext,
  pending,
  canCancel,
  onCancel,
}: {
  pending: { at: number; by: string } | null;
  canCancel: boolean;
  onCancel: () => void;
  autoNext: boolean;
  onAutoNext: (on: boolean) => void;
  wheel: ReactNode;
  admin: ReactNode;
  list: Suggestion[];
  me: MemberId | null;
  isHost: boolean;
  highlight: number | null;
  spinning: boolean;
  done: boolean;
  onPlay: (s: Suggestion) => void;
  onRemove: (s: Suggestion) => void;
  onSpin: () => void;
}) {
  return (
    <div className="suggestions">
      {admin}
      {isHost && (
        <label className="auto-next" title="Когда видео доиграет, включится первое из списка">
          <input type="checkbox" checked={autoNext} onChange={(e) => onAutoNext(e.target.checked)} />
          Доиграло — включать следующее из списка
        </label>
      )}
      {list.length > 0 && wheel}
      {list.length === 0 ? (
        <p className="suggestions-empty">
          Пока пусто. Вставь ссылку в поле сверху и нажми «{isHost ? "В список" : "Предложить"}» —
          а тот, у кого пульт, включит. Рулетку может запустить любой.
        </p>
      ) : (
        <ul>
          {list.map((x, i) => (
            <li
              key={x.id}
              className={[
                highlight === i && "lit",
                highlight === i && done && "winner",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <span className="suggestion-text">
                <span className="suggestion-title" title={x.media}>
                  {mediaTitle(x.media)}
                </span>
                <span className="suggestion-by">предложил(а) {x.name}</span>
              </span>
              {isHost && (
                <button
                  className="icon"
                  onClick={() => onPlay(x)}
                  disabled={spinning}
                  title="Включить сейчас"
                  aria-label="Включить"
                >
                  <Icon name="play" />
                </button>
              )}
              {(isHost || x.by === me) && (
                <button
                  className="icon"
                  onClick={() => onRemove(x)}
                  disabled={spinning}
                  title="Убрать из списка"
                  aria-label="Убрать"
                >
                  <Icon name="close" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {pending && !spinning ? (
        <RouletteTimer pending={pending} canCancel={canCancel} onCancel={onCancel} />
      ) : (
        list.length > 0 && (
          <button
            className="primary roulette"
            onClick={onSpin}
            disabled={spinning}
            title="Закрутится через минуту — все успеют добавить своё"
          >
            <Icon name="dice" size={18} />
            {spinning ? "Крутится…" : "Запустить рулетку"}
          </button>
        )
      )}
    </div>
  );
}

/** Отсчёт до кручения рулетки. */
function RouletteTimer({
  pending,
  canCancel,
  onCancel,
}: {
  pending: { at: number; by: string };
  canCancel: boolean;
  onCancel: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.ceil((pending.at - now) / 1000));
  const progress = Math.min(1, Math.max(0, 1 - (pending.at - now) / 60_000));
  return (
    <div className="roulette-timer">
      <div className="roulette-timer-row">
        <Icon name="dice" size={18} />
        <span>
          Рулетка через <strong>{formatTime(left)}</strong>
          <span className="roulette-timer-by"> · запустил(а) {pending.by}</span>
        </span>
        {canCancel && (
          <button className="link-button" onClick={onCancel}>
            Отменить
          </button>
        )}
      </div>
      <div className="roulette-timer-bar">
        <span style={{ width: `${progress * 100}%` }} />
      </div>
    </div>
  );
}

/** Где открыть меню участника: строка, по которой кликнули. */
type MenuAnchor = { id: MemberId; top: number; bottom: number; left: number; width: number };

/**
 * Меню участника для ведущего: передать управление или выгнать из зала.
 * Действие подтверждается тут же, вторым нажатием, без системных окон.
 */
/** Похоже на плейлист или сезон: YouTube `list=`, VK и Rutube — плейлисты. */
function looksLikePlaylist(link: string): boolean {
  try {
    const u = new URL(link);
    const host = u.hostname.replace(/^www\.|^m\./, "");
    const list = u.searchParams.get("list");
    // Миксы YouTube (RD…) бесконечные — это не сезон.
    if ((host === "youtube.com" || host === "youtu.be") && list && !list.startsWith("RD")) return true;
    if (host.endsWith("vkvideo.ru") || host.endsWith("vk.com")) {
      return /\/playlist\//.test(u.pathname) || /playlist/.test(u.searchParams.get("section") ?? "");
    }
    if (host.endsWith("rutube.ru")) return /^\/plst\//.test(u.pathname);
    return false;
  } catch {
    return false;
  }
}

/** Кружок участника: аватарка-эмодзи, свой цвет или буква на цветном круге. */
function SeatBadge({
  member,
  small = false,
  speaking = false,
  offline = false,
}: {
  member: { name: string; avatar?: string | null };
  small?: boolean;
  speaking?: boolean;
  offline?: boolean;
}) {
  const avatar = member.avatar ?? "";
  const emoji = avatar.startsWith("emoji:") ? avatar.slice(6) : null;
  const color = avatar.startsWith("color:") ? Number(avatar.slice(6)) : NaN;
  const customColor = Number.isInteger(color) && SEAT_COLORS[color];
  const automatic = !emoji && !customColor;
  const style: CSSProperties = automatic
    ? { "--tint": avatarTint(member.name) } as CSSProperties
    : { background: customColor || "var(--raised-2)" };
  return (
    <span
      aria-hidden="true"
      className={["seat", automatic && "automatic", small && "small", speaking && "speaking", offline && "offline", emoji && "emoji"]
        .filter(Boolean)
        .join(" ")}
      style={style}
      title={speaking ? "Говорит" : undefined}
    >
      {emoji ? <EmojiGlyph emoji={emoji} /> : <span>{initial(member.name)}</span>}
    </span>
  );
}

/** Готовые статусы — одним кликом. */
const STATUSES = ["Отошёл", "Смотрю краем глаза", "Ем", "В телефоне", "Засыпаю"];
/** Аватарки-эмодзи — из объёмных смайликов. */
const AVATAR_EMOJI = ["🍿", "😎", "🤡", "👻", "💀", "🗿", "🥶", "🤪", "😴", "🫡", "🤯", "🥳", "🔥", "👀", "💩", "🎬"];

/** Своё меню: статус и аватарка (видят все в зале). */
function ProfileMenu({
  member,
  anchor,
  status,
  avatar,
  onChange,
}: {
  member: Member;
  anchor: MenuAnchor;
  status: string | null;
  avatar: string | null;
  onChange: (status: string | null, avatar: string | null) => void;
}) {
  const [custom, setCustom] = useState(
    status && !STATUSES.includes(status) ? status : "",
  );
  const below = window.innerHeight - anchor.bottom > 380;
  const style: CSSProperties = {
    left: anchor.left,
    width: Math.max(anchor.width, 280),
    ...(below ? { top: anchor.bottom + 6 } : { bottom: Math.min(window.innerHeight - anchor.top + 6, Math.max(8, window.innerHeight - 390)) }),
  };
  return (
    <div className="member-menu profile-menu" role="menu" style={style}>
      <div className="member-menu-head">
        <SeatBadge member={{ name: member.name, avatar }} small />
        <span className="member-menu-name">{member.name}</span>
      </div>
      <span className="profile-label">Статус</span>
      <div className="status-chips">
        <button autoFocus className={status === null ? "status-chip active" : "status-chip"} onClick={() => onChange(null, avatar)}>
          Без статуса
        </button>
        {STATUSES.map((s) => (
          <button
            key={s}
            className={status === s ? "status-chip active" : "status-chip"}
            onClick={() => onChange(s, avatar)}
          >
            {s}
          </button>
        ))}
      </div>
      <form
        className="status-custom"
        onSubmit={(e) => {
          e.preventDefault();
          onChange(custom.trim() || null, avatar);
        }}
      >
        <input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          maxLength={40}
          placeholder="Свой статус"
          aria-label="Свой статус"
        />
        <button type="submit" className="ghost" disabled={!custom.trim()}>
          Ок
        </button>
      </form>
      <span className="profile-label">Аватарка</span>
      <div className="avatar-grid">
        <button
          className={avatar === null ? "avatar-choice active" : "avatar-choice"}
          onClick={() => onChange(status, null)}
          title="Автоматически"
        >
          <SeatBadge member={{ name: member.name }} small />
        </button>
        {SEAT_COLORS.map((_, i) => (
          <button
            key={`c${i}`}
            className={avatar === `color:${i}` ? "avatar-choice active" : "avatar-choice"}
            onClick={() => onChange(status, `color:${i}`)}
            title={`Цвет ${i + 1}`}
          >
            <SeatBadge member={{ name: member.name, avatar: `color:${i}` }} small />
          </button>
        ))}
        {AVATAR_EMOJI.map((e) => (
          <button
            key={e}
            className={avatar === `emoji:${e}` ? "avatar-choice active" : "avatar-choice"}
            onClick={() => onChange(status, `emoji:${e}`)}
            title={e}
          >
            <SeatBadge member={{ name: member.name, avatar: `emoji:${e}` }} small />
          </button>
        ))}
      </div>
    </div>
  );
}

function MemberMenu({
  member,
  anchor,
  isHost,
  volume,
  onVolume,
  onClose,
  onMessage,
  onTransfer,
  onKick,
}: {
  member: Member;
  anchor: MenuAnchor;
  isHost: boolean;
  /** Громкость этого человека у меня, 0…1. */
  volume: number;
  onVolume: (value: number) => void;
  onClose: () => void;
  onTransfer: () => void;
  onMessage?: () => void;
  onKick: () => void;
}) {
  const [confirm, setConfirm] = useState<"transfer" | "kick" | null>(null);
  // Громкость до «Выключить звук» — чтобы вернуть как было.
  const [beforeMute, setBeforeMute] = useState(volume > 0 ? volume : 1);
  // Под строкой, а если внизу не хватает места — над ней.
  const below = window.innerHeight - anchor.bottom > (isHost ? 260 : 160) + (onMessage ? 40 : 0);
  const style: CSSProperties = {
    left: anchor.left,
    width: Math.max(anchor.width, 240),
    ...(below ? { top: anchor.bottom + 6 } : { bottom: Math.min(window.innerHeight - anchor.top + 6, Math.max(8, window.innerHeight - 390)) }),
  };

  return (
    <div className="member-menu" role="menu" style={style}>
      <div className="member-menu-head">
        <SeatBadge member={member} small />
        <span className="member-menu-name">{member.name}</span>
      </div>

      {confirm === null ? (
        <>
          <div className="member-volume" title="Громкость у каждого своя — другие её не слышат">
            <button
              className="icon"
              onClick={() => {
                if (volume > 0) {
                  setBeforeMute(volume);
                  onVolume(0);
                } else onVolume(beforeMute);
              }}
              title={volume > 0 ? "Выключить его звук у себя" : "Вернуть звук"}
              aria-label={volume > 0 ? "Выключить звук" : "Вернуть звук"}
            >
              <Icon name={volume > 0 ? "volume" : "mute"} size={18} />
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              autoFocus
              style={{ "--progress": `${volume * 100}%` } as CSSProperties}
              onChange={(e) => onVolume(Number(e.target.value))}
              aria-label={`Громкость ${member.name}`}
            />
            <span className="pct">{Math.round(volume * 100)}%</span>
          </div>
          {onMessage && <button role="menuitem" onClick={onMessage}>
            <Icon name="chat" size={18} />Написать лично
          </button>}
          {isHost && (
            <>
              <button role="menuitem" onClick={() => setConfirm("transfer")}>
                <Icon name="crown" />
                Передать пульт
              </button>
              <button role="menuitem" className="danger" onClick={() => setConfirm("kick")}>
                <Icon name="leave" />
                Исключить из комнаты
              </button>
            </>
          )}
        </>
      ) : (
        <div className="member-menu-confirm">
          <p>
            {confirm === "kick"
              ? `Исключить ${member.name} из комнаты? Можно будет войти снова.`
              : `${member.name} будет ставить видео, паузу и перемотку за всех.`}
          </p>
          <div className="member-menu-actions">
            <button className="ghost" onClick={() => setConfirm(null)}>
              Отмена
            </button>
            <button
              className={confirm === "kick" ? "danger-solid" : "lamp"}
              autoFocus
              onClick={() => {
                onClose();
                if (confirm === "kick") onKick();
                else onTransfer();
              }}
            >
              {confirm === "kick" ? "Исключить" : "Передать"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Панель плеера в отдельном прозрачном окне поверх видео (полный экран).
 * Состояние присылает главное окно, а управляет плеером панель напрямую.
 */
export function ControlsOverlay() {
  const [state, setState] = useState<OverlayState | null>(null);
  const [visible, setVisible] = useState(true);
  const [info, setInfo] = useState<PlaybackInfo | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);

  useEffect(() => {
    document.documentElement.classList.add("overlay");
    let active = true;
    const unlisteners: Array<() => void> = [];
    const keep = (u: () => void) => (active ? unlisteners.push(u) : u());
    listen<OverlayState>("overlay-state", (e) => setState(e.payload)).then(keep);
    listen<boolean>("overlay-visible", (e) => setVisible(e.payload)).then(keep);
    emit("overlay-ready").catch(() => {});

    const poll = () =>
      invoke<PlaybackInfo>("player_info")
        .then((i) => active && setInfo(i))
        .catch(() => {});
    poll();
    const timer = setInterval(poll, 400);

    // Клавиши, пока фокус в панели: пауза и перемотка — сами,
    // полный экран и чат — главному окну.
    const onKey = (e: KeyboardEvent) => {
      const key: PlayerKey | null =
        e.key === "Escape"
          ? "exit-fullscreen"
          : e.code === "KeyF"
            ? "fullscreen"
            : e.key === "Tab"
              ? "toggle-chat"
              : null;
      if (key) {
        e.preventDefault();
        emit("overlay-key", key).catch(() => {});
      } else if (e.code === "Space" && (e.target as HTMLElement).tagName !== "BUTTON") {
        e.preventDefault();
        control({ type: "toggle_pause" }).catch(() => {});
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if ((e.target as HTMLElement).tagName === "INPUT") return;
        e.preventDefault();
        control({ type: "seek_by", delta: e.key === "ArrowLeft" ? -5 : 5 }).catch(() => {});
      }
    };
    window.addEventListener("keydown", onKey);

    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("keydown", onKey);
      unlisteners.forEach((u) => u());
    };
  }, []);

  // Панель спряталась — прячем и курсор (в полном экране окно панели
  // накрывает всё видео).
  useEffect(() => {
    document.documentElement.classList.toggle("cursor-hidden", !visible && !state?.mini);
  }, [visible, state?.mini]);

  if (!state) return null;

  return (
    <div
      className={["overlay-panel", state.mini && "mini", !visible && "hidden"]
        .filter(Boolean)
        .join(" ")}
      onDoubleClick={(e) => {
        // Двойной щелчок по картинке (не по кнопкам) — выйти из полного экрана.
        if (!state.mini && !(e.target as HTMLElement).closest(".controls")) {
          emit("overlay-key", "exit-fullscreen").catch(() => {});
        }
      }}
    >
      <PlayerControls
        onHover={(over) => emit("overlay-hover", over).catch(() => {})}
        info={info}
        canControl={state.canControl}
        controlHint={state.controlHint}
        title={state.title}
        status={state.status}
        scrub={scrub}
        onScrub={setScrub}
        tracks={state.tracks}
        quality={state.quality}
        qualityEnabled={state.qualityEnabled}
        onQuality={(value) => {
          invoke("set_quality", { height: value ? Number(value) : null }).catch(() => {});
          emit("overlay-quality", value).catch(() => {});
        }}
        onError={(message) => emit("overlay-error", message).catch(() => {})}
        fullscreen={!state.mini}
        onFullscreen={() => emit("overlay-key", "exit-fullscreen").catch(() => {})}
        mini={state.mini}
        onMini={
          state.mini ? () => emit("overlay-key", "exit-fullscreen").catch(() => {}) : undefined
        }
        onReact={(emoji) => send({ type: "react", emoji }).catch(() => {})}
        canShareSubtitles={state.canShareSubtitles}
        lordfilm={state.lordfilm}
        canPickLordfilm={state.canPickLordfilm}
        onLordfilm={(part, season, episode) => {
          if (!state.media) return;
          emit("overlay-lordfilm", lordfilmMediaUrl(state.media, part, season, episode)).catch(() => {});
        }}
      />
    </div>
  );
}

function LordfilmPicks({
  catalog,
  canPick,
  onPick,
}: {
  catalog: LordfilmCatalog;
  canPick: boolean;
  onPick: (part: string, season: number | null, episode: string | null) => void;
}) {
  const part = catalog.parts.find((item) => item.id === catalog.part) ?? catalog.parts[0];
  if (!part) return null;
  const seasons = part.seasons;
  const season = seasons.find((item) => item.season === catalog.season) ?? seasons[0];
  const showParts = catalog.parts.length > 1;
  const showSeries = seasons.length > 0;
  if (!showParts && !showSeries) return null;

  const firstEpisode = (next: LordfilmSeason | undefined) =>
    next?.episodes.find((item) => item.episode !== "0")?.episode ?? next?.episodes[0]?.episode ?? null;

  return (
    <div className="lordfilm-bar" role="group" aria-label="Выбор части, сезона и серии">
      {showParts && (
        <label className="track-select lordfilm-pick" title={canPick ? "Часть выбирает ведущий" : "Часть выбирает ведущий комнаты"}>
          <span>Часть</span>
          <select
            value={part.id}
            disabled={!canPick}
            onChange={(e) => onPick(e.target.value, null, null)}
          >
            {catalog.parts.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {showSeries && season && (
        <>
          <label className="track-select lordfilm-pick" title={canPick ? "Сезон выбирает ведущий" : "Сезон выбирает ведущий комнаты"}>
            <span>Сезон</span>
            <select
              value={season.season}
              disabled={!canPick}
              onChange={(e) => {
                const next = seasons.find((item) => item.season === Number(e.target.value));
                onPick(part.id, next?.season ?? null, firstEpisode(next));
              }}
            >
              {seasons.map((item) => (
                <option key={item.season} value={item.season}>
                  {item.season}
                </option>
              ))}
            </select>
          </label>
          <label className="track-select lordfilm-pick" title={canPick ? "Серию выбирает ведущий" : "Серию выбирает ведущий комнаты"}>
            <span>Серия</span>
            <select
              value={catalog.episode ?? season.episodes[0]?.episode ?? ""}
              disabled={!canPick}
              onChange={(e) => onPick(part.id, season.season, e.target.value)}
            >
              {season.episodes.map((item) => (
                <option key={item.episode} value={item.episode}>
                  {item.episode}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
    </div>
  );
}

const EVENT_ICONS: Record<EventIcon, IconName> = {
  enter: "enter",
  leave: "leave",
  play: "play",
  pause: "pause",
  seek: "seek",
  media: "film",
  host: "star",
  suggest: "film",
  roulette: "dice",
};

function PlayerControls({
  onHover,
  info,
  canControl,
  controlHint,
  title,
  status,
  scrub,
  onScrub,
  tracks,
  quality,
  qualityEnabled,
  onQuality,
  onError,
  fullscreen,
  onFullscreen,
  mini = false,
  onMini,
  onClose,
  onReact,
  canShareSubtitles = false,
  lordfilm = null,
  canPickLordfilm = false,
  onLordfilm,
}: {
  onHover: (over: boolean) => void;
  info: PlaybackInfo | null;
  canControl: boolean;
  controlHint: string;
  title: string;
  status: string;
  scrub: number | null;
  onScrub: (value: number | null) => void;
  tracks: Track[];
  quality: string;
  qualityEnabled: boolean;
  onQuality: (value: string) => void;
  onError: (message: string) => void;
  fullscreen: boolean;
  onFullscreen: () => void;
  /** Мини-окно: без дорожек и качества, с кнопкой «развернуть». */
  mini?: boolean;
  /** Нет в панели поверх полноэкранного видео. */
  onMini?: () => void;
  /** Закрыть видео у всех (только у ведущего). */
  onClose?: () => void;
  /** Отправить реакцию (нет в мини-окне — там тесно). */
  onReact?: (emoji: string) => void;
  /** Можно раздать субтитры всем (у того, кто держит пульт). */
  canShareSubtitles?: boolean;
  lordfilm?: LordfilmCatalog | null;
  /** Ведущий может сменить часть, сезон и серию. */
  canPickLordfilm?: boolean;
  onLordfilm?: (part: string, season: number | null, episode: string | null) => void;
}) {
  const duration = info?.duration ?? 0;
  const position = scrub ?? info?.position ?? 0;
  const paused = info?.paused ?? true;
  // Пока тянешь ползунок громкости, он слушается только тебя, а не
  // значения, которое приходит из плеера раз в 0,4 секунды.
  const [volumeDrag, setVolumeDrag] = useState<number | null>(null);
  const volumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const volume = volumeDrag ?? info?.volume ?? 100;
  const send = (c: Control) => control(c).catch((err) => onError(String(err)));

  const onVolume = (value: number) => {
    setVolumeDrag(value);
    send({ type: "volume", value });
    save("playerVolume", String(value));
    clearTimeout(volumeTimer.current);
    // Отдаём управление обратно плееру, когда mpv точно применил громкость.
    volumeTimer.current = setTimeout(() => setVolumeDrag(null), 800);
  };

  const [tracksOpen, setTracksOpen] = useState(false);
  const [reactOpen, setReactOpen] = useState(false);
  /** Ссылка на субтитры для всех (`null` — поле не открыто). */
  const [subsLink, setSubsLink] = useState<string | null>(null);
  const shareSubs = (args: { path?: string; url?: string }) =>
    invoke<string>("subtitles_share", args).catch((err) => onError(String(err)));
  const audioTracks = tracks.filter((t) => t.kind === "audio");
  const subTracks = tracks.filter((t) => t.kind === "sub");
  const audioValue = String(audioTracks.find((t) => t.selected)?.id ?? "off");
  const subValue = String(subTracks.find((t) => t.selected)?.id ?? "off");

  const onAudio = (value: string) =>
    send({ type: "set_audio", id: value === "off" ? null : Number(value) });

  const onSubtitle = async (value: string) => {
    if (value === "share-file") {
      const path = await pickSubtitleFile();
      if (path) await shareSubs({ path });
      return;
    }
    if (value === "share-link") {
      setSubsLink("");
      return;
    }
    if (value === "share-off") {
      invoke("subtitles_clear").catch((err) => onError(String(err)));
      return;
    }
    if (value === "file") {
      const path = await pickSubtitleFile();
      if (path) send({ type: "add_subtitle", path });
      return;
    }
    send({ type: "set_subtitle", id: value === "off" ? null : Number(value) });
  };

  const commitScrub = () => {
    if (scrub !== null) {
      send({ type: "seek", position: scrub });
      // Даём mpv перемотаться, чтобы ползунок не прыгнул назад.
      setTimeout(() => onScrub(null), 300);
    }
  };

  const progress = duration ? Math.min(position / duration, 1) * 100 : 0;

  return (
    <div
      className="controls"
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
    >
      <div className="seek-row">
        <span className="time">{formatTime(position)}</span>
        <input
          className="seek"
          type="range"
          min={0}
          max={duration || 1}
          step={0.5}
          value={Math.min(position, duration || 1)}
          style={{ "--progress": `${progress}%` } as CSSProperties}
          disabled={!canControl || !duration}
          title={canControl ? "Перемотка: стрелки ← →" : controlHint}
          aria-label="Перемотка"
          onChange={(e) => onScrub(Number(e.target.value))}
          onPointerUp={commitScrub}
          onKeyUp={commitScrub}
        />
        <span className="time end">{duration ? formatTime(duration) : "–:––"}</span>
      </div>

      <div className="control-row">
        <button
          className="play"
          onClick={() => send({ type: "toggle_pause" })}
          disabled={!canControl}
          title={canControl ? "Пробел" : controlHint}
          aria-label={paused ? "Смотреть" : "Пауза"}
        >
          <Icon name={paused ? "play-solid" : "pause-solid"} size={18} />
        </button>
        {reactOpen && !tracksOpen && onReact && <ReactionPicker onPick={onReact} />}
        {!tracksOpen && !reactOpen && (
          <div className="now">
            <span className="now-title">{title}</span>
            <span className="now-status">{status}</span>
          </div>
        )}

        {onReact && !mini && !tracksOpen && (
          <button
            className={reactOpen ? "tracks-toggle icon-toggle active" : "tracks-toggle icon-toggle"}
            onClick={() => setReactOpen((o) => !o)}
            title={reactOpen ? "Спрятать реакции" : "Реакции — пролетят поверх видео у всех"}
            aria-label="Реакции"
          >
            <Icon name={reactOpen ? "close" : "smile"} size={16} />
          </button>
        )}

        {/* «Звук и субтитры»: дорожки и качество — вместо названия, по кнопке. */}
        <button
          className={tracksOpen ? "tracks-toggle active" : "tracks-toggle"}
          onClick={() => {
            setTracksOpen((o) => !o);
            setReactOpen(false);
            setSubsLink(null);
          }}
          title="Озвучка, субтитры и качество — у каждого свои"
        >
          <Icon name={tracksOpen ? "close" : "sliders"} size={16} />
          {tracksOpen ? "Готово" : IS_ANDROID ? "Качество" : "Звук и субтитры"}
        </button>

        {tracksOpen && subsLink !== null && (
          <form
            className="tracks subs-link"
            onSubmit={async (e) => {
              e.preventDefault();
              const url = subsLink.trim();
              if (!url) return;
              await shareSubs({ url });
              setSubsLink(null);
            }}
          >
            <input
              autoFocus
              value={subsLink}
              onChange={(e) => setSubsLink(e.target.value)}
              placeholder="Прямая ссылка на .srt, .vtt или .ass"
              aria-label="Ссылка на субтитры"
            />
            <button type="submit" className="go" disabled={!subsLink.trim()}>
              Для всех
            </button>
            <button type="button" className="ghost" onClick={() => setSubsLink(null)}>
              Отмена
            </button>
          </form>
        )}
        {tracksOpen && subsLink === null && (
        <div className="tracks">
        {/* На телефоне плеер пока умеет только качество: озвучки и субтитры —
            на компьютере. */}
        {!IS_ANDROID && (
        <label className="track-select" title="Озвучка у каждого своя">
          <span>Озвучка</span>
          <select
            value={audioValue}
            disabled={audioTracks.length === 0}
            onChange={(e) => onAudio(e.target.value)}
          >
            {audioTracks.length === 0 && <option value="off">нет</option>}
            {audioTracks.map((t) => (
              <option key={t.id} value={t.id}>
                {trackLabel(t)}
              </option>
            ))}
          </select>
        </label>
)}
        {!IS_ANDROID && (
        <label className="track-select" title="Субтитры у каждого свои">
          <span>Субтитры</span>
          <select value={subValue} disabled={!info} onChange={(e) => onSubtitle(e.target.value)}>
            <option value="off">нет</option>
            {subTracks.map((t) => (
              <option key={t.id} value={t.id}>
                {trackLabel(t)}
              </option>
            ))}
            <option value="file">Себе: из файла…</option>
            {canShareSubtitles && (
              <>
                <option value="share-file">Для всех: из файла…</option>
                <option value="share-link">Для всех: по ссылке…</option>
                <option value="share-off">Убрать у всех</option>
              </>
            )}
          </select>
        </label>
        )}

        <label
          className="track-select"
          title={
            qualityEnabled
              ? "Качество у каждого своё. Если интернет слабый — выбери пониже"
              : "Качество выбирается только для ссылок"
          }
        >
          <span>Качество</span>
          <select
            value={quality}
            disabled={!qualityEnabled}
            onChange={(e) => onQuality(e.target.value)}
          >
            {QUALITIES.map((q) => (
              <option key={q.value} value={q.value}>
                {q.label}
              </option>
            ))}
          </select>
        </label>

        </div>
        )}

        <label className="volume" title="Громкость фильма у каждого своя">
          <Icon name={volume > 0 ? "volume" : "mute"} size={18} />
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.min(volume, 100)}
            style={{ "--progress": `${Math.min(volume, 100)}%` } as CSSProperties}
            disabled={!info}
            aria-label="Громкость фильма"
            onChange={(e) => onVolume(Number(e.target.value))}
          />
        </label>
        {onClose && (
          <button
            className="ghost icon"
            onClick={onClose}
            title="Закрыть видео у всех"
            aria-label="Закрыть видео"
          >
            <Icon name="close" size={18} />
          </button>
        )}
        {onMini && !fullscreen && (
          <button
            className="ghost icon"
            onClick={onMini}
            title={mini ? "Развернуть окно: Esc" : "Мини-окно поверх всех окон"}
            aria-label={mini ? "Развернуть окно" : "Мини-окно"}
          >
            <Icon name={mini ? "pip-exit" : "pip"} size={20} />
          </button>
        )}
        {/* В правом нижнем углу, на одной линии с краем видео. */}
        <button
          className="ghost icon fullscreen-toggle"
          onClick={onFullscreen}
          title={fullscreen ? "Выйти из полного экрана: Esc" : "На весь экран: F"}
          aria-label={fullscreen ? "Выйти из полного экрана" : "На весь экран"}
        >
          <Icon name={fullscreen ? "exit-fullscreen" : "fullscreen"} size={20} />
        </button>
      </div>
      {!mini && lordfilm && onLordfilm && (
        <LordfilmPicks
          catalog={lordfilm}
          canPick={!!canPickLordfilm}
          onPick={onLordfilm}
        />
      )}
    </div>
  );
}
