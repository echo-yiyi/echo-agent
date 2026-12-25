/**
 * `style` 的白名单（设计 §6.1）。模型写的样式先过这里再到渲染端：不在清单里的属性、会向外发请求的值（`url()`）、
 * 能盖到界面块外面去的定位（`fixed` / `sticky`）都到不了渲染端。只用纯 JS，任何平台都能跑。
 */

/** 清洗过的样式：属性名是驼峰，数字按像素算（{@link UNITLESS_STYLE_PROPERTIES} 里的除外），颜色可能是主题色 `$名字`。 */
export type UiStyle = { readonly [property: string]: string | number };

/** 主题色的名字：写成 `$accent`，由渲染端换成自己主题里的颜色。 */
export const STYLE_COLORS = ["accent", "ink", "muted", "surface", "line", "positive", "negative"] as const;
export type StyleColor = (typeof STYLE_COLORS)[number];

const sides = (p: string, s = ""): string[] => [`${p}${s}`, ...["Top", "Right", "Bottom", "Left"].map((d) => `${p}${d}${s}`)];

/** 能写的属性，按用途分组；清单之外的一律丢掉。 */
export const STYLE_PROPERTIES: ReadonlySet<string> = new Set([
  // 颜色与背景
  "color", "background", "backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat", "backgroundClip", "opacity",
  // 文字
  "fontSize", "fontWeight", "fontStyle", "fontFamily", "fontVariantNumeric", "letterSpacing", "lineHeight", "textAlign", "textTransform",
  "textDecoration", "textOverflow", "textShadow", "whiteSpace", "wordBreak", "overflowWrap", "verticalAlign",
  // 间距与尺寸
  ...sides("padding"), "paddingInline", "paddingBlock", ...sides("margin"), "marginInline", "marginBlock", "gap", "rowGap", "columnGap",
  "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight", "aspectRatio", "boxSizing",
  // 边框与阴影
  ...sides("border"), ...sides("border", "Color"), ...sides("border", "Width"), ...sides("border", "Style"),
  "borderRadius", "borderTopLeftRadius", "borderTopRightRadius", "borderBottomLeftRadius", "borderBottomRightRadius", "borderCollapse", "outline", "boxShadow",
  // 布局
  "display", "flex", "flexDirection", "flexWrap", "flexGrow", "flexShrink", "flexBasis", "order",
  "alignItems", "alignSelf", "alignContent", "justifyContent", "justifyItems", "justifySelf", "placeItems", "placeContent", "placeSelf",
  "gridTemplateColumns", "gridTemplateRows", "gridTemplateAreas", "gridArea", "gridColumn", "gridRow", "gridAutoFlow", "gridAutoColumns", "gridAutoRows",
  "overflow", "overflowX", "overflowY", "position", "top", "right", "bottom", "left", "inset", "zIndex", "objectFit",
  // 变换与动画
  "transform", "transformOrigin", "transition", "filter", "cursor",
]);

/** 数字不带单位的属性：其余属性的数字按像素算（同 React）。 */
export const UNITLESS_STYLE_PROPERTIES: ReadonlySet<string> = new Set([
  "opacity", "fontWeight", "lineHeight", "flex", "flexGrow", "flexShrink", "order", "zIndex", "aspectRatio", "gridColumn", "gridRow", "gridArea",
]);

/** 值里能出现的函数。`url()`、`image-set()`、`var()`、`attr()`、`env()` 都不在里面。 */
const FUNCTIONS = new Set([
  "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color-mix",
  "linear-gradient", "radial-gradient", "conic-gradient", "repeating-linear-gradient", "repeating-radial-gradient",
  "calc", "min", "max", "clamp", "minmax", "repeat", "fit-content",
  "translate", "translatex", "translatey", "scale", "scalex", "scaley", "rotate", "skew", "skewx", "skewy",
  "cubic-bezier", "steps", "blur", "brightness", "contrast", "grayscale", "saturate", "drop-shadow",
]);

const MAX_VALUE = 400;
const COLORS: ReadonlySet<string> = new Set(STYLE_COLORS);

/** 检查一条；合规返回 null，否则是英文原因（编译问题里用）。 */
export function styleProblem(property: string, value: unknown): string | null {
  if (!STYLE_PROPERTIES.has(property)) return `style.${property} is not supported`;
  if (typeof value === "number") return Number.isFinite(value) ? null : `style.${property} must be a finite number`;
  if (typeof value !== "string") return `style.${property} must be a string or a number`;
  if (value.length > MAX_VALUE) return `style.${property} is too long`;
  // 分号、花括号、反斜杠（CSS 转义）、注释、尖括号、`!` 都不收：值里只会有一个值。
  if (!/^[\w\s#%.,()+\-*/$'"]*$/.test(value) || value.includes("/*") || value.includes("//")) return `style.${property} contains characters that are not allowed`;
  for (const m of value.matchAll(/([A-Za-z_][\w-]*|)\s*\(/g)) {
    if (m[1] !== "" && !FUNCTIONS.has(m[1]!.toLowerCase())) return `style.${property} cannot use ${m[1]}()`;
  }
  for (const m of value.matchAll(/\$(\w*)/g)) {
    if (!COLORS.has(m[1]!)) return `style.${property}: unknown theme color $${m[1]}; use one of ${STYLE_COLORS.map((c) => `$${c}`).join(", ")}`;
  }
  if (property === "position" && value !== "relative" && value !== "absolute" && value !== "static") return `style.position can only be "relative" or "absolute"`;
  return null;
}

/** 清洗一份 `style`：只留合规的条目；一条都不剩（或根本不是对象）时返回 undefined。 */
export function sanitizeStyle(style: unknown): UiStyle | undefined {
  if (typeof style !== "object" || style === null || Array.isArray(style)) return undefined;
  const out: { [property: string]: string | number } = {};
  let n = 0;
  for (const [k, v] of Object.entries(style)) {
    if (styleProblem(k, v) !== null) continue;
    out[k] = v as string | number;
    n++;
  }
  return n > 0 ? out : undefined;
}
