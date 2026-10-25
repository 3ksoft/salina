// Teksty postaci bez przeglądarki: znaczniki {akcja} i czas czytania.
import { describe, expect, test } from "bun:test";
import { fillTokens, readTime } from "../index";

describe("fillTokens", () => {
  const glyph = (a: string) => ({ jump: "[A]", tool1: "[1]" })[a] ?? "";

  test("akcja, zapasowa i brak przypisania", () => {
    expect(fillTokens("Jump {jump}", glyph)).toBe("Jump [A]");
    expect(fillTokens("Tool {toolNext|tool1}", glyph)).toBe("Tool [1]");
    expect(fillTokens("Nothing {menu}", glyph)).toBe("Nothing ");
  });

  test("nawiasy bez nazwy akcji zostają", () => {
    expect(fillTokens("{ not a token }", glyph)).toBe("{ not a token }");
  });
});

describe("readTime", () => {
  test("od długości tekstu bez znaczników, w granicach", () => {
    expect(readTime("Hi")).toBe(3);
    expect(readTime(`<span class="x">${"a".repeat(1000)}</span>`)).toBe(9);
    const mid = readTime("The pot is dry! Hose some water in through the top.");
    expect(mid).toBeGreaterThan(3);
    expect(mid).toBeLessThan(9);
  });
});
