import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  cinemaDefaultHost, cinemaMedia, cinemaRoom, positionAt, shouldSync,
  type Cinema, type Snapshot, type TimedState, type WebVideo,
} from "./cinema";
import type { ClientMsg, PlaybackState } from "./protocol";

interface Binding {
  media: string;
  key: string;
  host: string;
  path: string;
  pick: string;
  duration: number;
  last: TimedState | null;
  held: boolean;
  pendingUntil: number;
}

function safeHostname(raw: string, fallback: string) {
  try {
    return new URL(raw).hostname || fallback;
  } catch {
    return fallback;
  }
}

function send(msg: ClientMsg) {
  return invoke("send", { msg });
}

function follow(key: string, position: number, paused: boolean) {
  return invoke("cinema_follow", { key, position, paused });
}

/** Кнопка явно привязывает конкретный проигрыватель к текущей комнате.
 *  Одно только открытие страницы никогда не меняет общее видео. */
export function CinemaBar({ site, url, isHost, playback, viewers, confirmed }: {
  site: Cinema;
  url: string;
  isHost: boolean;
  playback: PlaybackState | null;
  viewers: number;
  confirmed: number;
}) {
  const [page, setPage] = useState<Snapshot | null>(null);
  const [active, setActive] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [note, setNote] = useState("");
  const binding = useRef<Binding | null>(null);
  const appliedPick = useRef("");
  const host = useRef(isHost);
  host.current = isHost;
  const room = useRef<TimedState | null>(null);
  if (room.current?.playback !== playback) {
    room.current = playback ? { playback, at: performance.now() } : null;
  }
  const shared = cinemaRoom(playback?.media ?? null);
  const video = page?.video;
  const matches = shared?.site.id === site.id
    && shared.host === page?.host
    && new URL(shared.url).pathname === page?.path
    && (!shared.pick || !page?.pick || shared.pick === page.pick);

  useEffect(() => {
    if (isHost || !shared?.pick || shared.site.id !== site.id) return;
    if (page?.host !== shared.host || page?.path !== new URL(shared.url).pathname) return;
    const key = `${shared.url}|${shared.pick}`;
    if (appliedPick.current === key) return;
    appliedPick.current = key;
    invoke("cinema_apply_pick", { pick: shared.pick }).catch(() => {});
  }, [isHost, shared?.site.id, shared?.host, shared?.url, shared?.pick, site.id, page?.host, page?.path]);

  function stop(message: string, clear: boolean) {
    const current = binding.current;
    binding.current = null;
    setActive(false);
    setWaiting(false);
    setNote(message);
    if (!current) return;
    if (clear && host.current && room.current?.playback.media === current.media) {
      send({ type: "clear_media" }).catch(() => setNote("Не удалось закрыть видео в комнате"));
    }
  }

  function start(snapshot: Snapshot, selected: WebVideo) {
    const media = isHost
      ? cinemaMedia(site, snapshot.path, selected.title, snapshot.host, snapshot.pick)
      : playback?.media;
    if (!media || (!isHost && !matches)) return;
    const current: Binding = {
      key: selected.key, media, host: snapshot.host, path: snapshot.path, pick: snapshot.pick ?? "",
      duration: selected.duration, last: null, held: false, pendingUntil: isHost ? performance.now() + 5000 : 0,
    };
    binding.current = current;
    setActive(true);
    setWaiting(false);
    setNote("");
    if (isHost) {
      send({ type: "set_media", media }).catch(() => {
        if (binding.current === current) stop("Не удалось подключиться к комнате", false);
      });
    } else {
      // Уже существующее сообщение комнаты. Оно подтверждает нажатие
      // «Подключиться», а не версию приложения или непрерывность просмотра.
      send({ type: "loaded", media }).catch(() => {});
    }
  }

  useEffect(() => {
    let disposed = false;
    let timer = 0;

    async function read() {
      const snapshot = await invoke<Snapshot | null>("cinema_read").catch(() => null);
      if (disposed) return;
      setPage(snapshot);
      const current = binding.current;
      if (!current) return;
      const player = snapshot?.video;
      const state = room.current;
      const now = performance.now();
      if (!state || state.playback.media !== current.media) {
        if (now < current.pendingUntil) return;
        stop("Синхронизация завершена", false);
        if (player?.key === current.key) await follow(player.key, player.position, true);
        return;
      }
      current.pendingUntil = 0;
      if (snapshot && (snapshot.host !== current.host || snapshot.path !== current.path
          || (current.pick && snapshot.pick && snapshot.pick !== current.pick))) {
        stop("Видео сменилось. Подключи его заново", true);
        return;
      }
      // Рекламный ролик может занять тот же элемент <video> или временно
      // заменить весь iframe. Не сбрасываем комнату и не передаём его время.
      if (!player || player.key !== current.key || Math.abs(current.duration - player.duration) > 3) {
        setWaiting(true);
        if (host.current && !current.held) {
          current.held = true;
          const position = current.last?.playback.position ?? state.playback.position;
          await send({ type: "sync", position, paused: true });
        }
        return;
      }
      if (current.held) {
        current.held = false;
        current.last = null;
      }
      setWaiting(false);
      if (host.current) {
        if (!shouldSync(current.last, player, now)) return;
        const { position, paused } = player;
        await send({ type: "sync", position, paused });
        current.last = { playback: { media: current.media, position, paused }, at: now };
      } else {
        current.last = null;
        const position = Math.min(player.duration, positionAt(state, now));
        const paused = state.playback.paused;
        if (player.paused !== paused || Math.abs(player.position - position) > (paused ? 0.35 : 1.2)) {
          await follow(player.key, position, paused);
        }
      }
    }

    async function poll() {
      try {
        await read();
      } catch {
        if (!disposed) stop("Связь прервалась. Подключись заново", true);
      }
      if (!disposed) timer = window.setTimeout(poll, 400);
    }
    void poll();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      const current = binding.current;
      binding.current = null;
      if (current && host.current && room.current?.playback.media === current.media) {
        send({ type: "clear_media" }).catch(() => {});
      }
    };
  }, []);

  const hostStatus = viewers > 0
    ? `Подтвердили просмотр ${confirmed} из ${viewers}`
    : "Управляй видео на сайте";
  const status = note || (waiting ? "Ждём возвращения фильма"
    : active ? (isHost ? hostStatus : "Синхронно с ведущим")
    : !video ? "Запусти фильм на сайте"
    : !isHost && !matches ? "Личный просмотр" : video.title || "Видео найдено");
  const defaultHost = cinemaDefaultHost(site);
  const activeHost = page?.host || safeHostname(url, defaultHost);
  const label = activeHost === defaultHost ? site.title : activeHost;
  return (
    <>
      <span className="cinema-name" title={activeHost}>
        <span className="site-mark" style={{ background: site.color }}>{site.mark}</span>
        <span className="cinema-name-text">{label}</span>
      </span>
      <span className="browser-hint" title={status}>{status}</span>
      {page?.hasPlayer && (
        <button
          className="ghost"
          onClick={() => {
            const next = !page.playerOnly;
            setPage((prev) => (prev ? { ...prev, playerOnly: next } : prev));
            invoke("cinema_player_only", { enabled: next }).catch(() => {});
          }}
          title={page.playerOnly ? "Показать всю страницу сайта" : "Скрыть лишнее и оставить только плеер"}
        >
          {page.playerOnly ? "Весь сайт" : "Только плеер"}
        </button>
      )}
      {waiting && video && (
        <button className="go" onClick={() => start(page, video)}
          title="Подключить новый плеер, если фильм уже начался">
          {isHost ? "Выбрать это видео" : "Подключить заново"}
        </button>
      )}
      {active ? (
        <button className="ghost" onClick={() => stop("Личный просмотр", true)}>
          {isHost ? "Завершить сеанс" : "Отключиться"}
        </button>
      ) : (isHost || matches) && (
        <button className="go" disabled={!video} onClick={() => video && start(page, video)}
          title={isHost ? "Отправить в комнату название и путь страницы. Синхронизировать паузу и время" : "Следовать за плеером ведущего"}>
          {isHost ? "Смотреть вместе" : "Подключиться"}
        </button>
      )}
      {isHost && active && confirmed < viewers && (
        <span className="cinema-compat">
          У друга «Выбрать файл»? Ему нужна такая же сборка BrotherHub с кинотеатрами.
        </span>
      )}
    </>
  );
}
