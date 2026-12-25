export const MAX_PTT_DELAY_MS = 2000;

export function normalizePttDelay(ms: number): number {
  return Number.isFinite(ms) ? Math.min(MAX_PTT_DELAY_MS, Math.max(0, Math.round(ms))) : 0;
}

// WebView отдаёт общий keyCode для левого и правого модификатора.
// В настройках и в нативном обработчике храним раздельные Windows VK.
const modifiers: Record<string, number> = {
  ShiftLeft: 0xa0, ShiftRight: 0xa1, ControlLeft: 0xa2, ControlRight: 0xa3,
  AltLeft: 0xa4, AltRight: 0xa5, MetaLeft: 0x5b, MetaRight: 0x5c,
};

export function virtualKey(e: Pick<KeyboardEvent, "code" | "keyCode">): number | null {
  if (Object.hasOwnProperty.call(modifiers, e.code)) return modifiers[e.code];
  if (/^Key[A-Z]$/.test(e.code)) return e.code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(e.code)) return e.code.charCodeAt(5);
  // На Windows WebView2 возвращает VK, в том числе для F-клавиш и знаков.
  return e.keyCode >= 8 && e.keyCode <= 254 && e.keyCode !== 229 ? e.keyCode : null;
}
