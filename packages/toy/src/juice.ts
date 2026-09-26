// Juice — slow-mo i wstrząs kamery. Czysty stan czasowy, zero zależności od silnika:
// host co klatkę woła update(dt) i przepisuje timeScale do AppEngine, a offset do kamery.
//
// Slow-mo skaluje AKUMULATOR pętli (AppEngine.timeScale), nie dt kroku — solver dostaje
// zawsze ten sam dt, więc stabilność i kalibracja MPM zostają nietknięte.
// Wstrząs = model „trauma": impulsy dodają traumę (clamp 1), amplituda ∝ trauma², trauma
// maleje liniowo. Kwadrat daje miękki koniec zamiast urwania.
import { TUNING } from "./tuning";

export class Juice {
  timeScale = 1;
  readonly offset: [number, number] = [0, 0];

  private slowHold = 0;
  private slowRamp = 0;
  private trauma = 0;
  private t = 0;

  /** Zwolnienie po eksplozji: `hold` s na `scale`, potem liniowa rampa do 1. */
  slowmo() {
    const s = TUNING.slowmo;
    this.slowHold = s.hold;
    this.slowRamp = s.ramp;
  }

  /** Dodaje traumę 0..1 (bomba ~1, mocny impact ułamek). */
  shake(amount: number) {
    this.trauma = Math.min(1, this.trauma + amount);
  }

  /** `dt` w sekundach czasu rzeczywistego (slow-mo nie spowalnia samego siebie). */
  update(dt: number) {
    const s = TUNING.slowmo;
    if (this.slowHold > 0) {
      this.slowHold -= dt;
      this.timeScale = s.scale;
    } else if (this.slowRamp > 0) {
      this.slowRamp = Math.max(0, this.slowRamp - dt);
      this.timeScale = 1 - (1 - s.scale) * (this.slowRamp / s.ramp);
    } else {
      this.timeScale = 1;
    }

    this.t += dt;
    this.trauma = Math.max(0, this.trauma - TUNING.shake.decay * dt);
    const amp = TUNING.shake.maxOffset * this.trauma * this.trauma;
    // Suma sinusów o niewspółmiernych częstotliwościach — tani szum bez powtarzalnego wzoru.
    const f = TUNING.shake.frequency * this.t;
    this.offset[0] = amp * (Math.sin(f * 1.0) * 0.6 + Math.sin(f * 2.37 + 1.3) * 0.4);
    this.offset[1] = amp * (Math.sin(f * 1.21 + 0.7) * 0.6 + Math.sin(f * 2.91 + 2.1) * 0.4);
  }
}
