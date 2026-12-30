// 翻译调用:组请求、宽容解析、判定「没翻成」、补缺与对半拆分重试。纯逻辑,模型调用由调用方注入(call)。

import { PLACEHOLDER_RE, SHORT_LIMIT, pageText, unmask } from './segment.js';
import { buildSystemPrompt, buildUserMessage } from './prompts.js';

export const MAX_REQUESTS = 8;

// 假名(目标是简体中文,译文里出现就算没翻成)。不含长音符「ー」、中点「・」和浊点记号:中文译文里偶尔合法出现。
const KANA_RE = /[ぁ-ゖゝ-ゟァ-ヺヽ-ヿㇰ-ㇿｦ-ｯｱ-ﾝ]/;
export const hasKana = (s) => KANA_RE.test(String(s ?? ''));
// 「译文里还留着原文的文字」的判据,按原文语言各一条。
// 英语:人名、缩写会合法留在译文里,所以不看有没有拉丁字母,看有没有连着 4 个以上的英文单词。
const EN_RUN_RE = /(?:[A-Za-z][A-Za-z'’-]*[\s,.;:!?"“”‘’—–-]+){3}[A-Za-z]/;
export const hasEnglishRun = (s) => EN_RUN_RE.test(String(s ?? ''));
// 'none' = 不查残留(从零新建的自定义语言:不知道原文是什么文字,没有判据可用)。
const RESIDUE = { ja: hasKana, en: hasEnglishRun, none: () => false };
// 只有不认识的取值才回退到假名检查;'none' 必须真的不查,所以按「有没有这一项」判断,不按真假值。
const hasResidue = (kind, s) => (Object.hasOwn(RESIDUE, kind) ? RESIDUE[kind] : RESIDUE.ja)(s);

const count = (s, re) => (s.match(re) || []).length;
/**
 * 一段原文看起来是不是待翻的语言(原样返回时,决定要不要再问一次)。拿不准的算「是」。
 * 日语:有假名,或有成句的英文(夹在日文里的英文段落也该译成中文)。英语:有成句的英文,或拉丁字母比汉字多。不知道原文是什么文字的自定义语言:有假名,或汉字以外的文字比汉字多。
 */
export function looksForeign(kind, s) {
    const t = String(s ?? '').replace(PLACEHOLDER_RE, ' ');
    const han = count(t, /\p{sc=Han}/gu);
    if (kind === 'en') return hasEnglishRun(t) || count(t, /[A-Za-z]/g) > han;
    if (kind === 'none') return hasKana(t) || count(t, /\p{L}/gu) - han > han;
    return hasKana(t) || hasEnglishRun(t);
}

// ── 译名表 ──

const GLOSS_SEP_RE = /\s*(=>|→|＝|=)\s*/;

/** 每行一条「原文 = 译名」,也认 → => ＝。空行、# 或 // 开头的行跳过。 */
export function parseGlossary(text) {
    const out = [];
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const l = line.trim();
        if (!l || l.startsWith('#') || l.startsWith('//')) continue;
        const m = l.match(GLOSS_SEP_RE);
        if (!m) continue;
        const src = l.slice(0, m.index).trim();
        const dst = l.slice(m.index + m[0].length).trim();
        if (src && dst) out.push({ src, dst });
    }
    return out;
}

/** 条目列表写回文本(每行「原文 = 译名」),和 parseGlossary 互逆。 */
export const serializeGlossary = (entries) => (entries || []).map(g => `${g.src} = ${g.dst}`).join('\n');

/** 通用表 + 角色卡表合并:同一原文以角色卡的为准,顺序按首次出现。 */
export function mergeGlossary(commonText, charText) {
    const map = new Map();
    for (const g of parseGlossary(commonText)) map.set(g.src, g.dst);
    for (const g of parseGlossary(charText)) map.set(g.src, g.dst);
    return [...map].map(([src, dst]) => ({ src, dst }));
}

/** 只带「原文一栏在本批文字里出现过」的条目。 */
export const pickGlossary = (entries, text) => (entries || []).filter(g => String(text).includes(g.src));

// ── 解析 ──

const MARK_RE = /^\s*(?:\[\[\s*(\d+)\s*\]\]|【\s*(\d+)\s*】|\[\s*(\d+)\s*\])\s*(.*)$/;
const STRICT_MARK_RE = /^\s*\[\[\s*(\d+)\s*\]\]\s*(.*)$/; // 提示词要求的写法

// 提示词要求把全部译文包在这对标签里。名字取得特别:走酒馆当前连接时回复会先过用户的正则脚本,常见的标签名可能被哪套预设的正则处理掉。
export const OUT_TAG = 'parallax_output';
const OUT_OPEN_RE = new RegExp(`<${OUT_TAG}>`, 'i');
const OUT_CLOSE_RE = new RegExp(`</${OUT_TAG}>`, 'i');

/** 取标签里面的内容。没有闭标签(多半是输出被截断)就取到末尾;没有开标签返回 null。 */
function insideOutTag(raw) {
    const open = raw.match(OUT_OPEN_RE);
    if (!open) return null;
    const rest = raw.slice(open.index + open[0].length);
    const close = rest.match(OUT_CLOSE_RE);
    return close ? rest.slice(0, close.index) : rest;
}

/**
 * 宽容解析:优先只看 <parallax_output> 标签里面的内容(标签外的开场白、结束语直接不要);
 * 再去掉代码围栏行(送出去的段落里没有围栏,回复里的都是模型自己加的);[[n]]、【n】、[n] 独占一行都认,编号后同一行有文字也认。
 * 每段的译文取到下一个编号为止,段内的空行照收(之后由 tidyTranslation 压掉)。
 * 只有一种情况还按空行切:模型没写标签时的最后一段,空行之后的当作结束语。
 * 返回 Map<n, text>;同一编号出现多次取第一个非空的。
 */
export function parseReply(raw, count = 0) {
    const whole = String(raw ?? '').replace(/\r\n/g, '\n');
    const inner = insideOutTag(whole);
    const wrapped = inner !== null;
    let lines = (wrapped ? inner : whole).split('\n');
    // 代码块的围栏由插件保管,从不送给模型(见 segment.js),所以回复里的围栏行一律是模型自己加的,全部去掉。
    // 整份输出被包进一对围栏时(第一个编号之前有开围栏,之后的围栏是奇数个),最后那个是它的闭围栏,后面的结束语也不要。
    const isFence = l => /^\s*`{3,}[^`]*$/.test(l);
    // 哪些行算编号:译文自己也可能有以 [3]、【1】 开头的行(数组、带编号的小标题),当成编号会把后面的内容吞掉。
    // 所以:回复里只要出现过 [[n]],就只认 [[n]] 这一种写法,另两种宽松写法只在模型完全没用 [[n]] 时才认;
    // 知道这一批发了几段(count)时,编号超出 1..count 的一律当正文。
    const strict = lines.some(l => STRICT_MARK_RE.test(l));
    const markOf = (l) => {
        const m = l.match(strict ? STRICT_MARK_RE : MARK_RE);
        if (!m) return null;
        const n = Number(m[1] ?? m[2] ?? m[3]);
        if (count > 0 && !(n >= 1 && n <= count)) return null;
        return { n, rest: strict ? m[2] : m[4] };
    };
    const firstMark = lines.findIndex(l => markOf(l));
    if (firstMark >= 0 && lines.slice(0, firstMark).some(isFence)) {
        const after = lines.map((l, i) => (i > firstMark && isFence(l) ? i : -1)).filter(i => i >= 0);
        if (after.length % 2 === 1) lines = lines.slice(0, after.at(-1));
    }
    lines = lines.filter(l => !isFence(l));
    const out = new Map();
    let cur = null;
    const flush = (isLast) => {
        if (!cur) return;
        let body = cur.lines.join('\n').trim();
        if (isLast && !wrapped) body = body.split(/\n[ \t　]*\n/)[0].trim();
        if (body && !out.get(cur.n)) out.set(cur.n, body);
        else if (!out.has(cur.n)) out.set(cur.n, body);
        cur = null;
    };
    for (const line of lines) {
        const m = markOf(line);
        if (m) {
            flush(false);
            cur = { n: m.n, lines: m.rest ? [m.rest] : [] };
            continue;
        }
        if (cur) cur.lines.push(line);
    }
    flush(true);
    return out;
}

/** 译文收拾:去首尾空白,段内空行压成单个换行(装回后再切分时段落结构不变)。 */
export const tidyTranslation = (s) => String(s ?? '').trim().replace(/\n[ \t　]*(?:\n[ \t　]*)+/g, '\n');

/**
 * 把行结构摆回去。bol 里的占位符(键名、美化正则认的字、行首编号)在原文里都是一行的开头:
 * 译文里它前面多了缩进就去掉,被接到上一行后面就另起一行。别的占位符不动。
 */
export function restoreLines(text, bol) {
    if (!bol?.length || typeof text !== 'string') return text;
    const heads = new Set(bol.map(String));
    return text.replace(/[ \t　]*⟦(\d+)⟧/g, (m, k, at, all) => {
        if (!heads.has(k)) return m;
        return at === 0 || all[at - 1] === '\n' ? `⟦${k}⟧` : `\n⟦${k}⟧`;
    });
}

function placeholderOk(src, out) {
    const want = [...src.matchAll(PLACEHOLDER_RE)].map(m => m[1]).sort();
    const got = [...out.matchAll(PLACEHOLDER_RE)].map(m => m[1]).sort();
    return want.length === got.length && want.every((v, i) => v === got[i]);
}

/**
 * 判定一段有没有翻成。返回 null = 翻成了(或短文本原样返回,接受为不用翻);否则返回原因。
 * 原因:missing 缺号 / empty 空 / placeholder 占位符对不上 / same 原样返回且原文较长 / kana 残留原文文字
 * lang 是残留检查的种类:'ja' 查假名、'en' 查连着 4 个以上英文单词、'none' 不查残留(前四条照查)。
 * visible(译文):残留只看哪些字。整块送翻的网页用它把脚本、标签剔掉,代码里的英文和注释不算残留。
 */
export function judge(masked, text, lang = 'ja', visible = (t) => t) {
    if (text === undefined || text === null) return 'missing';
    const t = tidyTranslation(text);
    if (!t) return 'empty';
    const src = String(masked).trim();
    if (!placeholderOk(src, t)) return 'placeholder';
    if (t === src) {
        if ([...src].length > SHORT_LIMIT) return 'same';
        // 短文本原样返回 = 不用翻(符号、外文缩写、数字之类);但带假名的短句原样返回仍是没翻
        return hasResidue(lang, visible(t)) ? 'kana' : null;
    }
    if (hasResidue(lang, visible(t))) return 'kana';
    return null;
}

// ── 分批与重试 ──

/** 按原文字符数上限在段落边界切批;单段超长就自成一批。 */
export function chunkUnits(units, limit) {
    const cap = Math.max(1, Number(limit) || 80000);
    const out = [];
    let cur = [], size = 0;
    for (const u of units) {
        const n = u.masked.length;
        if (cur.length && size + n > cap) { out.push(cur); cur = []; size = 0; }
        cur.push(u); size += n;
    }
    if (cur.length) out.push(cur);
    return out;
}

/** 按指纹去重:同一楼里一模一样的段落只翻一次。 */
export function dedupeUnits(units) {
    const seen = new Set();
    return units.filter(u => (seen.has(u.fp) ? false : (seen.add(u.fp), true)));
}

const errText = (err) => String(err?.message || err?.error?.message || err);

/**
 * 跑一次翻译任务。
 *   units: [{ fp, masked, tokens, page?, bol? }]
 *   call(systemPrompt, userContent) → Promise<string>:模型调用;抛错 = 调用本身失败,不重试
 *   lang: 残留检查的种类,同 judge
 *   settled: 这一楼里不归本次翻的段落数(只用来算「大部分原样返回」的比例)
 *   onProgress({ batch, batches, retry, requests })
 * 返回 { done: Map<fp, 已还原的译文>, failed: Map<fp, 原因>, requests, error }
 * 规则:批内一次回来后只补没翻成的;一次请求毫无新增就把剩余对半拆开(只剩一段则再试一次后放弃);总请求数硬上限 maxRequests。
 * 原样返回的段落:看不出是待翻语言的(模型本来就写了中文、纯外文术语之类)直接收下;
 * 是待翻语言的再问一次,还是原样就照收,不为它拆分重试、不算缺段。
 * 但这一楼超过一半的段落都原样返回时是模型在偷懒,不照收,走原来的拆分重试。
 */
export async function translateUnits(units, { call, prompt = '', lang = 'ja', glossary = [], batchChars = 80000, maxRequests = MAX_REQUESTS, settled = 0, onProgress } = {}) {
    const all = dedupeUnits(units || []);
    const done = new Map();
    const failed = new Map();
    const echoes = new Map(); // fp → 是待翻语言、却被原样返回的次数
    let requests = 0;
    let error = null;
    const batches = chunkUnits(all, batchChars);

    async function send(list, batchSize) {
        const text = list.map(u => u.masked).join('\n');
        const sys = buildSystemPrompt(prompt, pickGlossary(glossary, text), { placeholders: list.some(u => u.tokens?.length) });
        const raw = await call(sys, buildUserMessage(list.map(u => u.masked)));
        const parsed = parseReply(raw, list.length);
        const bad = [];
        list.forEach((u, i) => {
            const text = restoreLines(parsed.get(i + 1), u.bol);
            const visible = u.page ? (t) => pageText(unmask(t, u.tokens || [])) : (t) => t;
            const why = judge(u.masked, text, lang, visible);
            const echo = !!why && tidyTranslation(text) === u.masked.trim();
            if (echo && looksForeign(lang, visible(u.masked))) echoes.set(u.fp, (echoes.get(u.fp) || 0) + 1);
            else echoes.delete(u.fp);
            if (why && !(echo && !echoes.has(u.fp))) { failed.set(u.fp, why); bad.push(u); return; }
            failed.delete(u.fp);
            done.set(u.fp, unmask(tidyTranslation(text), u.tokens || []));
        });
        // 问过两次都原样返回:这一批(连同这楼已经有着落的段落)里原样返回的不过半,就照收
        if (echoes.size * 2 > batchSize + settled) return bad;
        return bad.filter(u => {
            if (!(echoes.get(u.fp) >= 2)) return true;
            failed.delete(u.fp);
            done.set(u.fp, unmask(u.masked, u.tokens || []));
            return false;
        });
    }

    outer:
    for (let b = 0; b < batches.length; b++) {
        const work = [{ list: batches[b], stalls: 0, retry: false }];
        echoes.clear();
        while (work.length) {
            const item = work.shift();
            if (requests >= maxRequests) { work.unshift(item); break outer; }
            requests++;
            onProgress?.({ batch: b + 1, batches: batches.length, retry: item.retry, requests });
            let bad;
            try { bad = await send(item.list, batches[b].length); }
            catch (err) { error = errText(err); break outer; }
            if (!bad.length) continue;
            if (bad.length < item.list.length) { work.unshift({ list: bad, stalls: 0, retry: true }); continue; }
            // 毫无新增:原样重发一个被截断的请求只会再截断,所以拆小
            if (bad.length > 1) {
                const mid = Math.ceil(bad.length / 2);
                work.unshift({ list: bad.slice(0, mid), stalls: 0, retry: true }, { list: bad.slice(mid), stalls: 0, retry: true });
            } else if (item.stalls < 1) {
                work.unshift({ list: bad, stalls: item.stalls + 1, retry: true });
            }
        }
    }
    for (const u of all) if (!done.has(u.fp) && !failed.has(u.fp)) failed.set(u.fp, error ? 'aborted' : 'limit');
    return { done, failed, requests, error };
}
