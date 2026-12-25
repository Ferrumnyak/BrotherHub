import type { ChatReply } from "./protocol";

const KEY = "roomMessages.v1";
const WEEK = 7 * 24 * 60 * 60 * 1000;
const MAX_ROOMS = 8;
export const MAX_LINES = 200;

export type SavedMessage = {
  at: number;
  name: string;
  text: string;
  mine: boolean;
  reply?: ChatReply | null;
};
type History = { room: string; messages: SavedMessage[] }[];

// Только общий чат. Личные сообщения и системные события сюда не попадают.
export function pruneHistory(value: History, now = Date.now()): History {
  const kept: History = [];
  let budget = 500_000;
  for (const { room, messages } of value.slice(0, MAX_ROOMS)) {
    const recent: SavedMessage[] = [];
    for (const m of messages.slice(-MAX_LINES).reverse()) {
      if (!(m.at > now - WEEK && m.at <= now)) continue;
      const size = JSON.stringify(m).length;
      if (size > budget) break;
      budget -= size;
      recent.push(m);
    }
    if (recent.length) kept.push({ room, messages: recent.reverse() });
  }
  return kept;
}

function read(): History {
  try {
    return pruneHistory(JSON.parse(localStorage.getItem(KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export function clearRoomHistory() {
  try { localStorage.removeItem(KEY); } catch { /* Хранилище отключено. */ }
}

export function loadRoomMessages(room: string) {
  const data = read();
  try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* Только в памяти. */ }
  return data.find((r) => r.room === room)?.messages ?? [];
}

export function saveRoomMessage(room: string, message: SavedMessage) {
  const data = read();
  const messages = data.find((r) => r.room === room)?.messages ?? [];
  messages.push(message);
  const next = [{ room, messages }, ...data.filter((r) => r.room !== room)];
  try { localStorage.setItem(KEY, JSON.stringify(pruneHistory(next))); } catch { /* Нет места. */ }
}
