import { scope } from "@schema-pop/schema";
import { $materials } from "./materials";

// Parametry narzędzi edytora (sandomierz) + ustawienia świata — "rich" scope,
// poza pipeline'em GPU (cli.ts go nie widzi). Panele edytora (pira
// PropertyEditor) renderują się z tych typów; prezentacja (labelki, kontrolki)
// żyje obok w ./gui.ts, nie tutaj.
export const $tools = scope({
  ...$materials.import(),

  ParticlePen: {
    material: "SolidType = 'wood'",
    radius: "number = 0.3",
    // Odstęp stemplowania przy dragu (world units).
    spacing: "number = 1",
    isStatic: "boolean = false",
  },

  World: {
    gravity: {
      x: "number = 0",
      y: "number = -9.81",
    },
  },
});

export const tools = $tools.export();
