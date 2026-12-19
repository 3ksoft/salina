import * as S from "../util";

/** Słowa raportu kontaktów na grupę (256 grup) — patrz GroupContacts / decodeGroupContacts. */
export const CONTACT_WORDS = S.XPBD_ACCUMULATORS_GROUPCONTACTS_LEN / 256;
/** Skala fixed-point sum normalnych w raporcie kontaktów (CONTACT_NORMAL_SCALE w shaderach). */
const CONTACT_NORMAL_SCALE = 1024;
/** Skala fixed-point sum prędkości płynu w raporcie kontaktów (CONTACT_VELOCITY_SCALE w shaderach). */
const CONTACT_VELOCITY_SCALE = 256;
/** Skala fixed-point sumy gęstości sypkiego w raporcie kontaktów (CONTACT_DENSITY_SCALE w shaderach). */
const CONTACT_DENSITY_SCALE = 64;
/** Flagi raportu kontaktów (słowo 7): z czym grupa się stykała w kroku. */
export const CONTACT_FLAGS = { static: 1, dynamic: 2, collider: 4, mpmSolid: 8, mpmFluid: 16, mpmGas: 32 } as const;

/** Kontakty grupy w jednym kroku: podpora (średnia normalna od powierzchni do ciała z n.y >
 * CONTACT_SUPPORT_NY i liczba takich kontaktów), boki, sufit, podpora z sypkiego MPM, flagi,
 * średnia normalna wszystkich kontaktów (każdy kierunek — ściana, sufit, róg) i płyn MPM wokół
 * ciała: liczba kontaktów, średnia ich normalnych (NIE jednostkowa: |n| ≈ 1, gdy woda dotyka z jednej
 * strony, ≈ 0, gdy otacza ciało — zanurzenie) i średnia prędkość płynu (prąd); to samo bez prędkości
 * dla sypkiego MPM (zasypanie). */
export interface GroupContacts {
  support: { nx: number; ny: number; count: number };
  left: number;
  right: number;
  ceiling: number;
  mpmSupport: number;
  flags: number;
  all: { nx: number; ny: number; count: number };
  fluid: { count: number; nx: number; ny: number; vx: number; vy: number };
  granular: { count: number; nx: number; ny: number; density: number };
}

/** Średnia normalna z sum fixed-point (zero sum → domyślna pion). */
const meanNormal = (sx: number, sy: number, count: number) => {
  const x = (sx | 0) / CONTACT_NORMAL_SCALE;
  const y = (sy | 0) / CONTACT_NORMAL_SCALE;
  const l = Math.hypot(x, y);
  return { nx: l > 1e-6 ? x / l : 0, ny: l > 1e-6 ? y / l : 1, count };
};

/** Rozkodowuje raport kontaktów grupy ze słów xpbd_acc.groupContacts (np. kopii z lustra). */
export function decodeGroupContacts(words: Uint32Array, group: number): GroupContacts {
  const k = group * CONTACT_WORDS;
  return {
    support: meanNormal(words[k] ?? 0, words[k + 1] ?? 0, words[k + 2] ?? 0),
    left: words[k + 3] ?? 0,
    right: words[k + 4] ?? 0,
    ceiling: words[k + 5] ?? 0,
    mpmSupport: words[k + 6] ?? 0,
    flags: words[k + 7] ?? 0,
    all: meanNormal(words[k + 8] ?? 0, words[k + 9] ?? 0, words[k + 10] ?? 0),
    fluid: meanFluid(words, k + 11),
    granular: meanGranular(words, k + 16),
  };
}

// Raport obiektów — te same stałe co OBJECT_REPORT_* w constants.wgsl.
const OBJECT_REPORT_SCALE = 1024;
const OBJECT_REPORT_MASS_SCALE = 65536;
const OBJECT_REPORT_BOX_OFFSET = 10000;
const OBJECT_REPORT_STRETCH_SCALE = 4096;
const OBJECT_REPORT_AREA_SCALE = 4096;
const OBJECT_REPORTS = S.SIZEOF_ObjectReports / S.SIZEOF_ObjectReport;

/**
 * Raport obiektów z jednego kroku (Physics.objectReports): stan każdej bryły (objectId) z redukcji
 * na GPU — środek masy, prędkość, prostokąt, rozciągnięcie brzegu, pole, odwrócone ścianki — i raport
 * kontaktów grup z tego samego kroku. Tylko ruchome cząstki; obiekt bez nich ma count 0.
 */
export class ObjectReportSnapshot {
  private readonly view: DataView;
  private readonly contactWords: Uint32Array;
  private readonly decoded: (S.ObjectReport | undefined)[] = [];

  constructor(
    /** physics.frameCount kroku, z którego jest raport. */
    readonly frame: number,
    words: Uint32Array,
  ) {
    this.view = new DataView(words.buffer, words.byteOffset, S.SIZEOF_ObjectReports);
    this.contactWords = words.subarray(S.SIZEOF_ObjectReports / 4);
  }

  private get(objectId: number): S.ObjectReport | null {
    if (!(objectId > 0 && objectId < OBJECT_REPORTS)) return null;
    return (this.decoded[objectId] ??= S.deserializeObjectReport(this.view, objectId * S.SIZEOF_ObjectReport));
  }

  /** Ruchome cząstki obiektu (0 = nie ma go w świecie albo jest cały statyczny). */
  count(objectId: number): number {
    return this.get(objectId)?.count ?? 0;
  }

  /** Masa ruchomych cząstek. */
  mass(objectId: number): number {
    return (this.get(objectId)?.mass ?? 0) / OBJECT_REPORT_MASS_SCALE;
  }

  /** Środek masy (0, 0 dla pustego obiektu). */
  centroid(objectId: number): [number, number] {
    const r = this.get(objectId);
    return r && r.count > 0 ? [r.center[0]!, r.center[1]!] : [0, 0];
  }

  /** Prędkość środka masy (wu/s) z ostatniego podkroku. */
  velocity(objectId: number): [number, number] {
    const r = this.get(objectId);
    return r && r.count > 0 ? [r.velocity[0]!, r.velocity[1]!] : [0, 0];
  }

  /** Położenie kotwicy: ruchomej cząstki obiektu o najniższym indeksie. Jej kąt wokół środka
   * (względem kąta ze spawnu) to obrót bryły. Null dla pustego obiektu. */
  anchor(objectId: number): [number, number] | null {
    const r = this.get(objectId);
    return r && r.count > 0 ? [r.anchorPos[0]!, r.anchorPos[1]!] : null;
  }

  /** Prostokąt otaczający z promieniami cząstek: [minX, minY, maxX, maxY] albo null. */
  bounds(objectId: number): [number, number, number, number] | null {
    const r = this.get(objectId);
    if (!r || r.count === 0) return null;
    const d = (v: number) => v / OBJECT_REPORT_SCALE;
    return [
      OBJECT_REPORT_BOX_OFFSET - d(r.low.x),
      OBJECT_REPORT_BOX_OFFSET - d(r.low.y),
      d(r.high.x) - OBJECT_REPORT_BOX_OFFSET,
      d(r.high.y) - OBJECT_REPORT_BOX_OFFSET,
    ];
  }

  /** Niezerwane krawędzie brzegowe. */
  boundaryEdges(objectId: number): number {
    return this.get(objectId)?.edges ?? 0;
  }

  /** Największe rozciągnięcie krawędzi brzegowej (długość / originalRest; 0 = brak brzegu). */
  stretch(objectId: number): number {
    return (this.get(objectId)?.stretch ?? 0) / OBJECT_REPORT_STRETCH_SCALE;
  }

  /** Pole bryły z obwodu, ze znakiem strony bryły — ujemne, gdy wywinięta na lewą stronę. */
  area(objectId: number): number {
    return ((this.get(objectId)?.area ?? 0) | 0) / (2 * OBJECT_REPORT_AREA_SCALE);
  }

  /** Żywe ścianki siatki. */
  faces(objectId: number): number {
    return this.get(objectId)?.faces ?? 0;
  }

  /** Ścianki odwrócone o więcej niż ~3° (OBJECT_REPORT_INVERTED) — przekręcona, zmięta albo
   * przebita bryła. Zdegenerowane przy spawnie (trzy cząstki na prostej) nie liczą się od drgnięcia. */
  invertedFaces(objectId: number): number {
    return this.get(objectId)?.inverted ?? 0;
  }

  /** Raport kontaktów grupy z tego samego kroku (Physics.setGroupContactReport). */
  contacts(group: number): GroupContacts {
    return decodeGroupContacts(this.contactWords, group);
  }
}

/** Sypkie w raporcie (słowa 16–19): liczba kontaktów, średnia ich normalnych i średnia gęstość
 * (bez kontaktów zera). */
function meanGranular(words: Uint32Array, k: number): GroupContacts["granular"] {
  const count = words[k] ?? 0;
  if (count === 0) return { count: 0, nx: 0, ny: 0, density: 0 };
  return {
    count,
    nx: ((words[k + 1] ?? 0) | 0) / (CONTACT_NORMAL_SCALE * count),
    ny: ((words[k + 2] ?? 0) | 0) / (CONTACT_NORMAL_SCALE * count),
    density: (words[k + 3] ?? 0) / (CONTACT_DENSITY_SCALE * count),
  };
}

/** Płyn w raporcie (słowa 11–15): liczba kontaktów, średnia normalnych i prędkości (bez kontaktów zera). */
function meanFluid(words: Uint32Array, k: number): GroupContacts["fluid"] {
  const count = words[k] ?? 0;
  if (count === 0) return { count: 0, nx: 0, ny: 0, vx: 0, vy: 0 };
  const sum = (w: number, scale: number) => ((words[w] ?? 0) | 0) / (scale * count);
  return {
    count,
    nx: sum(k + 1, CONTACT_NORMAL_SCALE),
    ny: sum(k + 2, CONTACT_NORMAL_SCALE),
    vx: sum(k + 3, CONTACT_VELOCITY_SCALE),
    vy: sum(k + 4, CONTACT_VELOCITY_SCALE),
  };
}
