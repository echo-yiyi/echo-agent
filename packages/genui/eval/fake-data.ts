/** 评测用的假数据：真模型评测里的假工具和画廊回放共用。纯数据，浏览器里也能用。 */
export const WEATHER = {
  city: "Lisbon",
  days: [
    { date: "2026-12-22", high: 16, low: 10, condition: "Sunny" },
    { date: "2026-12-23", high: 15, low: 11, condition: "Cloudy" },
    { date: "2026-12-24", high: 14, low: 9, condition: "Rain" },
    { date: "2026-12-25", high: 15, low: 9, condition: "Partly cloudy" },
    { date: "2026-12-26", high: 17, low: 11, condition: "Sunny" },
  ],
};
export const PRODUCTS = {
  query: "noise cancelling headphones",
  items: [
    { name: "Aurel Q30", price: 1299, rating: 4.5, battery: 40, type: "over-ear" },
    { name: "Mira Buds Pro", price: 1699, rating: 4.3, battery: 8, type: "in-ear" },
    { name: "Kestrel NC7", price: 1899, rating: 4.7, battery: 30, type: "over-ear" },
    { name: "Tono Lite", price: 899, rating: 4.0, battery: 24, type: "on-ear" },
    { name: "Vela Air ANC", price: 1499, rating: 4.4, battery: 7, type: "in-ear" },
  ],
};

let ticks = 0;
/** 每次取数字都动一点，看得出界面真的刷新了。 */
export function weatherNow() {
  return { ...WEATHER, current: { temp: 12 + (ticks++ % 5), condition: "Sunny" } };
}

/** 价格每次也动一点。 */
export function productsNow() {
  const shift = (ticks++ % 5) * 10;
  return { ...PRODUCTS, items: PRODUCTS.items.map((p) => ({ ...p, price: p.price - shift })) };
}

/** 画廊里的 `ui.tool()`：和评测时的假工具给同样的结构化数据；没有这件工具时返回 null。 */
export function fakeToolData(name: string): { content: string; structured?: unknown } | null {
  if (name === "get_weather") return { content: "ok", structured: weatherNow() };
  if (name === "search_products") return { content: "ok", structured: productsNow() };
  if (name === "save_note") return { content: "Saved." };
  return null;
}
