// Карточки выбора темы и цвет панели браузера используют одну палитру.
export const themes = {
  dark: { title: "Тёмная", hint: "Графит и синий", base: "#181825", card: "#2b304b", accent: "#a4c7ff" },
  light: { title: "Светлая", hint: "Тёплый песок", base: "#ece2d4", card: "#fffaf2", accent: "#935627" },
  midnight: { title: "Ночь", hint: "Чёрный и циан", base: "#04060c", card: "#142434", accent: "#70e1ff" },
  day: { title: "День", hint: "Небесный голубой", base: "#eaf1fa", card: "#ffffff", accent: "#2964ad" },
  sunset: { title: "Закат", hint: "Графит и медь", base: "#151216", card: "#352930", accent: "#ffb386" },
} as const;

export type ThemeId = keyof typeof themes;
export const THEME_IDS = Object.keys(themes) as ThemeId[];

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(themes, value);
}
