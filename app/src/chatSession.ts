import type { ChatReply, MemberId } from "./protocol";

// null — общий чат. Эти данные принадлежат только текущему входу в комнату.
export type Peer = MemberId | null;
export type Draft = { text: string; reply: ChatReply | null };
export const MAX_MESSAGE = 2000;
export const EMPTY_DRAFT: Draft = { text: "", reply: null };
type Thread = { draft: Draft; unread: number };
export type Threads = Map<Peer, Thread>;
type Action =
  | { type: "edit"; peer: Peer; patch: Partial<Draft> }
  | { type: "sent"; peer: Peer; draft: Draft }
  | { type: "incoming" | "read"; peer: Peer }
  | { type: "left"; peer: MemberId }
  | { type: "resume"; members: Set<MemberId> }
  | { type: "reset" };

export function updateThreads(threads: Threads, action: Action): Threads {
  if (action.type === "reset") return new Map();
  if (action.type === "resume") {
    return new Map([...threads].filter(([id]) => id === null || action.members.has(id)));
  }
  const { peer } = action;
  const current = threads.get(peer);
  let draft = current?.draft ?? EMPTY_DRAFT;
  let unread = current?.unread ?? 0;
  switch (action.type) {
    case "edit":
      draft = { ...draft, ...action.patch };
      if (draft.text.length > MAX_MESSAGE) return threads;
      if (!draft.text && !draft.reply) draft = EMPTY_DRAFT;
      break;
    case "sent":
      // Пока шла отправка, пользователь мог уже начать следующее сообщение.
      if (draft !== action.draft) return threads;
      draft = EMPTY_DRAFT;
      break;
    case "incoming":
      unread++;
      break;
    case "read":
      if (!unread) return threads;
      unread = 0;
      break;
    case "left":
      unread = 0;
      draft = EMPTY_DRAFT;
      break;
  }
  const next = new Map(threads);
  if (draft === EMPTY_DRAFT && !unread) next.delete(peer);
  else next.set(peer, { draft, unread });
  return next;
}

export function countLabel(count: number) {
  return count > 99 ? "99+" : String(count);
}
