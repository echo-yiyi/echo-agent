/** `Icon` 认的名字（设计 §6）。渲染端各自决定怎么画：网页是线条图标，终端是一个字符。 */
export const ICON_NAMES = [
  "check", "x", "plus", "minus", "search", "star", "heart", "info", "warning", "help",
  "clock", "calendar", "bell", "pin", "home", "user", "users", "mail", "phone", "link",
  "file", "folder", "image", "music", "play", "pause", "settings", "lock", "cart", "gift",
  "card", "money", "chart", "sun", "cloud", "rain", "snow", "plane", "train", "car",
  "bed", "food", "coffee", "book", "edit", "trash", "download", "refresh", "arrow-up", "arrow-down",
  "arrow-left", "arrow-right", "fire", "bolt", "flag", "trophy",
] as const;
export type IconName = (typeof ICON_NAMES)[number];
