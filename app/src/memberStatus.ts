import type { Member } from "./protocol";

// Флаг активности LiveKit может пережить отключение микрофона на пару кадров.
export function memberStatus(member: Member, speakers: Set<string>) {
  if (!member.online) return { state: "offline", label: "Переподключение" } as const;
  if (!member.in_voice) return { state: "chat", label: "Только чат" } as const;
  if (member.deaf) return { state: "deaf", label: "Без звука" } as const;
  if (!member.mic) return { state: "muted", label: "Микрофон выключен" } as const;
  if (speakers.has(String(member.id))) return { state: "speaking", label: "Говорит" } as const;
  return { state: "listening", label: "Слушает" } as const;
}

// Один и тот же цвет в списке, в переписке и до входа. На сервер ничего не отправляем.
const AVATAR_COLORS = [
  "#afbefe", "#f7b19c", "#eac783", "#a9d2fa", "#dfa9ce", "#aebafb",
  "#a6dbb0", "#8ddad0", "#ebaaa9", "#93cbea", "#bcb0ee", "#bcd98a",
];

export function avatarTint(name: string): string {
  let hash = 2166136261;
  for (const char of name.trim().normalize().toLowerCase()) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}
