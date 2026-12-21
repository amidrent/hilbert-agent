import assert from "node:assert/strict";
import test from "node:test";
import {
  parseTelegramDelivery,
  parseTelegramPreview,
  shouldDisableLinkPreview,
} from "./telegram-delivery.ts";

const quiet = "<!-- iva:silent -->";
const hidden = "<!-- iva:no-preview -->";

void test("consume repeated leading directives in either order, never interior markup or iva:none", () => {
  for (const markers of [
    [quiet, hidden],
    [hidden, quiet],
    [quiet, quiet, hidden],
  ]) {
    const message = [...markers, "Готово"].join("\r\n");
    assert.deepEqual(parseTelegramDelivery(message), {
      text: "Готово",
      silent: true,
      noPreview: true,
    });
    assert.deepEqual(parseTelegramPreview(message), {
      text: "Готово",
      noPreview: true,
    });
  }
  assert.deepEqual(parseTelegramPreview(hidden), { text: "", noPreview: true });
  for (const text of [
    "<!-- iva:none -->",
    `before\n${hidden}`,
    `${hidden} same line`,
  ]) {
    assert.deepEqual(parseTelegramPreview(text), { text, noPreview: false });
  }
});

void test("preview policy counts distinct HTTP(S) anchors only", () => {
  const a = '<a href="https://example.org/a">1</a>';
  assert.equal(shouldDisableLinkPreview(a, true), true);
  assert.equal(shouldDisableLinkPreview(a + a), false);
  assert.equal(
    shouldDisableLinkPreview(a + '<a href="tg://test">2</a>'),
    false,
  );
  assert.equal(
    shouldDisableLinkPreview(a + '<a href="http://example.org/b">2</a>'),
    true,
  );
});

void test("a reply uses ordinary delivery unless it begins with the quiet marker", () => {
  assert.deepEqual(parseTelegramDelivery("Готово"), {
    text: "Готово",
    silent: false,
    noPreview: false,
  });
  assert.deepEqual(parseTelegramDelivery("Текст\n<!-- iva:silent -->"), {
    text: "Текст\n<!-- iva:silent -->",
    silent: false,
    noPreview: false,
  });
});

void test("the quiet marker is removed from the first line", () => {
  for (const lineBreak of ["\n", "\r\n"]) {
    assert.deepEqual(
      parseTelegramDelivery(`<!-- iva:silent -->${lineBreak}Готово`),
      {
        text: "Готово",
        silent: true,
        noPreview: false,
      },
    );
  }
});
