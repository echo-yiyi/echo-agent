/**
 * 图片与链接的来源策略（设计 §8）。界面块是模型写的代码：不设防的话，它可以把对话内容拼进图片地址，
 * 渲染端一加载图片就把数据带出去。所以渲染端只加载放行的地址。
 */
export interface SourcePolicy {
  /** 这张图片能不能加载。 */
  allowImage(src: string): boolean;
  /** 这个链接能不能（在用户确认后）打开。 */
  allowLink(url: string): boolean;
}

export interface SourcePolicyOptions {
  /** 放行的图片主机名，精确匹配（例如 `images.example.com`）。 */
  readonly imageHosts?: readonly string[];
  /** 本会话工具结果里出现过的地址：模型从工具拿到的图片地址可以显示。 */
  readonly toolResultUrls?: () => Iterable<string>;
  /** 放行的链接主机名；不给就是任意 https 地址（打开前渲染端仍先显示域名）。 */
  readonly linkHosts?: readonly string[];
}

function hostOf(url: string): string | null {
  const m = /^https:\/\/([^/?#:@\s]+)(?::\d+)?(?:[/?#]|$)/i.exec(url);
  return m === null ? null : m[1]!.toLowerCase();
}

/** 只认 https；`data:image/...` 不出网，也放行。其余（http、javascript:、相对地址）一律不放。 */
export function createSourcePolicy(options: SourcePolicyOptions = {}): SourcePolicy {
  const imageHosts = new Set((options.imageHosts ?? []).map((h) => h.toLowerCase()));
  const linkHosts = options.linkHosts === undefined ? null : new Set(options.linkHosts.map((h) => h.toLowerCase()));
  return {
    allowImage(src) {
      if (/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src)) return true;
      const host = hostOf(src);
      if (host === null) return false;
      if (imageHosts.has(host)) return true;
      for (const u of options.toolResultUrls?.() ?? []) if (u === src) return true;
      return false;
    },
    allowLink(url) {
      const host = hostOf(url);
      if (host === null) return false;
      return linkHosts === null || linkHosts.has(host);
    },
  };
}

/** 从工具结果正文里找 https 地址，给 `toolResultUrls` 用。 */
export function urlsIn(text: string): string[] {
  return text.match(/https:\/\/[^\s"'<>)\]]+/g) ?? [];
}
