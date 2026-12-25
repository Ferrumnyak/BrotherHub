import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { countLabel } from "./chatSession";
import { Icon } from "./Icon";

const PAGE = 50;

type Props<T> = {
  lines: T[];
  unread: number;
  onRead: () => void;
  empty: ReactNode;
  children: (line: T) => ReactNode;
};

/** У каждой открытой переписки свой список. Прокручиваем только его, не всё окно. */
export function ChatTimeline<T extends { key: number; kind: string; mine?: boolean }>({
  lines, unread, onRead, empty, children,
}: Props<T>) {
  const list = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(!document.hidden);
  // Пока читаем историю, начало страницы привязано к сообщению, а не к длине списка.
  const [firstKey, setFirstKey] = useState<number | null>(null);
  const following = firstKey === null;
  const start = following ? Math.max(0, lines.length - PAGE)
    : Math.max(0, lines.findIndex((line) => line.key === firstKey));
  const last = lines[lines.length - 1];
  const previousLast = useRef(last?.key);
  const beforePrepend = useRef<{ element: Element; top: number } | null>(null);

  function toLatest() {
    setFirstKey(null);
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }

  function trackPosition() {
    const el = list.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    if (atBottom && !following) setFirstKey(null);
    else if (!atBottom && following && lines[start]) setFirstKey(lines[start].key);
  }

  function showPrevious() {
    const element = list.current?.querySelector("[data-key]");
    if (element) beforePrepend.current = { element, top: element.getBoundingClientRect().top };
    setFirstKey(lines[Math.max(0, start - PAGE)].key);
  }

  useLayoutEffect(() => {
    const changed = previousLast.current !== last?.key;
    previousLast.current = last?.key;
    const anchor = beforePrepend.current;
    beforePrepend.current = null;
    if (following || (changed && last?.mine)) toLatest();
    else if (anchor && list.current && anchor.element.isConnected) {
      list.current.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top;
    }
  }, [firstKey, last?.key, last?.mine, following]);

  useLayoutEffect(() => {
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    // Учитываем переносы строк в поле ввода и изменение размеров окна.
    const resize = new ResizeObserver(() => following ? toLatest() : trackPosition());
    if (list.current) resize.observe(list.current);
    return () => {
      resize.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [following]);

  useLayoutEffect(() => {
    if (visible && following && unread) onRead();
  }, [visible, following, unread, onRead]);

  return (
    <div className="chat-scroll">
      <div className="lines" ref={list} onScroll={trackPosition} tabIndex={0} aria-label="История переписки">
        {!lines.some((line) => line.kind === "chat") && empty}
        {start > 0 && <button className="link-button" type="button" onClick={showPrevious}>Показать предыдущие</button>}
        {lines.slice(start).map(children)}
      </div>
      {!following && (
        <button type="button" className="to-latest" onClick={toLatest}>
          <Icon name="chevron" size={16} />
          <span aria-live="polite">{unread ? `Новые · ${countLabel(unread)}` : "К последним"}</span>
        </button>
      )}
    </div>
  );
}
