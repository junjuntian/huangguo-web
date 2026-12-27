// 通用内容过滤模块：精确拦截男同/BL 等标签与特征，避免误杀「男同事」「男同学」「BLG」「直男医生」等正常内容。
// 支持通过环境变量 BLOCKED_CONTENT_KEYWORDS（逗号分隔）动态追加屏蔽词。

const DEFAULT_TAG_SUBSTRINGS = ['男同', '耽美', '男男', '同性恋', '基佬', '基情', '同志'];
const DEFAULT_TAG_EXACT = new Set(['gay', 'bl', 'boyslove', 'yaoi']);

const TEXT_PATTERNS = [
  /男同(?!事|学|桌|胞)/i,
  /天菜男同|耽美|壮熊|基佬|男男|同性恋|体育生男友|小伪娘|男寝.{0,8}调教|勾引直男/i,
  /(?:^|[^a-z0-9])(gay|yaoi|boyslove)(?:$|[^a-z0-9])/i,
  /(?:^|[\s【\[\(（/·-])bl(?:$|[\s】\]\)）/·-]|短剧|向|漫)/i
];

function normText(v) {
  return String(v || '').normalize('NFKC').toLowerCase().trim();
}

export function isBlockedCategoryName(name, extraKeywords = []) {
  const n = normText(name);
  if (!n) return false;
  if (DEFAULT_TAG_SUBSTRINGS.some((kw) => n.includes(kw))) return true;
  if (DEFAULT_TAG_EXACT.has(n)) return true;
  if (/(?:^|[^a-z0-9])(gay|yaoi|boyslove)(?:$|[^a-z0-9])|(?:^|[\s【\[\(（/·-])bl(?:$|[\s】\]\)）/·-]|剧|向|漫)/i.test(n)) return true;
  if (extraKeywords.some((kw) => kw && n.includes(normText(kw)))) return true;
  return false;
}

export function createContentFilter(extraKeywords = []) {
  const envExtras = String(process.env.BLOCKED_CONTENT_KEYWORDS || '')
    .split(',')
    .map((s) => normText(s))
    .filter(Boolean);
  const extras = [...extraKeywords.map(normText).filter(Boolean), ...envExtras];

  function isBlockedTag(tag) {
    const t = normText(tag);
    if (!t) return false;
    if (DEFAULT_TAG_EXACT.has(t)) return true;
    if (DEFAULT_TAG_SUBSTRINGS.some((kw) => t.includes(kw))) return true;
    if (extras.some((kw) => t.includes(kw))) return true;
    return false;
  }

  function isBlockedContent(item) {
    if (!item || typeof item !== 'object') return false;
    const tags = Array.isArray(item.tags) ? item.tags : (Array.isArray(item.vod_tags) ? item.vod_tags : []);
    for (const tag of tags) {
      if (isBlockedTag(tag)) return true;
    }

    const title = String(item.title || item.vod_name || '');
    const desc = String(item.description || item.intro || item.vod_desc || '');
    const text = `${title}\n${desc}`;
    for (const re of TEXT_PATTERNS) {
      if (re.test(text)) return true;
    }

    if (extras.length) {
      const lowered = normText(text);
      if (extras.some((kw) => lowered.includes(kw))) return true;
    }
    return false;
  }

  return {
    isBlockedTag,
    isBlockedContent,
    isBlockedCategoryName: (name) => isBlockedCategoryName(name, extras)
  };
}

const defaultFilter = createContentFilter();
export const isBlockedContent = (item) => defaultFilter.isBlockedContent(item);
export const isBlockedCategory = (name) => defaultFilter.isBlockedCategoryName(name);
