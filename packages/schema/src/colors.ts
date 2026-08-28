import { colord } from "colord";

/**
 * Generuje 5-stopniową paletę kolorów w formacie HEX na podstawie odcienia (hue)
 * przy użyciu ultralekkiej biblioteki 'colord'.
 *
 * @param hue Kąt odcienia na kole barw [0, 360]
 * @param mode Tryb renderowania ("dark" | "light")
 * @returns Tablica 5 kolorów HEX (od najjaśniejszego do najciemniejszego)
 */
export function hueToPalette(
  hue: number,
  mode: "dark" | "light",
): [string, string, string, string, string] {
  let saturations: [number, number, number, number, number];
  let lightnesses: [number, number, number, number, number];

  if (mode === "dark") {
    saturations = [25, 55, 80, 85, 90];
    lightnesses = [92, 80, 65, 52, 40];
  } else {
    saturations = [35, 65, 85, 90, 95];
    lightnesses = [85, 65, 48, 32, 20];
  }

  // colord przyjmuje obiekty HSL bezpośrednio i zwraca czytelny HEX string
  return [
    colord({ h: hue, s: saturations[0], l: lightnesses[0] }).toHex(),
    colord({ h: hue, s: saturations[1], l: lightnesses[1] }).toHex(),
    colord({ h: hue, s: saturations[2], l: lightnesses[2] }).toHex(),
    colord({ h: hue, s: saturations[3], l: lightnesses[3] }).toHex(),
    colord({ h: hue, s: saturations[4], l: lightnesses[4] }).toHex(),
  ];
}
