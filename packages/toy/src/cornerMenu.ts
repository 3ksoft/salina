// CornerMenu — wspólny komponent 4 rogów GUI (koncept packages/toy/concepts/):
// zwinięty pill pokazuje AKTYWNY stan, tap rozwija rząd(y) wzdłuż krawędzi ekranu,
// warianty pozycji rozwijają się prostopadle (kolumna nad/pod przyciskiem).
// Czysta warstwa prezentacji: zero logiki narzędzi — wszystko przez callbacki.

export interface MenuVariant {
  id: string;
  icon: string;
}

export interface MenuEntry {
  id: string;
  /** Ikona bazowa (dynamiczna — np. heat pokazuje 🔥/❄ wg trybu). */
  icon: () => string;
  /** Okrągły swatch (kulki materiałów) zamiast kwadratowej ikony. */
  swatch?: boolean;
  /** Hack deski: spłaszczona ikona kwadratu do czasu własnej. */
  squashIcon?: boolean;
  label?: string;
  disabled?: () => boolean;
  /** Warianty w kolumnie (❄ nad 🔥, tilt/zero nad gravity). */
  variants?: MenuVariant[];
  /** Tap w bazę (variantId undefined) albo wariant. */
  onPick: (variantId?: string) => void;
  /** Toggle (pauza/mute): nie jest "wyborem" — menu nie zwija się po tapnięciu. */
  toggle?: boolean;
  /** Aktualnie wybrana pozycja (podświetlenie w trybie listy). */
  active?: () => boolean;
}

/** Grupa pozycji w trybie listy (jak <optgroup>). */
export interface MenuGroup {
  title: string;
  entries: MenuEntry[];
}

export interface CornerMenuOpts {
  el: HTMLElement;
  /** Krawędź pozioma rogu — reveal rośnie ku środkowi ekranu. */
  side: "left" | "right";
  /** Krawędź pionowa — warianty uciekają od niej (dół → kolumna w górę). */
  vertical: "top" | "bottom";
  /** vertical: panel rozwija się kolumną wzdłuż krawędzi pionowej (dolne rogi — ciasno
   * w poziomie), a warianty pozycji idą wtedy poziomo ku środkowi. Default: horizontal. */
  orientation?: "horizontal" | "vertical";
  /** Rzędy pozycji (siatka ikon). Ignorowane, gdy podane `groups`. */
  rows?: () => MenuEntry[][];
  /** Tryb listy — graficzny select z grupami: pod pillem pionowa lista „ikona + nazwa"
   * z nagłówkami grup. Dla wyborów, których ikona sama nie mówi, co jest czym. */
  groups?: () => MenuGroup[];
  /** Nazwa aktywnej pozycji — pill w trybie listy pokazuje ikonę + nazwę. */
  activeLabel?: () => string;
  /** Zwinięty pill = aktywny stan. */
  activeIcon: () => { icon: string; swatch?: boolean; squash?: boolean };
  /** Przyciski zawsze widoczne obok pilla (pauza). */
  pinned?: MenuEntry[];
  collapseOnSelect: () => boolean;
  onExpandChange?: (open: boolean) => void;
}

const iconImg = (src: string, squash?: boolean) =>
  `<img src="/icons/${src}${src.endsWith(".svg") ? "" : ".png"}" alt="" draggable="false"${squash ? ' style="transform:scaleY(0.45)"' : ""} />`;

export class CornerMenu {
  open = false;

  constructor(private opts: CornerMenuOpts) {
    opts.el.classList.add(
      "corner-menu",
      `cm-${opts.side}`,
      `cm-${opts.vertical}`,
      `cm-${opts.orientation ?? "horizontal"}`,
    );
    if (opts.groups) opts.el.classList.add("cm-list");
    this.render();
  }

  collapse() {
    if (!this.open) return;
    this.open = false;
    this.render();
    this.opts.onExpandChange?.(false);
  }

  expand() {
    if (this.open) return;
    this.open = true;
    this.render();
    this.opts.onExpandChange?.(true);
  }

  /** Przerysowanie (np. zmiana aktywnego toola z zewnątrz). */
  refresh() {
    this.render();
  }

  private button(
    cls: string,
    inner: string,
    onClick: () => void,
    disabled = false,
  ): HTMLButtonElement {
    const b = document.createElement("button");
    b.className = cls;
    b.innerHTML = inner;
    if (disabled) b.classList.add("disabled");
    else b.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  private entryColumn(entry: MenuEntry): HTMLElement {
    const col = document.createElement("div");
    col.className = "cm-col";
    const disabled = entry.disabled?.() ?? false;
    const base = this.button(
      `cm-btn${entry.swatch ? " cm-swatch" : ""}`,
      iconImg(entry.icon(), entry.squashIcon),
      () => {
        entry.onPick();
        if (!entry.toggle && this.opts.collapseOnSelect()) this.collapse();
        else this.render();
      },
      disabled,
    );
    base.dataset.id = entry.id;
    if (entry.label) base.title = entry.label;
    // Warianty: kolumna uciekająca od krawędzi (dół → nad bazą dzięki column-reverse w CSS).
    for (const v of entry.variants ?? []) {
      const vb = this.button(
        "cm-btn cm-variant",
        iconImg(v.icon),
        () => {
          entry.onPick(v.id);
          if (this.opts.collapseOnSelect()) this.collapse();
          else this.render();
        },
        disabled,
      );
      vb.dataset.id = v.id;
      col.appendChild(vb);
    }
    col.appendChild(base);
    return col;
  }

  private listPanel(groups: MenuGroup[]): HTMLElement {
    const panel = document.createElement("div");
    panel.className = "cm-listpanel";
    for (const group of groups) {
      const title = document.createElement("div");
      title.className = "cm-group";
      title.textContent = group.title;
      panel.appendChild(title);
      for (const entry of group.entries) {
        const disabled = entry.disabled?.() ?? false;
        const item = this.button(
          `cm-item${entry.active?.() ? " active" : ""}`,
          `${iconImg(entry.icon(), entry.squashIcon)}<span>${entry.label ?? entry.id}</span>`,
          () => {
            entry.onPick();
            if (this.opts.collapseOnSelect()) this.collapse();
            else this.render();
          },
          disabled,
        );
        item.dataset.id = entry.id;
        panel.appendChild(item);
      }
    }
    return panel;
  }

  private render() {
    const { el } = this.opts;
    el.innerHTML = "";

    const active = this.opts.activeIcon();
    const label = this.opts.activeLabel?.();
    const pill = this.button(
      `cm-pill${active.swatch && !label ? " cm-swatch" : ""}${label ? " cm-select" : ""}${this.open ? " open" : ""}`,
      label
        ? `${iconImg(active.icon, active.squash)}<span>${label}</span><span class="cm-caret">▾</span>`
        : iconImg(active.icon, active.squash),
      () => (this.open ? this.collapse() : this.expand()),
    );
    el.appendChild(pill);

    for (const p of this.opts.pinned ?? []) {
      const pb = this.button(`cm-btn cm-pinned`, iconImg(p.icon()), () => {
        p.onPick();
        this.render();
      });
      pb.dataset.id = p.id;
      el.appendChild(pb);
    }

    if (!this.open) return;
    if (this.opts.groups) {
      el.appendChild(this.listPanel(this.opts.groups()));
      return;
    }
    const panel = document.createElement("div");
    panel.className = "cm-panel";
    for (const row of this.opts.rows?.() ?? []) {
      const rowEl = document.createElement("div");
      rowEl.className = "cm-row";
      for (const entry of row) rowEl.appendChild(this.entryColumn(entry));
      panel.appendChild(rowEl);
    }
    el.appendChild(panel);
  }
}
