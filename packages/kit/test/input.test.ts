// Wejście bez przeglądarki: fałszywe pady (obiekty jak Gamepad) i zdarzenia na własnym EventTarget.
import { beforeEach, describe, expect, test } from "bun:test";
import { type ActionMap, Bindings, Input, padFamily } from "../index";

type FakePad = { id: string; index: number; connected: boolean; axes: number[]; buttons: { pressed: boolean; value: number }[] };

const mkPad = (index: number, id = "Xbox 360 Controller (XInput STANDARD GAMEPAD)"): FakePad => ({
  id,
  index,
  connected: true,
  axes: [0, 0, 0, 0],
  buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
});
const press = (p: FakePad, k: number, v = 1) => (p.buttons[k] = { pressed: v > 0.5, value: v });

const ACTIONS = {
  menu: { label: "Menu", pad: ["Select"], keys: [["Escape"], ["Backspace"]] },
  move: {
    kind: "axis",
    label: "Move",
    layer: "play",
    stick: "LS",
    deadzone: 0.2,
    left: { pad: ["Left"], keys: [["KeyA"], ["ArrowLeft"]] },
    right: { pad: ["Right"], keys: [["KeyD"], ["ArrowRight"]] },
    down: { keys: [["KeyS"], ["ArrowDown"]] },
    up: { keys: [["KeyW"], ["ArrowUp"]] },
  },
  jump: { label: "Jump", layer: "play", pad: ["South"], keys: [["Space"], ["Slash"]] },
  use: { kind: "trigger", label: "Use", layer: "play", pad: ["RT"], keys: [["KeyJ"], ["Period"]], mouse: ["MouseLeft"] },
  alt: { label: "Alt", layer: "play", threshold: 0.4, pad: ["LT"] },
  cycleNext: { label: "Next", layer: "cycling", pad: ["Right"], mouse: ["WheelDown"] },
  uiUp: { label: "Up", layer: "ui", pad: ["Up", "LSUp"], keys: [["KeyW"], ["ArrowUp"]] },
} satisfies ActionMap;

let target: EventTarget;
let pads: FakePad[];
let input: Input<typeof ACTIONS>;

const key = (type: "keydown" | "keyup", code: string, repeat = false) => {
  const e = Object.assign(new Event(type, { cancelable: true }), { code, repeat });
  target.dispatchEvent(e);
  return e;
};
const pointer = (type: string, button = 0, over = false) => target.dispatchEvent(Object.assign(new Event(type), { button, clientX: 10, clientY: 20, over }));

beforeEach(() => {
  target = new EventTarget();
  pads = [];
  input = new Input({
    bindings: new Bindings(ACTIONS),
    players: [{ keyboard: 0, mouse: true }, { keyboard: 1 }],
    target,
    pads: () => pads as unknown as Gamepad[],
    ignorePointer: (e) => (e as Event & { over?: boolean }).over === true,
  });
  for (const p of input.players) p.layers = ["play"];
});

describe("padFamily", () => {
  test("po producencie i po nazwie", () => {
    expect(padFamily("Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)")).toBe("xbox");
    expect(padFamily("54c-ce6-Wireless Controller")).toBe("playstation");
    expect(padFamily("DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)")).toBe("playstation");
    expect(padFamily("Pro Controller (STANDARD GAMEPAD Vendor: 057e Product: 2009)")).toBe("nintendo");
    expect(padFamily("8BitDo SN30 Pro (Vendor: 2dc8 Product: 6101)")).toBe("generic");
  });
});

describe("przyciski", () => {
  test("zbocze raz, trzymanie dopóki wciśnięty, zbocze po puszczeniu i ponownym wciśnięciu", () => {
    pads = [mkPad(0)];
    const p = input.players[0]!;
    press(pads[0]!, 0);
    input.poll();
    expect(p.pressed("jump")).toBe(true);
    expect(p.down("jump")).toBe(true);
    input.poll();
    expect(p.pressed("jump")).toBe(false);
    expect(p.down("jump")).toBe(true);
    press(pads[0]!, 0, 0);
    input.poll();
    expect(p.down("jump")).toBe(false);
    press(pads[0]!, 0);
    input.poll();
    expect(p.pressed("jump")).toBe(true);
  });

  test("klawisz wciśnięty i puszczony między odczytami: zbocze bez trzymania; powtórzenie nic", () => {
    const p = input.players[0]!;
    key("keydown", "Space");
    key("keyup", "Space");
    input.poll();
    expect(p.pressed("jump")).toBe(true);
    expect(p.down("jump")).toBe(false);
    key("keydown", "Space", true);
    input.poll();
    expect(p.pressed("jump")).toBe(false);
  });

  test("consume trzyma wciśnięcie do zużycia", () => {
    const p = input.players[0]!;
    key("keydown", "Space");
    input.poll();
    input.poll();
    expect(p.consume("jump")).toBe(true);
    expect(p.consume("jump")).toBe(false);
  });

  test("klawisze należą do układu gracza", () => {
    key("keydown", "Slash");
    input.poll();
    expect(input.players[0]!.pressed("jump")).toBe(false);
    expect(input.players[1]!.pressed("jump")).toBe(true);
  });

  test("przypisany klawisz blokuje domyślną akcję przeglądarki, obcy nie", () => {
    expect(key("keydown", "Space").defaultPrevented).toBe(true);
    expect(key("keydown", "KeyZ").defaultPrevented).toBe(false);
  });

  test("próg spustu jako przycisk", () => {
    pads = [mkPad(0)];
    const p = input.players[0]!;
    press(pads[0]!, 6, 0.3);
    input.poll();
    expect(p.down("alt")).toBe(false);
    press(pads[0]!, 6, 0.45);
    input.poll();
    expect(p.down("alt")).toBe(true);
  });
});

describe("spust", () => {
  test("analogowo z martwą strefą, klawisz i mysz — pełny", () => {
    pads = [mkPad(0)];
    const p = input.players[0]!;
    press(pads[0]!, 7, 0.15);
    input.poll();
    expect(p.value("use")).toBe(0);
    press(pads[0]!, 7, 0.45);
    input.poll();
    expect(p.value("use")).toBeCloseTo(0.5);
    press(pads[0]!, 7, 0.9);
    input.poll();
    expect(p.value("use")).toBe(1);
    press(pads[0]!, 7, 0);
    pointer("pointerdown", 0);
    input.poll();
    expect(p.value("use")).toBe(1);
    pointer("pointerup", 0);
    input.poll();
    expect(p.value("use")).toBe(0);
  });

  test("mysz tylko dla gracza z myszą i nie nad nakładką UI", () => {
    pointer("pointerdown", 0, true);
    input.poll();
    expect(input.players[0]!.value("use")).toBe(0);
    pointer("pointerdown", 0);
    input.poll();
    expect(input.players[0]!.value("use")).toBe(1);
    expect(input.players[1]!.value("use")).toBe(0);
    expect(input.mouse.x).toBe(10);
  });
});

describe("oś", () => {
  test("gałka z martwą strefą promieniową", () => {
    pads = [mkPad(0)];
    const p = input.players[0]!;
    pads[0]!.axes = [0.1, 0, 0, 0];
    input.poll();
    expect(p.axis("move")).toEqual([0, 0]);
    pads[0]!.axes = [0.6, 0, 0, 0];
    input.poll();
    expect(p.axis("move")[0]).toBeCloseTo(0.5);
    pads[0]!.axes = [0, -1, 0, 0];
    input.poll();
    expect(p.axis("move")[1]).toBeCloseTo(1);
  });

  test("klawisze przed d-padem, d-pad przed gałką, skos znormalizowany", () => {
    pads = [mkPad(0)];
    const p = input.players[0]!;
    pads[0]!.axes = [0.9, 0, 0, 0];
    press(pads[0]!, 14);
    input.poll();
    expect(p.axis("move")).toEqual([-1, 0]);
    key("keydown", "KeyD");
    key("keydown", "KeyW");
    input.poll();
    const [x, y] = p.axis("move");
    expect(x).toBeCloseTo(Math.SQRT1_2);
    expect(y).toBeCloseTo(Math.SQRT1_2);
    expect(p.axis("move", "pad")).toEqual([-1, 0]);
  });
});

describe("warstwy", () => {
  test("ważniejsza warstwa przesłania źródło słabszej", () => {
    pads = [mkPad(0)];
    const p = input.players[0]!;
    press(pads[0]!, 15);
    input.poll();
    expect(p.axis("move")).toEqual([1, 0]);
    expect(p.pressed("cycleNext")).toBe(false);
    press(pads[0]!, 15, 0);
    input.poll();
    p.layers = ["cycling", "play"];
    press(pads[0]!, 15);
    input.poll();
    expect(p.pressed("cycleNext")).toBe(true);
    expect(p.axis("move")).toEqual([0, 0]);
  });

  test("nieaktywna warstwa nic nie daje, akcje bez warstwy zawsze", () => {
    const p = input.players[0]!;
    p.layers = ["ui"];
    key("keydown", "Space");
    key("keydown", "Escape");
    input.poll();
    expect(p.pressed("jump")).toBe(false);
    expect(p.pressed("menu")).toBe(true);
  });

  test("kierunek gałki jako przycisk z histerezą", () => {
    pads = [mkPad(0)];
    const p = input.players[0]!;
    p.layers = ["ui"];
    pads[0]!.axes = [0, -0.7, 0, 0];
    input.poll();
    expect(p.pressed("uiUp")).toBe(true);
    pads[0]!.axes = [0, -0.5, 0, 0];
    input.poll();
    expect(p.pressed("uiUp")).toBe(false);
    expect(p.down("uiUp")).toBe(true);
    pads[0]!.axes = [0, -0.2, 0, 0];
    input.poll();
    expect(p.down("uiUp")).toBe(false);
    pads[0]!.axes = [0, -0.7, 0, 0];
    input.poll();
    expect(p.pressed("uiUp")).toBe(true);
  });
});

describe("pady i urządzenia", () => {
  test("przydział w kolejności indeksów, ostatnie urządzenie", () => {
    pads = [mkPad(3, "54c-ce6-Wireless Controller"), mkPad(1)];
    input.poll();
    expect(input.players[0]!.pad?.index).toBe(1);
    expect(input.players[1]!.pad?.family).toBe("playstation");
    press(pads[1]!, 0);
    input.poll();
    expect(input.players[0]!.last).toBe("pad");
    expect(input.players[0]!.active).toBe(true);
    key("keydown", "KeyA");
    input.poll();
    expect(input.players[0]!.last).toBe("keyboard");
    expect(input.players[1]!.active).toBe(false);
  });
});

describe("Bindings", () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };

  test("nadpisanie działa od razu, zapisuje się i wraca po przeładowaniu", () => {
    store.clear();
    const b = new Bindings(ACTIONS, "test.bindings");
    const inp = new Input({ bindings: b, players: [{ keyboard: 0 }], target, pads: () => [] });
    inp.players[0]!.layers = ["play"];
    b.set({ action: "jump" }, 0, ["KeyK"]);
    key("keydown", "KeyK");
    inp.poll();
    expect(inp.players[0]!.pressed("jump")).toBe(true);
    const again = new Bindings(ACTIONS, "test.bindings");
    expect(again.sources({ action: "jump" }, 0)).toEqual(["KeyK"]);
    expect(again.sources({ action: "jump" }, 1)).toEqual(["Slash"]);
    expect(again.sources({ action: "jump" }, "pad")).toEqual(["South"]);
    again.reset();
    expect(new Bindings(ACTIONS, "test.bindings").sources({ action: "jump" }, 0)).toEqual(["Space"]);
  });

  test("kierunek osi osobno; nieznane miejsca z zapisu przepadają", () => {
    store.clear();
    store.set("test.bindings", JSON.stringify({ "move.left": { keys: { 0: ["KeyQ"] } }, gone: { pad: ["North"] } }));
    const b = new Bindings(ACTIONS, "test.bindings");
    expect(b.sources({ action: "move", part: "left" }, 0)).toEqual(["KeyQ"]);
    expect(b.isChanged({ action: "move", part: "left" })).toBe(true);
    expect(b.slots().some((s) => s.action === "gone")).toBe(false);
  });

  test("konflikt tylko w tej samej warstwie", () => {
    const b = new Bindings(ACTIONS);
    expect(b.conflicts({ action: "jump" }, 0, "KeyD")).toEqual([{ action: "move", part: "right" }]);
    // uiUp (warstwa ui) używa KeyW tak jak move.up (play) — to nie konflikt.
    expect(b.conflicts({ action: "uiUp" }, 0, "KeyW")).toEqual([]);
  });
});

describe("przydział padów", () => {
  test("stały numer, auto — ostatnio używany wolny, null — żaden", () => {
    pads = [mkPad(0), mkPad(1)];
    const [p1, p2] = input.players as [typeof input.players[0], typeof input.players[0]];
    p1.slot.pad = "auto";
    p2.slot.pad = null;
    input.poll();
    expect(p1.pad?.index).toBe(0);
    expect(p2.pad).toBeNull();
    // P1 sięga po drugi pad — auto idzie za nim.
    press(pads[1]!, 0);
    input.poll();
    expect(p1.pad?.index).toBe(1);
    expect(p1.pressed("jump")).toBe(true);
    // P2 dostaje pad 1 na stałe — P1 (auto) bierze to, co zostało.
    p2.slot.pad = 1;
    press(pads[1]!, 0, 0);
    input.poll();
    expect(p2.pad?.index).toBe(1);
    expect(p1.pad?.index).toBe(0);
  });

  test("wciśnięcie na padzie bez gracza i klawisz poza mapą akcji", () => {
    pads = [mkPad(0), mkPad(1)];
    input.players[0]!.slot.pad = 0;
    input.players[1]!.slot.pad = null;
    press(pads[1]!, 9);
    key("keydown", "Enter");
    input.poll();
    expect(input.padPressed(1, "Start")).toBe(true);
    expect(input.padPressed(0, "Start")).toBe(false);
    expect(input.keyPressed("Enter")).toBe(true);
    input.poll();
    expect(input.padPressed(1, "Start")).toBe(false);
    expect(input.keyPressed("Enter")).toBe(false);
    expect(input.connectedPads().map((p) => p.index)).toEqual([0, 1]);
  });
});

describe("kółko myszy", () => {
  test("krok dopiero po wheelStep px i nie częściej niż co wheelGap ms", () => {
    const p = input.players[0]!;
    p.layers = ["cycling", "play"];
    const wheel = (deltaY: number) => target.dispatchEvent(Object.assign(new Event("wheel"), { deltaY, deltaMode: 0 }));
    wheel(40);
    wheel(40);
    input.poll();
    expect(p.pressed("cycleNext")).toBe(false);
    wheel(40);
    input.poll();
    expect(p.pressed("cycleNext")).toBe(true);
    // Zaraz potem — w odstępie: nic.
    wheel(150);
    input.poll();
    expect(p.pressed("cycleNext")).toBe(false);
  });
});
