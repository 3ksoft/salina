import { convertToExcalidrawElements } from "@excalidraw/excalidraw";
import {
  DEFAULT_FLUID_MATERIALS,
  DEFAULT_GAS_MATERIALS,
  DEFAULT_SOLID_MATERIALS,
  type FluidType,
  type GasType,
  type MpmType,
  type SolidType,
} from "../../../engine/src/util";
import { COLOR_PALETTE, type Hue } from "../../../renderer/src/core/colorPalette";
import { createSalinaData, type SalinaKind } from "./salinaCustomData";

// Biblioteka stamp-ów Excalidraw generowana w runtime z naszej palety + reguł loadera.
// Każdy LibraryItem = jeden gotowy do przeciągnięcia element (lub grupa) z poprawnym
// strokem (decyduje o materiale/strefie w loaderze) i krótkim labelem.

type LibraryItem = {
  id: string;
  status: "published";
  elements: readonly any[];
  created: number;
  name?: string;
};

const NOW = Date.now();
const saturated = (h: Hue) => COLOR_PALETTE[h][4];
const salina = (kind: SalinaKind, props: Record<string, unknown> = {}) => {
  const data = createSalinaData(kind);
  return { salina: { ...data, props: { ...data.props, ...props } } };
};

// Połączony lookup materiałów MPM (fluid + gas) — silnik trzyma je osobno.
const DEFAULT_MATERIALS = { ...DEFAULT_FLUID_MATERIALS, ...DEFAULT_GAS_MATERIALS };

// Emitter = strzałka z customData.salina.kind="emitter". Pozycja=start, wektor strzałki→velocity,
// materiał/rate/radius/temp z customData (kolor stroku tylko wizualny). EmitterSystem spawnuje MPM.
const emitters: { name: string; hue: Hue; label: string; material: MpmType }[] = [
  { name: "Water emitter", hue: "blue", label: "H₂O", material: "water" },
  { name: "Oil emitter", hue: "yellow", label: "Oil", material: "oil" },
  { name: "Steam emitter", hue: "gray", label: "Steam", material: "steam" },
  { name: "Methane emitter", hue: "violet", label: "CH₄", material: "methane" },
  { name: "CO emitter", hue: "grape", label: "CO", material: "co" },
  { name: "Oxygen emitter", hue: "green", label: "O₂", material: "oxygen" },
  { name: "Nitrogen emitter", hue: "cyan", label: "N₂", material: "nitrogen" },
];

const emitterItems: LibraryItem[] = emitters.map((m, i) => ({
  id: `emitter-${m.hue}`,
  status: "published",
  created: NOW + i,
  name: m.name,
  elements: convertToExcalidrawElements([
    {
      type: "arrow",
      x: 0,
      y: 0,
      points: [
        [0, 0],
        [80, 60],
      ],
      endArrowhead: "triangle",
      strokeColor: saturated(m.hue),
      strokeWidth: 2,
      roughness: 0,
      customData: salina("emitter", { material: m.material }),
      label: { text: m.label, fontSize: 14, strokeColor: saturated(m.hue) },
    },
  ]),
}));

// Absorber = strefa (ellipse). Stroke = filtr materiału (brak/transparent → wszystko).
const absorberItem: LibraryItem = {
  id: "absorber-generic",
  status: "published",
  created: NOW + 100,
  name: "Absorber (all gases)",
  elements: convertToExcalidrawElements([
    {
      type: "ellipse",
      x: 0,
      y: 0,
      width: 80,
      height: 80,
      strokeColor: saturated("red"),
      backgroundColor: COLOR_PALETTE.red[0],
      fillStyle: "hachure",
      strokeWidth: 2,
      roughness: 0,
      customData: salina("absorber", { radius: 4 }),
      label: { text: "Absorb", fontSize: 12, strokeColor: saturated("red") },
    },
  ]),
};

// Heater / Cooler — diamond z customData.salina.kind="heater".
const heaterItem: LibraryItem = {
  id: "heater-hot",
  status: "published",
  created: NOW + 200,
  name: "Heater (1000°C)",
  elements: convertToExcalidrawElements([
    {
      type: "diamond",
      x: 0,
      y: 0,
      width: 60,
      height: 60,
      strokeColor: saturated("red"),
      backgroundColor: COLOR_PALETTE.red[1],
      strokeWidth: 2,
      roughness: 0,
      customData: salina("heater", { targetTemp: 1000, power: 5 }),
      label: { text: "🔥 1000°", fontSize: 11 },
    },
  ]),
};

const coolerItem: LibraryItem = {
  id: "cooler-cold",
  status: "published",
  created: NOW + 201,
  name: "Cooler (-50°C)",
  elements: convertToExcalidrawElements([
    {
      type: "diamond",
      x: 0,
      y: 0,
      width: 60,
      height: 60,
      strokeColor: saturated("blue"),
      backgroundColor: COLOR_PALETTE.blue[1],
      strokeWidth: 2,
      roughness: 0,
      customData: salina("heater", { targetTemp: -50, power: 5 }),
      label: { text: "❄ -50°", fontSize: 11 },
    },
  ]),
};

// Solidy XPBD jako szybkie swatch-bloki (60×40, stroke wizualny, fill transparent).
// Fizyka jest w customData.salina; kolor/styl kreski nie steruje już loaderem.
const solids: {
  name: string;
  hue: Hue;
  label: string;
  material: SolidType;
  strokeOverride?: string;
}[] = [
  { name: "Rock block", hue: "gray", label: "Rock", material: "rock" },
  { name: "Metal block", hue: "blue", label: "Metal", material: "metal" },
  { name: "Wood block", hue: "bronze", label: "Wood", material: "wood" },
  { name: "Glass block", hue: "cyan", label: "Glass", material: "glass" },
  { name: "Plastic block", hue: "grape", label: "Plastic", material: "plastic" },
  { name: "Rubber block", hue: "violet", label: "Rubber", material: "rubber" },
  { name: "Jello block", hue: "red", label: "Jello", material: "jello" },
  { name: "Ice block", hue: "teal", label: "Ice", material: "ice" },
  { name: "Salt block", hue: "pink", label: "Salt", material: "salt" },
  { name: "Ceramic block", hue: "yellow", label: "Ceramic", material: "ceramic" },
  { name: "Fabric block", hue: "green", label: "Fabric", material: "fabric" },
  { name: "Clay block", hue: "orange", label: "Clay", material: "rock" },
  {
    name: "Styrofoam block",
    hue: "white",
    label: "Styrofoam",
    material: "styrofoam",
    strokeOverride: "#1e1e1e",
  },
];

const solidItems: LibraryItem[] = solids.map((s, i) => {
  const stroke = s.strokeOverride ?? saturated(s.hue);
  return {
    id: `solid-${s.hue}`,
    status: "published",
    created: NOW + 300 + i,
    name: s.name,
    elements: convertToExcalidrawElements([
      {
        type: "rectangle",
        x: 0,
        y: 0,
        width: 80,
        height: 50,
        strokeColor: stroke,
        backgroundColor: "transparent",
        strokeWidth: 2,
        roughness: 0,
        customData: salina("solid", { material: s.material }),
        label: { text: s.label, fontSize: 14, strokeColor: stroke },
      },
    ]),
  };
});

// Fluidy/gazy MPM jako swatche. Materiał i faza są w customData.salina; fill/stroke
// zostają wyłącznie dla czytelności w Excalidraw.
const fluids: { name: string; hue: Hue; label: string; material: MpmType }[] = [
  { name: "Water blob", hue: "blue", label: "Water", material: "water" },
  { name: "Brine blob", hue: "teal", label: "Brine", material: "brine" },
  { name: "Oil blob", hue: "yellow", label: "Oil", material: "oil" },
  { name: "Steam cloud", hue: "gray", label: "Steam", material: "steam" },
  { name: "Methane cloud", hue: "violet", label: "Methane", material: "methane" },
  { name: "CO cloud", hue: "grape", label: "CO", material: "co" },
  { name: "Oxygen cloud", hue: "green", label: "Oxygen", material: "oxygen" },
  { name: "Nitrogen cloud", hue: "cyan", label: "Nitrogen", material: "nitrogen" },
  // Kwas żre sypki gruz i zobojętnia się w solankę; proch zapala się od >250 °C i spala w gorący CO.
  { name: "Acid blob", hue: "red", label: "Acid", material: "acid" },
  { name: "Gunpowder pile", hue: "bronze", label: "Gunpowder", material: "gunpowder" },
];

const fluidItems: LibraryItem[] = fluids.map((f, i) => {
  const isGas = DEFAULT_MATERIALS[f.material].phase === "gas";
  return {
    id: `fluid-${f.hue}`,
    status: "published",
    created: NOW + 400 + i,
    name: f.name,
    elements: convertToExcalidrawElements([
      {
        type: "rectangle",
        x: 0,
        y: 0,
        width: 80,
        height: 50,
        strokeColor: saturated(f.hue),
        backgroundColor: COLOR_PALETTE[f.hue][1],
        fillStyle: "solid",
        strokeWidth: 1,
        roughness: isGas ? 2 : 1,
        customData: salina(isGas ? "gas" : "fluid", { material: f.material }),
        label: { text: f.label, fontSize: 14, strokeColor: saturated(f.hue) },
      },
    ]),
  };
});

// Force Zone = pojedynczy shape. Kształt wyznacza obszar strefy, a accelerationX/Y wektor siły.
// (Dawny model "para [shape, arrow]" + kind forceArea usunięty — arrow już nie steruje kierunkiem.)
const makeForcePreset = (opts: {
  id: string;
  name: string;
  field: "cone" | "force" | "gravity" | "vortex";
  hue: Hue;
  tag: string;
  // Wektor siły w world units (m/s²). Default: w prawo o 6 (jak dawna strzałka [[0,0],[60,0]]).
  accelerationX?: number;
  accelerationY?: number;
  buoyancy?: boolean;
}): LibraryItem => {
  return {
    id: opts.id,
    status: "published",
    created: NOW + 500,
    name: opts.name,
    elements: convertToExcalidrawElements([
      {
        type: "rectangle",
        x: 0,
        y: 0,
        width: 120,
        height: 80,
        strokeColor: saturated(opts.hue),
        backgroundColor: COLOR_PALETTE[opts.hue][0],
        fillStyle: "hachure",
        strokeWidth: 1,
        roughness: 0,
        customData: salina("force", {
          field: opts.field,
          accelerationX: opts.accelerationX ?? 6,
          accelerationY: opts.accelerationY ?? 0,
          buoyancy: opts.buoyancy ?? false,
        }),
        label: {
          text: opts.tag,
          fontSize: 14,
          strokeColor: saturated(opts.hue),
        },
      },
    ]),
  };
};

// Fan = strzałka jak emitter: start = apex, kierunek+długość = kierunek+siła nadmuchu
// (60px / scale 10 = 6 m/s²), zasięg z propa `range`. Osobny kind (nie field w Force Zone).
const forceConeItem: LibraryItem = {
  id: "force-cone",
  status: "published",
  created: NOW + 500,
  name: "Fan (directional blower)",
  elements: convertToExcalidrawElements([
    {
      type: "arrow",
      x: 0,
      y: 0,
      points: [
        [0, 0],
        [60, 0],
      ],
      endArrowhead: "triangle",
      strokeColor: saturated("cyan"),
      strokeWidth: 2,
      roughness: 0,
      customData: salina("fan", {}),
      label: { text: "Fan", fontSize: 14, strokeColor: saturated("cyan") },
    },
  ]),
};
// "G" = uniform downward gravity 9.81 m/s².
const forceWindItem = makeForcePreset({
  id: "force-wind",
  name: "Force: gravity (G)",
  field: "gravity",
  hue: "green",
  tag: "G",
  accelerationX: 0,
  accelerationY: -9.81,
  buoyancy: true,
});
const forceVortexItem = makeForcePreset({
  id: "force-vortex",
  name: "Force: vortex",
  field: "vortex",
  hue: "orange",
  tag: "Vortex",
  // Siła wiru: 2 wystarcza (6 kręciło za mocno — kalibracja w sandboxie 2026-07-18).
  accelerationX: 2,
});

export const defaultLibraryItems: readonly LibraryItem[] = [
  absorberItem,
  heaterItem,
  coolerItem,
  forceConeItem,
  forceWindItem,
  forceVortexItem,
  ...solidItems,
  ...fluidItems,
  ...emitterItems,
];
