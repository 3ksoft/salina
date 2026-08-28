// Kopia Excalidraw COLOR_PALETTE (packages/common/src/colors.ts).
// 12 hue × 5 shades; indeksy odpowiadają open-color weights [50, 200, 400, 600, 800].
// Excalidraw defaults: stroke = shade 4 (sat.), background = shade 1 (pastel).
//
// Jedno źródło prawdy dla:
//   • Loadera (game/loader/palette.ts) — mapowanie hex → materiał.
//   • XPBD materiałów (schema/materials_xpbd.ts) — shade 4.
//   • MPM shadera (render.wgsl, material_color_mpm) — shade 1 (hardcode w WGSL,
//     komentarz odsyła tutaj jako master copy).
export const COLOR_PALETTE = {
  gray: ["#f8f9fa", "#e9ecef", "#ced4da", "#868e96", "#343a40"],
  red: ["#fff5f5", "#ffc9c9", "#ff8787", "#fa5252", "#e03131"],
  pink: ["#fff0f6", "#fcc2d7", "#f783ac", "#e64980", "#c2255c"],
  grape: ["#f8f0fc", "#eebefa", "#da77f2", "#be4bdb", "#9c36b5"],
  violet: ["#f3f0ff", "#d0bfff", "#9775fa", "#7950f2", "#6741d9"],
  blue: ["#e7f5ff", "#a5d8ff", "#4dabf7", "#228be6", "#1971c2"],
  cyan: ["#e3fafc", "#99e9f2", "#3bc9db", "#15aabf", "#0c8599"],
  teal: ["#e6fcf5", "#96f2d7", "#38d9a9", "#12b886", "#099268"],
  green: ["#ebfbee", "#b2f2bb", "#69db7c", "#40c057", "#2f9e44"],
  yellow: ["#fff9db", "#ffec99", "#ffd43b", "#fab005", "#f08c00"],
  orange: ["#fff4e6", "#ffd8a8", "#ffa94d", "#fd7e14", "#e8590c"],
  bronze: ["#f8f1ee", "#eaddd7", "#d2bab0", "#a18072", "#846358"],
  // Poza Excalidraw COLOR_PALETTE — dodane lokalnie, używane dla styrofoam (XPBD).
  // Shade[4] = czyste białe (saturated stroke w bibliotece). Shade[0..3] łagodny gradient
  // jasnoszary→biały tylko po to, by HEX_TO_HUE łapał odcienie z color-pickera Excalidraw,
  // gdyby user ręcznie wybrał near-white.
  white: ["#ffffff", "#fafafa", "#f5f5f5", "#eeeeee", "#ffffff"],
} as const;

export type Hue = keyof typeof COLOR_PALETTE;
export type ShadeIndex = 0 | 1 | 2 | 3 | 4;

/** "#rrggbb" → [r, g, b] w [0,1]. */
export const hexToRgb = (hex: string): [number, number, number] => {
  const h = hex.replace("#", "");
  return [
    parseInt(h.slice(0, 2), 16) / 255,
    parseInt(h.slice(2, 4), 16) / 255,
    parseInt(h.slice(4, 6), 16) / 255,
  ];
};

/** "#rrggbb" → [r, g, b, a]. Domyślnie alpha=1. */
export const hexToRgba = (hex: string, alpha = 1): [number, number, number, number] => {
  const [r, g, b] = hexToRgb(hex);
  return [r, g, b, alpha];
};

/** Wygodne: kolor materiału z hue + shade jako float[4]. */
export const paletteRgba = (
  hue: Hue,
  shade: ShadeIndex,
  alpha = 1,
): [number, number, number, number] => hexToRgba(COLOR_PALETTE[hue][shade], alpha);
