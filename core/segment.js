// 切分与装回(纯函数,不碰酒馆)。整个插件的命门:区域外的内容必须逐字节不变。
// 做法是只记「位置」,不改写原文:切分产出每个可译段落在原文里的 [start, end),
// 装回时用 slice 把原文拼回去、只替换这些区间。区域外的字节根本不经过任何变换,自然不会变。

const NAME = '[\\p{L}_][\\p{L}\\p{N}_.:-]*';
// 标签记号:开、闭、自闭合都算。属性里不允许出现 < >,避免把「a < b > c」这种正文误认成标签。
const TAG_RE = new RegExp(`<\\/?${NAME}(?:\\s[^<>]*)?\\/?>`, 'gu');
// HTML 注释:未闭合的注释按浏览器的规矩一直吞到末尾。
const COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
// 整个 <style>…</style> / <script>…</script>:里面是给浏览器看的代码,不是正文。
const CODE_ELEMENT_RE = /<(style|script)(?:\s[^<>]*)?>[\s\S]*?<\/\1\s*>/gi;
// 段内要换成占位符的东西:注释优先(注释里可能有长得像标签的文字),样式和脚本连内容一起换,其余按单个标签换。
const INLINE_RE = new RegExp(`<!--[\\s\\S]*?(?:-->|$)|${CODE_ELEMENT_RE.source}|<\\/?${NAME}(?:\\s[^<>]*)?\\/?>`, 'giu');
// 围栏行:行首三个以上的反引号(或波浪号)+ 语言标注。同一行后面还有反引号的是行内代码,「~~~歌~~~」这种是装饰,都不算。
const FENCE_LINE_RE = /^[ \t　]*(`{3,}(?=[^`]*$)|~{3,}(?=[^\s`~]*\s*$))(.*)$/;
// 空行:一个换行之后,跟着一行或多行「只有空白」的行。下一段第一行的缩进不吞进来,留给段落自己的前导空白。
const BLANK_LINE_RE = /\r?\n(?:[ \t　\f\v]*\r?\n)+/g;
const HAS_LETTER_RE = /\p{L}/u;

// 正文里夹着的这些行内排版标签不算「XML 样式标签」:
// 模型忘了套结构、只在正文里用了加粗/注音/换行时,应该整楼翻译,而不是报「没找到勾选的标签」。
const INLINE_HTML = new Set([
    'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'center', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font',
    'hr', 'i', 'img', 'ins', 'kbd', 'mark', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'span',
    'strike', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

// 行首的段落编号写法([[3]]、【3】、[3]):和送翻时用的编号长得一样,模型照抄回来会被当成新一段的开头,所以也由插件保管。
const MARK_LINE_RE = /^[ \t　]*(\[\[\s*\d+\s*\]\]|【\s*\d+\s*】|\[\s*\d+\s*\])/gm;

export const PLACEHOLDER_RE = /⟦(\d+)⟧/g;
export const SHORT_LIMIT = 12;

/** 53 位字符串散列(cyrb53),输出 base36。只用于「这段文字还是不是那段文字」,不做安全用途。 */
export function hash(str) {
    const s = String(str ?? '');
    let h1 = 0xdeadbeef ^ s.length, h2 = 0x41c6ce57 ^ s.length;
    for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** 段落指纹:去首尾空白后的原文。缩进、前后空行变了不算这段变了。 */
export const paraFingerprint = (core) => hash(String(core).trim());

const lower = (s) => String(s).toLowerCase();

// ── 围栏代码块 ──

// 标注成这些语言的代码块整块不送翻。
const CODE_LANGS = new Set([
    'css', 'scss', 'sass', 'less', 'js', 'javascript', 'mjs', 'jsx', 'ts', 'typescript', 'tsx',
    'python', 'py', 'sh', 'bash', 'shell', 'zsh', 'powershell', 'sql', 'java', 'kotlin',
    'swift', 'c', 'cpp', 'c++', 'csharp', 'cs', 'go', 'rust', 'ruby', 'php', 'lua', 'perl', 'regex', 'diff',
]);
const PAGE_LANGS = new Set(['html', 'htm', 'xhtml', 'vue', 'svelte', 'svg']);
// yaml、json、xml 这类数据格式也当文字:状态栏常用它们来写,里面的字是给人读的,要照常翻译。
const TEXT_LANGS = new Set([
    'text', 'txt', 'plain', 'plaintext', 'md', 'markdown',
    'yaml', 'yml', 'json', 'jsonc', 'json5', 'xml', 'toml', 'ini',
]);
const PAGE_HINT_RE = /<!doctype|<(?:html|head|body|style|script|div|table|section|svg)[\s>]/i;
const CJK_RE = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/u;
// 脚本里的字符串,和字符串里连着 4 个以上单词(多半是给人看的句子)。长度都设了上限:面板里可能塞着几百 KB 的 base64,不设会卡住。
const STRING_RE = /(["'`])((?:(?!\1)[^\n\\]|\\.){1,400})\1/g;
const WORDS_RE = /(?:\b[A-Za-z'’]{1,20}[ ,.!?]+){3}[A-Za-z]/;

// ── 数据格式的键名 ──

/** 文字类代码块装的是不是数据格式:'yaml' / 'json' / 'ini'(toml 也算),不是返回 null。只认语言标注;没有标注的,整块能当 JSON 读出来才算。 */
export function dataKind(info, body) {
    const lang = lower(String(info).trim().split(/[\s{:,]/)[0]);
    if (lang === 'yaml' || lang === 'yml') return 'yaml';
    if (lang === 'json' || lang === 'jsonc' || lang === 'json5') return 'json';
    if (lang === 'toml' || lang === 'ini') return 'ini';
    if (lang || !/^\s*[{[]/.test(body)) return null;
    try { JSON.parse(body); return 'json'; } catch { return null; }
}

// 键名连同它前面的缩进、列表的横杠、后面的冒号一起算结构,模型只看得见值。
const KEY_RES = {
    yaml: /^[ \t]*(?:(?:-[ \t]+)*(?:"[^"\n]*"|'[^'\n]*'|[^\s#\-"'[\]{}&*!|>%@`,][^\n:#]{0,60}?)[ \t]*:(?=[ \t]|$)|(?:-[ \t]+)+)/gm,
    json: /(?:^[ \t]*)?"(?:[^"\\\n]|\\.)*"\s*:/gm,
    ini: /^[ \t]*(?:\[[^\]\n]+\][ \t]*$|[^\s=#;[][^=\n]{0,60}?[ \t]*=)/gm,
};

/** 一段数据里键名(和结构记号)的位置:[[start, end)],相对这一段。 */
export function keySpans(core, kind) {
    const re = KEY_RES[kind];
    return re ? [...String(core).matchAll(re)].map(m => [m.index, m.index + m[0].length]) : [];
}

/** 样式 / 脚本里有没有给人读的字(脚本里写着的台词、样式里 content 的文字)。注释不算。 */
function codeHasText(name, code) {
    const c = code.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, '');
    if (lower(name) === 'style') return [...c.matchAll(/content\s*:([^;}]{1,200})/g)].some(m => CJK_RE.test(m[1]));
    if (CJK_RE.test(c)) return true;
    for (const m of c.matchAll(STRING_RE)) if (WORDS_RE.test(m[2])) return true;
    return false;
}

/** 网页代码里显示在页面上的字(去掉样式、脚本、标题、注释和标签)。 */
export const pageText = (code) => String(code).replace(COMMENT_RE, '').replace(CODE_ELEMENT_RE, '')
    .replace(/<title(?:\s[^<>]*)?>[\s\S]*?<\/title\s*>/gi, '').replace(/<!doctype[^>]*>/gi, '').replace(TAG_RE, '').replace(/&#?\w+;/g, ' ');

/**
 * 代码块装的是什么:'code' 代码 / 'page' 网页 / 'text' 给人读的文字(信、歌词、短信)。
 * 先认语言标注;没有标注、或标注不认识,才看内容。拿不准的一律当文字:多送一次翻译,好过该翻的没翻。
 */
export function blockKind(info, body) {
    const lang = lower(String(info).trim().split(/[\s{:,]/)[0]);
    if (CODE_LANGS.has(lang)) return 'code';
    if (PAGE_LANGS.has(lang)) return 'page';
    if (TEXT_LANGS.has(lang)) return 'text';
    if (PAGE_HINT_RE.test(body)) return 'page';
    const lines = body.split(/\r?\n/).filter(l => l.trim());
    const codeLines = lines.filter(l => /[;{}]\s*$/.test(l) || /^\s*[})\]]+[;,)]*\s*$/.test(l));
    return lines.length >= 2 && codeLines.length >= lines.length * 0.6 ? 'code' : 'text';
}

/**
 * 找出一段文字里的围栏:成对的是代码块(中间有没有空行都算一块),落单的只有那一行。
 * 返回 [{ start, end, inner: { start, end } | null, info }],位置相对传进来的文字;落单的 inner 是 null。
 * skipAt(pos):这个位置的围栏行不算(在注释里)。
 */
export function findFences(text, skipAt = () => false) {
    const lines = [];
    for (const m of text.matchAll(/[^\n]*(?:\n|$)/g)) {
        if (!m[0]) continue;
        const line = m[0].replace(/\r?\n$/, '');
        const f = line.match(FENCE_LINE_RE);
        lines.push({ start: m.index, end: m.index + line.length, next: m.index + m[0].length, mark: f?.[1], info: f?.[2].trim() });
    }
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const a = lines[i];
        if (!a.mark || skipAt(a.start)) continue;
        // 闭围栏:往后第一个同种、不比开围栏短的围栏行。它带着语言标注的话是另一块的开头,说明这一块没收尾
        const j = lines.findIndex((l, k) => k > i && l.mark?.startsWith(a.mark));
        if (j < 0 || lines[j].info) {
            // 落单的波浪线后面跟着字,多半是装饰线,照普通文字处理
            if (a.mark[0] === '`' || !a.info) out.push({ start: a.start, end: a.end, inner: null, info: a.info });
            continue;
        }
        out.push({ start: a.start, end: lines[j].end, inner: { start: a.next, end: lines[j].start }, info: a.info });
        i = j;
    }
    return out;
}

/** 原文里所有注释的区间(用于:注释里的标签不算数、注释中间的空行不切段)。 */
function commentRanges(src) {
    const out = [];
    for (const m of src.matchAll(COMMENT_RE)) out.push([m.index, m.index + m[0].length]);
    return out;
}
const inRanges = (pos, ranges) => ranges.some(([a, b]) => pos >= a && pos < b);

/** 扫出原文里的标签记号(跳过注释内部):[{ name, kind: 'open'|'close'|'self', start, end }] */
export function scanTagTokens(src) {
    const s = String(src ?? '');
    const comments = commentRanges(s);
    const out = [];
    for (const m of s.matchAll(TAG_RE)) {
        if (inRanges(m.index, comments)) continue;
        const raw = m[0];
        const name = raw.match(new RegExp(`^<\\/?(${NAME})`, 'u'))[1];
        const kind = raw[1] === '/' ? 'close' : (raw.endsWith('/>') ? 'self' : 'open');
        out.push({ name, kind, start: m.index, end: m.index + raw.length });
    }
    return out;
}

/** 这一楼是否含有「结构性」标签(行内排版标签和注释不算)。 */
export function hasStructuralTag(src) {
    return scanTagTokens(src).some(t => !INLINE_HTML.has(lower(t.name)));
}

/**
 * 取区域。返回 { mode, reason, regions: [{ start, end, tag }] },start/end 是区域内部(不含标签本身)在原文里的位置。
 * mode: 'whole' 整楼 | 'tags' 按勾选标签 | 'none' 一个区域都没有(reason 说明原因)。
 */
export function findRegions(mes, tags) {
    const src = String(mes ?? '');
    const wanted = new Set((tags || []).map(t => lower(String(t).trim())).filter(Boolean));
    if (!wanted.size || !hasStructuralTag(src)) {
        return { mode: 'whole', reason: null, regions: [{ start: 0, end: src.length, tag: null }] };
    }
    const found = [];
    const stacks = new Map(); // 每个标签名各自一个栈:不同名的标签交错时互不干扰
    for (const t of scanTagTokens(src)) {
        const key = lower(t.name);
        if (!wanted.has(key) || t.kind === 'self') continue;
        if (!stacks.has(key)) stacks.set(key, []);
        const st = stacks.get(key);
        if (t.kind === 'open') { st.push(t); continue; }
        const open = st.pop();
        if (!open) continue; // 多出来的闭标签:不成对,忽略
        found.push({ start: open.end, end: t.start, tag: open.name, from: open.start });
    }
    // 只有开标签没有闭标签:取最后一个未闭合的开标签,到楼尾算一个区域。
    let lastOpen = null;
    for (const st of stacks.values()) for (const o of st) if (!lastOpen || o.start > lastOpen.start) lastOpen = o;
    if (lastOpen) found.push({ start: lastOpen.end, end: src.length, tag: lastOpen.name, from: lastOpen.start });
    if (!found.length) return { mode: 'none', reason: 'no-selected-tag', regions: [] };
    // 嵌套只取外层:按开标签位置排序,落在已取区域之内(或与之交叠)的一律丢掉。
    found.sort((a, b) => a.from - b.from || b.end - a.end);
    const regions = [];
    let edge = -1;
    for (const r of found) {
        if (r.from < edge) continue;
        regions.push({ start: r.start, end: r.end, tag: r.tag });
        edge = r.end;
    }
    return { mode: 'tags', reason: null, regions };
}

/** 一个段落是否要送翻;不送的给出原因。 */
export function classifyParagraph(core) {
    if (!core) return 'blank';
    const noComment = core.replace(COMMENT_RE, '');
    if (!noComment.trim()) return 'comment';
    const noCode = noComment.replace(CODE_ELEMENT_RE, '');
    if (!noCode.trim()) return 'code'; // 整段只有 <style> / <script>
    if (!HAS_LETTER_RE.test(noCode.replace(TAG_RE, ''))) return 'symbol';
    return null;
}

/**
 * 把段内的行内标签与注释换成 ⟦1⟧ ⟦2⟧…;tokens[k-1] 是第 k 个占位符对应的原文。
 * 行首的段落编号写法也换掉。spans 是另外要保管的位置 [[start, end)](数据的键名、美化正则认的字,见 guard.js)。
 * 后两种是「结构」:原文里它在行首的,记进 bol(占位符编号),收译文时据此把行结构摆回去(见 translate.js 的 restoreLines)。
 */
export function maskInline(core, spans = []) {
    const s = String(core);
    const marks = [];
    for (const m of s.matchAll(INLINE_RE)) marks.push({ a: m.index, b: m.index + m[0].length, hard: false });
    for (const m of s.matchAll(MARK_LINE_RE)) marks.push({ a: m.index + m[0].length - m[1].length, b: m.index + m[0].length, hard: true });
    for (const [a, b] of spans) if (b > a && a >= 0 && b <= s.length) marks.push({ a, b, hard: true });
    marks.sort((x, y) => x.a - y.a || y.b - x.b);
    const tokens = [];
    const bol = [];
    let masked = '';
    let pos = 0;
    for (let i = 0; i < marks.length; i++) {
        const cur = { ...marks[i] };
        // 交叠的并成一个
        while (i + 1 < marks.length && marks[i + 1].a < cur.b) { i++; cur.b = Math.max(cur.b, marks[i].b); cur.hard ||= marks[i].hard; }
        tokens.push(s.slice(cur.a, cur.b));
        if (cur.hard && !s.slice(s.lastIndexOf('\n', cur.a - 1) + 1, cur.a).trim()) bol.push(tokens.length);
        masked += s.slice(pos, cur.a) + `⟦${tokens.length}⟧`;
        pos = cur.b;
    }
    masked += s.slice(pos);
    return bol.length ? { masked, tokens, bol } : { masked, tokens };
}

/** 给一个已切好的段落再加几处要保管的位置(相对这一段),重新算占位。整块送翻的网页不动。 */
export function remask(unit, spans) {
    if (unit.page || !spans?.length) return unit;
    delete unit.bol;
    return Object.assign(unit, maskInline(unit.core, [...(unit.keys || []), ...spans]));
}

// 网页里要换成占位符的东西,比段内多两样:doctype,和空行(空行换成内容为空的占位符,收拾译文时才不会被压掉)。
const PAGE_RE = new RegExp(`${INLINE_RE.source}|<!doctype[^>]*>|(?<=\\n)[ \\t　]*(?=\\r?\\n)`, 'giu');

/**
 * 网页整块送翻时的占位:样式、脚本连内容一起换掉(里面有给人读的字的除外,那种只换标签),
 * 再把挨在一起的占位符并成一个。模型只看得见要翻的字,代码由插件原样放回。
 */
export function maskPage(core) {
    const tokens = [];
    const hold = (m) => { tokens.push(m); return `⟦${tokens.length}⟧`; };
    const mask = (code) => code.replace(PAGE_RE, (m, name) => {
        if (!name || !codeHasText(name, m)) return hold(m);
        const open = m.indexOf('>') + 1, close = m.lastIndexOf('</');
        const inner = m.slice(open, close).replace(/(?<=\n)[ \t　]*(?=\r?\n)/g, hold);
        return hold(m.slice(0, open)) + inner + hold(m.slice(close));
    });
    const first = mask(String(core));
    const runs = [];
    const masked = first.replace(/⟦\d+⟧(?:\s*⟦\d+⟧)*/g, (run) => { runs.push(unmask(run, tokens)); return `⟦${runs.length}⟧`; });
    return { masked, tokens: runs };
}

/** 占位符还原;tokens 不够时留着占位符原样(调用方应已校验过数量)。 */
export function unmask(text, tokens) {
    return String(text).replace(PLACEHOLDER_RE, (m, k) => (tokens[Number(k) - 1] ?? m));
}

/** [from, to) 之内按空行切段(keep 里的区间——注释、整段样式脚本——内部的空行不切)。返回 [{ start, end }](相对原文的绝对位置,含段落首尾空白)。 */
function splitBlank(src, from, to, keep) {
    const pieces = [];
    let cur = from;
    for (const m of src.slice(from, to).matchAll(BLANK_LINE_RE)) {
        if (inRanges(from + m.index, keep)) continue;
        pieces.push({ start: cur, end: from + m.index });
        cur = from + m.index + m[0].length;
    }
    pieces.push({ start: cur, end: to });
    return pieces;
}

/** 围栏外的文字、和文字类代码块里面的文字:按空行切。 */
function splitText(src, from, to, comments) {
    const keep = [...comments];
    for (const m of src.slice(from, to).matchAll(CODE_ELEMENT_RE)) keep.push([from + m.index, from + m.index + m[0].length]);
    return splitBlank(src, from, to, keep);
}

/**
 * 区域切成段落。围栏代码块由插件自己保管:围栏行永远不进任何一段的正文,装回时原样还在原位。
 *   代码 → 整块一段,不送翻;网页 → 里面有给人读的字才送,整块一段、不拆;文字 → 里面照常按空行切段。
 */
function splitRegion(src, region, comments) {
    const pieces = [];
    let cur = region.start;
    for (const f of findFences(src.slice(region.start, region.end), pos => inRanges(region.start + pos, comments))) {
        const at = (n) => region.start + n;
        pieces.push(...splitText(src, cur, at(f.start), comments));
        cur = at(f.end);
        if (!f.inner) { pieces.push({ start: at(f.start), end: at(f.end), skip: 'fence' }); continue; }
        const [a, b] = [at(f.inner.start), at(f.inner.end)];
        const body = src.slice(a, b);
        const kind = blockKind(f.info, body);
        if (kind === 'text') {
            const data = dataKind(f.info, body);
            pieces.push({ start: at(f.start), end: a, skip: 'fence' }, ...splitText(src, a, b, comments).map(x => ({ ...x, data })), { start: b, end: at(f.end), skip: 'fence' });
        } else if (kind === 'page' && pageHasText(body)) {
            pieces.push({ start: at(f.start), end: a, skip: 'fence' }, { start: a, end: b, page: true }, { start: b, end: at(f.end), skip: 'fence' });
        } else pieces.push({ start: at(f.start), end: at(f.end), skip: 'code' });
    }
    pieces.push(...splitText(src, cur, region.end, comments));
    return pieces;
}

/** 网页里有没有给人读的字:显示出来的,或写在脚本、样式里的。 */
function pageHasText(code) {
    if (HAS_LETTER_RE.test(pageText(code))) return true;
    for (const m of code.matchAll(CODE_ELEMENT_RE)) if (codeHasText(m[1], m[0])) return true;
    return false;
}

/**
 * 切分一楼。返回:
 *   mode / reason / regions:同 findRegions
 *   paras: 区域内全部段落 [{ start, end, core, skip, page?, fp?, masked?, tokens?, bol?, keys? }]
 *          start/end 是去掉首尾空白之后的段落正文在原文里的位置;page = 整块送翻的网页
 *   units: 要送翻的段落(paras 里 skip 为 null 的那些)
 * plainCut:v0.2.2 及以前的切法——只按空行切,不认代码块。旧译文是按那种段落存的,只给旧记录用(见 store.segFor)。
 */
export function segment(mes, tags, { plainCut = false } = {}) {
    const src = String(mes ?? '');
    const reg = findRegions(src, tags);
    const comments = commentRanges(src);
    const paras = [];
    for (const region of reg.regions) {
        for (const p of plainCut ? splitBlank(src, region.start, region.end, comments) : splitRegion(src, region, comments)) {
            const raw = src.slice(p.start, p.end);
            const lead = raw.length - raw.trimStart().length;
            const core = raw.trim();
            const start = p.start + lead;
            const end = start + core.length;
            const skip = p.skip || classifyParagraph(core);
            const para = { start, end, core, skip: p.page ? null : skip };
            if (p.page) para.page = true;
            if (!para.skip) {
                const keys = p.data ? keySpans(core, p.data) : [];
                if (keys.length) para.keys = keys;
                Object.assign(para, { fp: paraFingerprint(core) }, p.page ? maskPage(core) : maskInline(core, keys));
                // 数据里去掉键名之后只剩数字、符号的段落:没有要翻的字
                if (keys.length && !HAS_LETTER_RE.test(para.masked.replace(PLACEHOLDER_RE, ''))) para.skip = 'symbol';
            }
            paras.push(para);
        }
    }
    return { ...reg, paras, units: paras.filter(p => !p.skip) };
}

/**
 * 装回:segs 是「段落指纹 → 译文(已还原占位符)」。有译文的段落换成译文,其余一切按原文 slice 拼回。
 * 返回显示用全文。一段都没换时返回值与原文完全相同。opts 同 segment。
 */
export function assemble(mes, tags, segs, opts) {
    const src = String(mes ?? '');
    if (!segs || typeof segs !== 'object') return src;
    let out = '';
    let pos = 0;
    for (const u of segment(src, tags, opts).units) {
        const t = Object.prototype.hasOwnProperty.call(segs, u.fp) ? segs[u.fp] : null;
        if (typeof t !== 'string' || !t) continue;
        out += src.slice(pos, u.start) + t;
        pos = u.end;
    }
    return out + src.slice(pos);
}

/**
 * 扫描一楼里出现的成对标签(给面板勾选用),行内排版标签不列。
 * 返回 [{ tag, preview, chars }],按首次出现的顺序;chars 是该标签全部内容去掉标签后的字数。
 */
export function scanPairedTags(mes, previewLen = 60) {
    const src = String(mes ?? '');
    const order = [];
    const info = new Map();
    const stacks = new Map();
    for (const t of scanTagTokens(src)) {
        const key = lower(t.name);
        if (INLINE_HTML.has(key) || t.kind === 'self') continue;
        if (!stacks.has(key)) stacks.set(key, []);
        const st = stacks.get(key);
        if (t.kind === 'open') { st.push(t); continue; }
        const open = st.pop();
        if (!open) continue;
        if (st.length) continue; // 同名嵌套只算最外层,免得字数重复累计
        const inner = src.slice(open.end, t.start).replace(COMMENT_RE, '').replace(TAG_RE, '');
        const flat = inner.replace(/\s+/g, ' ').trim();
        if (!info.has(open.name)) { info.set(open.name, { tag: open.name, preview: '', chars: 0, pos: open.start }); order.push(open.name); }
        const it = info.get(open.name);
        if (!it.preview) it.preview = flat.slice(0, previewLen);
        it.chars += [...inner.replace(/\s+/g, '')].length;
    }
    return order.map(n => info.get(n)).sort((a, b) => a.pos - b.pos).map(({ tag, preview, chars }) => ({ tag, preview, chars }));
}
