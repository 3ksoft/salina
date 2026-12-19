// Presety materiałów brył z bosho-trash jako zasoby SalinaMaterial (.tres) dla Godota.
//   bun packages/toy-g/materials/bosho.ts
// Źródło: ~/Projects/games/bosho-trash, commit 016ef00: src/tuning.ts (TUNING.rush) i src/main.ts (nadpisania
// xpbd_materials). Wartości są przepisane, bo tuning.ts wymaga przeglądarki (localStorage).
//
// Bosho podaje próg pęknięcia przedmiotu jako wydłużenie wprost (break<Material>, inne: itemBreak) i dzieli go
// przez breakScale materiału. Tu ten sam efekt daje breakScale = wydłużenie / 0.1, czyli bryła z domyślnym
// progiem SalinaSolid2D (0.1) pęka przy wydłużeniu z bosho. yieldThreshold jest u Saliny ułamkiem progu
// pęknięcia, więc to wydłużenie plastyczne / wydłużenie pęknięcia (jak w main.ts).
// Bosho stroi też podatność więzów każdej bryły (items.ts: tuneConstraints, itemSoftCap…); tego tu nie ma.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as S from "../../engine/src/util";
import { SOLID_TYPE_BY_ID } from "../../engine/src/physics/simulation";

const BODY_BREAK_THRESHOLD = 0.1;
const ITEM_BREAK = 0.5;
const BREAK: Partial<Record<S.SolidType, number>> = {
  jello: 0.1, rubber: 2.5, flesh: 0.85, food: 0.12, plastic: 1, metal: 2, wood: 1.6, glass: 0.06,
  ceramic: 0.08, fabric: 1.2, paper: 0.6,
};
const breakStrain = (m: S.SolidType) => BREAK[m] ?? ITEM_BREAK;
const OVERRIDES: Partial<Record<S.SolidType, Partial<S.XpbdMaterial>>> = {
  glass: { damageRate: 400, compressionBreakScale: 1.5 },
  ceramic: { damageRate: 300, compressionBreakScale: 2 },
  wood: { yieldThreshold: 0.04 / breakStrain("wood"), plasticityRate: 0.4 },
  paper: { yieldThreshold: 0.015 / breakStrain("paper"), plasticityRate: 0.9 },
  plastic: { yieldThreshold: 0.1 / breakStrain("plastic"), plasticityRate: 0.3, fracturePropagationRate: 0.3 },
};

// Kolejność pól jak w SalinaMaterial.cs.
const FIELDS: (keyof S.XpbdMaterial)[] = [
  "density", "complianceScale", "friction", "breakScale", "compressionBreakScale", "areaBreakScale", "damageRate",
  "damageRecoveryRate", "fracturePropagationRate", "damagePropagation", "yieldThreshold", "plasticityRate",
  "conductivity", "specificHeat", "ignitionTemp", "burnRate", "acidRate",
];

const dir = path.join(import.meta.dir, "bosho");
await mkdir(dir, { recursive: true });
for (const [id, type] of SOLID_TYPE_BY_ID.entries()) {
  const material: S.XpbdMaterial = {
    ...S.DEFAULT_SOLID_MATERIALS[type],
    breakScale: breakStrain(type) / BODY_BREAK_THRESHOLD,
    ...OVERRIDES[type],
  };
  // f32 in Godot; 7 significant digits keep the decimals readable (0.025, not 0.025000000000000001).
  const lines = FIELDS.map((key) => `${key[0]!.toUpperCase()}${key.slice(1)} = ${Number((material[key] as number).toPrecision(7))}`);
  await writeFile(path.join(dir, `${type}.tres`), [
    `[gd_resource type="Resource" script_class="SalinaMaterial" load_steps=2 format=3]`,
    ``,
    `[ext_resource type="Script" path="res://addons/salina/SalinaMaterial.cs" id="1"]`,
    ``,
    `[resource]`,
    `resource_name = "${type} (bosho-trash)"`,
    `script = ExtResource("1")`,
    `Type = ${id}`,
    ...lines,
    ``,
  ].join("\n"));
}
console.log(`${SOLID_TYPE_BY_ID.length} materials in ${dir}`);
