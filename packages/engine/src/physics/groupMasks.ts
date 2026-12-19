import * as S from "../util";

const WORD = Uint32Array.BYTES_PER_ELEMENT;
const ACC = S.LAYOUT.XpbdAccumulators;

/** Pola xpbd_acc, które przeżywają podkrok: maski grup z CPU, raport kontaktów kroku (czyszczony raz na
 * krok) i `inside` (resolvePenetrations pamięta między podkrokami). Reszta to akumulatory podkroku. */
const PERSISTENT = new Set<keyof typeof ACC>([
  "groupContacts", "contactReport", "groupTraction", "collisionGhost",
  "dropThrough", "collisionFilter", "groupMpmCoupling", "inside",
]);

/** Początek trwałych pól: podkrok czyści xpbd_acc od 0 do tego miejsca jednym clearBuffer, więc wszystkie
 * akumulatory podkroku muszą leżeć przed wszystkimi trwałymi polami — sprawdzane przy ładowaniu. */
export const XPBD_ACC_PERSISTENT_OFFSET = (() => {
  const fields = Object.entries(ACC) as [keyof typeof ACC, S.LayoutSpan][];
  const start = Math.min(...fields.filter(([name]) => PERSISTENT.has(name)).map(([, f]) => f.offset));
  const late = fields.filter(([name, f]) => !PERSISTENT.has(name) && f.offset + f.size > start);
  if (late.length > 0) {
    throw new Error(`XpbdAccumulators: akumulatory podkroku za trwałymi polami (${late.map(([n]) => n).join(", ")})`);
  }
  return start;
})();
/** Raport kontaktów kroku (czyszczony raz na krok, kopiowany z raportem obiektów). */
export const CONTACTS_OFFSET = ACC.groupContacts.offset;
export const CONTACTS_BYTES = ACC.groupContacts.size;
const REPORT_OFFSET = ACC.contactReport.offset;
const TRACTION_OFFSET = ACC.groupTraction.offset;
const GHOST_OFFSET = ACC.collisionGhost.offset;
const DROP_OFFSET = ACC.dropThrough.offset;
const FILTER_OFFSET = ACC.collisionFilter.offset;
const COUPLING_OFFSET = ACC.groupMpmCoupling.offset;

/** Słowa napędu na grupę (256 grup): prędkość, μ, minNy, flaga, accel, slopeNy, brake, 1 wolne. */
const TRACTION_WORDS = S.XPBD_ACCUMULATORS_GROUPTRACTION_LEN / 256;

/** Napęd w kontakcie grupy — opis pól przy Physics.setGroupTraction. */
export interface GroupTraction {
  speed: number;
  grip: number;
  minNy?: number;
  accel?: number;
  slopeNy?: number;
  brake?: number;
}

/** Ile reakcji MPM wraca do bryły grupy — opis przy Physics.setGroupMpmCoupling. */
export interface GroupMpmCoupling {
  fluid?: number;
  granular?: number;
}

/** Tabele grup w zapisie gry (XpbdSnapshot.groups). */
export interface GroupMasksSnapshot {
  filter: number[];
  ghost: number[];
  drop: number[];
  report: number[];
  traction: number[];
  coupling: number[];
}

const isGroup = (g: number) => Number.isInteger(g) && g > 0 && g <= 255;
/** Bit pary grup w collisionFilter (min·256 + max). */
const pairKey = (a: number, b: number) => Math.min(a, b) * 256 + Math.max(a, b);
const hasBit = (bits: Uint32Array, i: number) => (bits[i >> 5]! & (1 << (i & 31))) !== 0;

/**
 * Ustawienia grup kolizji (1..255) w trwałych polach xpbd_acc: z kim grupa się nie zderza, duch,
 * przelatywanie przez półki, raport kontaktów, napęd stopy i sprzężenie z MPM. Kopia na CPU jest źródłem
 * prawdy — zapis idzie na GPU tylko wtedy, gdy słowo się zmieniło, i tylko to słowo.
 */
export class GroupMasks {
  /** Pary grup, które się nie zderzają (bit pairKey). */
  private readonly filter = new Uint32Array(S.XPBD_ACCUMULATORS_COLLISIONFILTER_LEN);
  private readonly ghost = new Uint32Array(S.XPBD_ACCUMULATORS_COLLISIONGHOST_LEN);
  private readonly drop = new Uint32Array(S.XPBD_ACCUMULATORS_DROPTHROUGH_LEN);
  private readonly report = new Uint32Array(S.XPBD_ACCUMULATORS_CONTACTREPORT_LEN);
  /** Po TRACTION_WORDS × f32 na grupę. */
  private readonly traction = new Float32Array(S.XPBD_ACCUMULATORS_GROUPTRACTION_LEN);
  /** Po 2 × f32 na grupę: odsprzężenie od płynu i od sypkiego (1 − sprzężenie). */
  private readonly coupling = new Float32Array(S.XPBD_ACCUMULATORS_GROUPMPMCOUPLING_LEN);

  constructor(
    private readonly device: GPUDevice,
    private readonly acc: GPUBuffer,
  ) {}

  setCollide(a: number, b: number, collide: boolean) {
    if (a === b) return;
    if (!isGroup(a) || !isGroup(b)) {
      console.warn(`setGroupsCollide: groups must be in 1..255, got ${a}, ${b}`);
      return;
    }
    this.setBit(this.filter, FILTER_OFFSET, pairKey(a, b), !collide);
  }

  collides(a: number, b: number): boolean {
    return !hasBit(this.filter, pairKey(a, b));
  }

  setGhost(group: number, on: boolean) {
    if (isGroup(group)) this.setBit(this.ghost, GHOST_OFFSET, group, on);
  }

  setDropThrough(group: number, on: boolean) {
    if (isGroup(group)) this.setBit(this.drop, DROP_OFFSET, group, on);
  }

  setContactReport(group: number, on: boolean) {
    if (isGroup(group)) this.setBit(this.report, REPORT_OFFSET, group, on);
  }

  setTraction(group: number, t: GroupTraction | null) {
    if (!isGroup(group)) return;
    const minNy = t?.minNy ?? 0.5;
    const next = t
      ? [t.speed, t.grip, minNy, 1, t.accel ?? 0, t.slopeNy ?? minNy, t.brake ?? 0, 0]
      : [0, 0, 0, 0, 0, 0, 0, 0];
    const k = group * TRACTION_WORDS;
    if (next.every((v, j) => this.traction[k + j] === Math.fround(v))) return;
    this.traction.set(next, k);
    this.writeTraction(group);
  }

  setMpmCoupling(group: number, c: GroupMpmCoupling | null) {
    if (!isGroup(group)) return;
    const k = group * 2;
    const fluid = 1 - Math.min(1, Math.max(0, c?.fluid ?? 1));
    const granular = 1 - Math.min(1, Math.max(0, c?.granular ?? 1));
    if (this.coupling[k] === Math.fround(fluid) && this.coupling[k + 1] === Math.fround(granular)) return;
    this.coupling[k] = fluid;
    this.coupling[k + 1] = granular;
    this.writeCoupling(group);
  }

  /**
   * Domyślny stan grupy: bez ducha, półek, raportu kontaktów, napędu i odsprzężenia od MPM, zderza się ze
   * wszystkimi. Maski są trwałe i zwolnienie bryły ich nie zdejmuje — bryła z tym samym objectId z puli
   * dziedziczyła je po poprzedniej (puszka po dłoni-duchu przelatywała przez inne bryły).
   */
  reset(group: number) {
    this.setGhost(group, false);
    this.setDropThrough(group, false);
    this.setContactReport(group, false);
    this.setTraction(group, null);
    this.setMpmCoupling(group, null);
    let lo = Infinity;
    let hi = -1;
    for (let other = 1; other <= 255; other++) {
      if (other === group) continue;
      const key = pairKey(group, other);
      if (!hasBit(this.filter, key)) continue;
      const word = key >> 5;
      this.filter[word] = this.filter[word]! & ~(1 << (key & 31));
      lo = Math.min(lo, word);
      hi = Math.max(hi, word);
    }
    if (hi >= 0) this.device.queue.writeBuffer(this.acc, FILTER_OFFSET + lo * WORD, this.filter, lo, hi - lo + 1);
  }

  /** Grupa `to` dostaje ustawienia grupy `from`, łącznie z tym, z kim się nie zderza (ze sobą nawzajem
   * się zderzają — to kawałki jednej bryły). */
  copy(from: number, to: number) {
    this.setGhost(to, hasBit(this.ghost, from));
    this.setDropThrough(to, hasBit(this.drop, from));
    this.setContactReport(to, hasBit(this.report, from));
    this.traction.copyWithin(to * TRACTION_WORDS, from * TRACTION_WORDS, (from + 1) * TRACTION_WORDS);
    this.writeTraction(to);
    this.coupling.copyWithin(to * 2, from * 2, from * 2 + 2);
    this.writeCoupling(to);
    for (let other = 1; other <= 255; other++) {
      if (other !== to && other !== from) this.setCollide(to, other, this.collides(from, other));
    }
    this.setCollide(to, from, true);
  }

  /** Wszystko domyślne tylko na CPU — wołający czyści cały xpbdAccBuffer sam. */
  clearCpu() {
    for (const t of this.tables()) t.fill(0);
  }

  snapshot(): GroupMasksSnapshot {
    return {
      filter: Array.from(this.filter),
      ghost: Array.from(this.ghost),
      drop: Array.from(this.drop),
      report: Array.from(this.report),
      traction: Array.from(this.traction),
      coupling: Array.from(this.coupling),
    };
  }

  /** Tabele z zapisu (brakujące — domyślne) na CPU i na GPU. */
  restore(g: Partial<GroupMasksSnapshot> | undefined) {
    const fill = (dst: Uint32Array | Float32Array, src: number[] | undefined) => {
      dst.fill(0);
      if (src) dst.set(src.slice(0, dst.length));
    };
    fill(this.filter, g?.filter);
    fill(this.ghost, g?.ghost);
    fill(this.drop, g?.drop);
    fill(this.report, g?.report);
    fill(this.traction, g?.traction);
    fill(this.coupling, g?.coupling);
    const q = this.device.queue;
    q.writeBuffer(this.acc, REPORT_OFFSET, this.report);
    q.writeBuffer(this.acc, TRACTION_OFFSET, this.traction);
    q.writeBuffer(this.acc, GHOST_OFFSET, this.ghost);
    q.writeBuffer(this.acc, DROP_OFFSET, this.drop);
    q.writeBuffer(this.acc, FILTER_OFFSET, this.filter);
    q.writeBuffer(this.acc, COUPLING_OFFSET, this.coupling);
  }

  private tables() {
    return [this.filter, this.ghost, this.drop, this.report, this.traction, this.coupling];
  }

  private setBit(bits: Uint32Array<ArrayBuffer>, offset: number, index: number, on: boolean) {
    const word = index >> 5;
    const bit = 1 << (index & 31);
    const before = bits[word]!;
    bits[word] = on ? before | bit : before & ~bit;
    if (bits[word] !== before) this.device.queue.writeBuffer(this.acc, offset + word * WORD, bits, word, 1);
  }

  private writeTraction(group: number) {
    const k = group * TRACTION_WORDS;
    this.device.queue.writeBuffer(this.acc, TRACTION_OFFSET + k * WORD, this.traction, k, TRACTION_WORDS);
  }

  private writeCoupling(group: number) {
    this.device.queue.writeBuffer(this.acc, COUPLING_OFFSET + group * 2 * WORD, this.coupling, group * 2, 2);
  }
}
