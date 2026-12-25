import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";


/** Что из плеера уже есть на компьютере (команда `player_tools`). */
type ToolsStatus = { mpv: boolean; ytdlp: boolean };

/** Ход установки (событие `player-setup` из tools.rs). */
type Progress = { stage: "mpv" | "yt-dlp" | "unpack"; done: number; total: number | null };

type State = "idle" | "ready" | "installing" | "failed";

const STAGE_NAMES: Record<Progress["stage"], string> = {
  mpv: "Скачиваю плеер mpv",
  "yt-dlp": "Скачиваю yt-dlp для видео по ссылкам",
  unpack: "Распаковываю плеер",
};

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0);
}

/** Устанавливаем инструменты только в кинозале. Голос и чат остаются доступны. */
export default function usePlayerSetup(wanted: boolean) {
  const [state, setState] = useState<State>("idle");
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);

  async function prepare() {
    if (busy.current) return;
    busy.current = true;
    setProgress(null);
    setState("installing");
    let unlisten: (() => void) | undefined;
    try {
      const tools = await invoke<ToolsStatus>("player_tools");
      if (!tools.mpv || !tools.ytdlp) {
        unlisten = await listen<Progress>("player-setup", (e) => setProgress(e.payload));
        await invoke("player_setup");
        await invoke("player_ready");
      }
      setState("ready");
    } catch (e) {
      setError(String(e));
      setState("failed");
    } finally {
      unlisten?.();
      busy.current = false;
    }
  }

  useEffect(() => {
    if (wanted && state === "idle") void prepare();
  }, [wanted, state]);

  if (!wanted || state === "ready") return null;
  return (
    <div className="notice setup-compact" role="status">
      {state === "failed" ? (
        <>
          <span>Не удалось подготовить плеер. {error}</span>
          <button className="quiet" onClick={prepare}>Повторить</button>
        </>
      ) : (
        <span>
          {progress ? STAGE_NAMES[progress.stage] : "Готовлю плеер…"}
          {progress && progress.stage !== "unpack" && progress.done > 0 &&
            ` · ${megabytes(progress.done)}${progress.total ? " из " + megabytes(progress.total) : ""} МБ`}
        </span>
      )}
    </div>
  );
}
