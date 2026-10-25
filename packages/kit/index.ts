// Kit dla gier na salinie: wejście (pady, klawiatura, mysz, warstwy, rebind), a dalej ikony przycisków,
// ekran sterowania i ekrany UI. Bez zależności od fizyki — sam DOM i Gamepad API. Gry importują stąd:
// `@salina/kit`.
export {
  AXIS_PARTS,
  Bindings,
  isAxis,
  type ActionDef,
  type ActionMap,
  type AxisDef,
  type AxisPart,
  type BindDevice,
  type Binds,
  type ButtonDef,
  type MouseSource,
  type Slot,
  type TriggerDef,
} from "./input/actions";
export { Input, PlayerInput, type Device, type InputOptions, type PadInfo, type PlayerSlot, type V2 } from "./input/input";
export {
  bindGlyphs,
  FACE_COLORS,
  installGlyphStyles,
  keyGlyph,
  keyText,
  loadKeyboardLayout,
  MOUSE_SHORT,
  MOUSE_TEXT,
  mouseGlyph,
  PAD_GLYPHS,
  padGlyph,
  padText,
  promptGlyph,
  STICK_GLYPHS,
} from "./glyphs/glyphs";
export { ControlsView, installControlsStyles, type ControlsDevice, type ControlsPage, type ControlsRow } from "./controls/controlsView";
export { padDiagramSvg } from "./controls/padDiagram";
export { ControlsScreen, installScreenStyles, type MenuItem, MenuScreen, type Screen, ScreenStack, type UiNav } from "./ui/screens";
export { Barks, CardScreen, Checklist, type ChecklistItem, fillTokens, installTalkStyles, readTime, type Speaker, TEXT_CSS } from "./ui/talk";
export {
  PAD_BUTTONS,
  padFamily,
  readStick,
  STICK_DIRS,
  stickDir,
  type Dir,
  type PadButton,
  type PadFamily,
  type PadSource,
  type Stick,
  type StickDir,
} from "./input/pad";
