const DELIVERY_MARKER = /^<!-- iva:(silent|no-preview) -->(?:\r?\n|$)/u;
const NONE_MARKER = /^<!-- iva:none -->(?:\r?\n|$)/u;

/** Only leading complete lines are directives. Never combine <!-- iva:no-preview -->
 * with <!-- iva:none -->: the latter is a standalone turn outcome, not a delivery option. */
export function parseTelegramDelivery(message: string): {
  text: string;
  silent: boolean;
  noPreview: boolean;
} {
  let text = message;
  let silent = false;
  let noPreview = false;
  for (;;) {
    const marker = DELIVERY_MARKER.exec(text);
    if (!marker) return { text, silent, noPreview };
    if (marker[1] === "silent") silent = true;
    else noPreview = true;
    text = text.slice(marker[0].length);
  }
}

export function parseTelegramPreview(message: string): {
  text: string;
  noPreview: boolean;
} {
  const { text, noPreview } = parseTelegramDelivery(message);
  return { text, noPreview };
}

/** Inspect the formatter's canonical anchors, not Markdown examples or raw URLs. */
export function shouldDisableLinkPreview(
  html: string,
  explicitNoPreview = false,
): boolean {
  if (explicitNoPreview) return true;
  let first: string | undefined;
  for (const [, target] of html.matchAll(
    /<a href="(https?:\/\/[^"<>\s]+)">/giu,
  )) {
    first ??= target;
    if (target !== first) return true;
  }
  return false;
}

export function telegramPreviewOptions(disabled?: boolean) {
  return disabled ? { link_preview_options: { is_disabled: true } } : {};
}

/**
 * Распознаёт явный исход «промолчать без сообщения» (`<!-- iva:none -->` первой строкой).
 * Применяется в общей группе коллег (и в межоботовой личке), где молчание — нормальный
 * исход хода без отправки сообщения в Telegram (ADR-0030, T911).
 */
export function parseTelegramQuiet(message: string): {
  readonly quiet: boolean;
  readonly note: string;
} {
  const trimmed = message.trimStart();
  const match = NONE_MARKER.exec(trimmed)?.[0];
  if (!match) return { quiet: false, note: "" };
  return { quiet: true, note: trimmed.slice(match.length).trim() };
}
