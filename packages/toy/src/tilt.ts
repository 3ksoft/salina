// TiltSensor — kierunek grawitacji w płaszczyźnie ekranu z czujników telefonu.
//
// Główne źródło: `devicemotion.accelerationIncludingGravity`. To siła właściwa (to, co
// czuje akcelerometr), więc spoczywający telefon mierzy +g „w górę" i grawitacja w układzie
// urządzenia to po prostu −(x, y). Bez fuzji, bez kompasu, bez gimbal locka przy pionowym
// telefonie (tam kąty Eulera z `deviceorientation` degenerują: γ traci sens przy β≈90°).
// Fallback: `deviceorientation`, gdy przez FALLBACK_MS nie przyszło żadne zdarzenie ruchu.
//
// Wynik: wektor w jednostkach g (|v| ≤ 1) w układzie ekranu (x w prawo, y w górę), po
// korekcie `screen.orientation.angle`, wygładzony EMA i z martwą strefą. Telefon płasko na
// stole daje ~0 — rzut grawitacji na ekran naprawdę znika.
import { TUNING } from "./tuning";

type Source = "none" | "motion" | "orientation";

type PermissionApi = { requestPermission?: () => Promise<string> };

const G = 9.81;

export class TiltSensor {
  source: Source = "none";
  /** Wygładzona grawitacja ekranowa w jednostkach g. */
  readonly gravity: [number, number] = [0, -1];
  private raw: [number, number] = [0, 0];
  private motionEvents = 0;
  private orientationEvents = 0;
  private fallbackTimer: number | null = null;
  private active = false;

  private readonly onMotion = (e: DeviceMotionEvent) => {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null) return;
    this.motionEvents++;
    this.raw = [a.x, a.y];
    if (this.source !== "motion") {
      this.source = "motion";
      window.removeEventListener("deviceorientation", this.onOrientation);
    }
    this.feed(-a.x / G, -a.y / G);
  };

  private readonly onOrientation = (e: DeviceOrientationEvent) => {
    if (this.source === "motion" || e.beta === null || e.gamma === null) return;
    this.orientationEvents++;
    this.source = "orientation";
    // Konwencja W3C (Z-X'-Y''): siła właściwa w układzie urządzenia to
    // g·(−cosβ·sinγ, sinβ, cosβ·cosγ); grawitacja = minus to.
    const beta = (e.beta * Math.PI) / 180;
    const gamma = (e.gamma * Math.PI) / 180;
    this.raw = [e.beta, e.gamma];
    this.feed(Math.cos(beta) * Math.sin(gamma), -Math.sin(beta));
  };

  /** Włącza czujniki. Na iOS MUSI być wołane z gestu użytkownika (requestPermission).
   * Zwraca false, gdy użytkownik odmówił. */
  async start(): Promise<boolean> {
    if (this.active) return true;
    // iOS pyta osobno o ruch i o orientację — o obie, bo nie wiemy, które źródło zadziała.
    for (const api of [globalThis.DeviceMotionEvent, globalThis.DeviceOrientationEvent]) {
      const req = (api as unknown as PermissionApi | undefined)?.requestPermission;
      if (typeof req !== "function") continue;
      try {
        if ((await req.call(api)) !== "granted") return false;
      } catch {
        return false;
      }
    }
    this.active = true;
    this.source = "none";
    this.gravity[0] = 0;
    this.gravity[1] = -1;
    window.addEventListener("devicemotion", this.onMotion);
    this.fallbackTimer = window.setTimeout(() => {
      this.fallbackTimer = null;
      if (this.motionEvents === 0) window.addEventListener("deviceorientation", this.onOrientation);
    }, TUNING.tilt.fallbackMs);
    return true;
  }

  stop() {
    this.active = false;
    this.source = "none";
    if (this.fallbackTimer !== null) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = null;
    window.removeEventListener("devicemotion", this.onMotion);
    window.removeEventListener("deviceorientation", this.onOrientation);
  }

  /** Jedna linijka do HUD — bez niej „tilt nie działa" na telefonie jest nierozstrzygalne. */
  describe(): string {
    const ev = this.source === "orientation" ? this.orientationEvents : this.motionEvents;
    const f = (v: number) => v.toFixed(2);
    return (
      `tilt ${this.source} ev${ev} rot${screenAngle()} ` +
      `a ${this.raw[0].toFixed(1)},${this.raw[1].toFixed(1)} → ${f(this.gravity[0])},${f(this.gravity[1])}`
    );
  }

  private feed(dx: number, dy: number) {
    // Układ urządzenia → ekran: ekran obrócony o θ CCW względem naturalnej orientacji.
    const th = (screenAngle() * Math.PI) / 180;
    const c = Math.cos(th);
    const s = Math.sin(th);
    let x = dx * c - dy * s;
    let y = dx * s + dy * c;
    const m = Math.hypot(x, y);
    if (m > 1) {
      x /= m;
      y /= m;
    }
    const { ema, deadzone } = TUNING.tilt;
    this.gravity[0] += (x - this.gravity[0]) * ema;
    this.gravity[1] += (y - this.gravity[1]) * ema;
    // Martwa strefa na składowych: telefon trzymany „prawie prosto" daje równe dno,
    // a nie wolne pełzanie wszystkiego w bok.
    if (Math.abs(this.gravity[0]) < deadzone) this.gravity[0] = 0;
    if (Math.abs(this.gravity[1]) < deadzone) this.gravity[1] = 0;
  }
}

function screenAngle(): number {
  const a = screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0;
  return ((a % 360) + 360) % 360;
}
