# Ikony toy (wycięte z icons2.png)

Cięcie: `bun scripts/cut-icons.ts [src] [outdir]` (connected components + alfa z luminancji
dla ikon liniowych / okrągła maska dla swatchy). Surowe wycinki w `raw/`, podgląd:
`bun scripts/icons-contact-sheet.ts <out.png>`.

## Mapowanie (pozycja w sheecie → nazwa)

Narzędzia: grab (dłoń), spawn (plus), gravity (kompas), heat (płomień), pour (kran), bomb.
Kształty: shape-circle / square / diamond / rope / balloon.

Materiały (swatche, rzędy dolne — część przypisań UMOWNA, do podmiany przy finalnym sheecie):

| plik | kulka w sheecie | pewność |
|---|---|---|
| mat-rock | ciemna łupana (r1c1) | ✓ |
| mat-wood | słoje (r1c2) | ✓ |
| mat-steam | biała mglista perła (r1c3) | umowne |
| mat-oil | bursztyn z bąblami (r1c4) | ✓ |
| mat-ice | śnieżynka (r1c5) | ✓ |
| mat-oxygen | jasne fale (r1c6) | umowne (jasny błękit) |
| mat-rubber | ciemna gładka (r2c1) | umowne |
| mat-jello | pomarańczowa (r2c2) | umowne |
| mat-methane | fasetowany kryształ (r2c3) | umowne |
| mat-glass | białe pęknięcia (r2c4) | ✓ |
| mat-metal | srebrna (r2c5) | ✓ |
| mat-water | głębokie fale (r2c6) | ✓ |

Brak dedykowanych: absorb (odkurzacz), reset, pause, cool (❄ — heat ma tylko 🔥) —
do dorobienia w następnym sheecie (generator przyjmuje JSON z bboxami per ikona).
