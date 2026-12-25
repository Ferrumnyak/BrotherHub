import { memo, type ReactNode } from "react";
import type { Member, MemberId } from "./protocol";
import { Icon, type IconName } from "./Icon";
import { memberStatus } from "./memberStatus";

// Кривые на входе статичны и не требуют доступа к микрофону.
// В комнате короткая волна появляется по сигналу речи.
const strands = Array.from({ length: 49 }, (_, i) => {
  const t = i / 48;
  const arc = Math.sin(t * Math.PI);
  const d = `M-8 165 C72 ${175 + t * 64} 122 ${72 + t * 235} 212 ${80 + t * 112}
    S314 ${351 - t * 423 + arc * 96} 418 ${159 - arc * 38}
    S538 ${34 + t * 244} 648 150`;
  return <path key={i} d={d} strokeWidth={i % 12 ? 0.8 : 1.4} opacity={i % 12 ? .62 - .35 * arc : .95} />;
});

export const VoicePrint = memo(function VoicePrint() {
  return (
    <svg viewBox="0 0 640 312" className="voice-print" preserveAspectRatio="none" aria-hidden="true">
      {strands}
    </svg>
  );
});

const signal = [3, 5, 10, 7, 4, 12, 21, 13, 7, 18, 30, 18, 9].map((h, i) => (
  <path key={i} opacity={.4 + i * .05} d={`M${2 + i * 5} ${18 - h / 2}v${h}`} />
));

function VoiceSignal() {
  return <svg className="voice-signal" viewBox="0 0 64 36" aria-hidden="true">{signal}</svg>;
}

const statusIcon = {
  offline: "signal", chat: "chat", deaf: "headphones-off", muted: "mic-off", listening: "headphones",
} satisfies Record<string, IconName>;

export function RoomStage({ members, me, speakers, badge, onSelect, emptyAction, compact = false }: {
  members: Member[];
  me: MemberId | null;
  speakers: Set<string>;
  badge: (member: Member, speaking: boolean) => ReactNode;
  onSelect: (member: Member, anchor: HTMLElement) => void;
  emptyAction?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={compact ? "voice-stage compact" : "voice-stage"} role="group" aria-label="Участники комнаты">
      <div className={`voice-people${members.length === 1 ? " solo" : members.length <= 6 ? " group" : ""}`}>
        {members.map((m) => {
          const { state, label } = memberStatus(m, speakers);
          const title = [m.name, m.id === me && "ты", m.status, label].filter(Boolean).join(" · ");
          return (
            <button type="button" className={`voice-person ${state}`} key={m.id}
              onClick={(e) => onSelect(m, e.currentTarget)} title={title}
              aria-label={title} aria-haspopup="menu">
              <span className="person-portrait">
                {!compact && state === "speaking" && <VoiceSignal />}
                {badge(m, state === "speaking")}
                {!compact && state === "speaking" && <VoiceSignal />}
                {!compact && state !== "speaking" && state !== "listening" &&
                  <span className="portrait-state"><Icon name={statusIcon[state]} size={14} /></span>}
              </span>
              <span className="person-info">
                <span className="person-name"><span>{m.name}</span>{m.id === me && <small>ты</small>}</span>
                {m.status && !compact && <span className="person-note">{m.status}</span>}
              </span>
              <span className="person-status">
                {state === "speaking"
                  ? <svg className="talk-wave" viewBox="0 0 42 20" aria-hidden="true">
                      <path d="M1 9v2M5 7v6M9 4v12M13 8v4M17 6v8M21 1v18M25 5v10M29 8v4M33 5v10M37 7v6M41 9v2" />
                    </svg>
                  : <Icon name={statusIcon[state]} size={16} />}
                <span>{label}</span>
              </span>
              {!compact && <Icon name="more" size={16} />}
            </button>
          );
        })}
        {!compact && members.length === 1 && emptyAction}
      </div>
    </div>
  );
}
