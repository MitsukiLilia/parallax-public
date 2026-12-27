// 每楼译文存取与指纹。记录在 message.extra.parallax:
//   { v: 1, src, segs: { <段落指纹>: <译文> }, missing, at, off, tags, cut?: 2, manual?: { <段落指纹>: true } }
// manual 记哪些段落的译文是用户手改的(重翻整楼时保留)。可选字段:旧记录没有它 = 没有手改段,所以记录版本不用升。
// cut 记这份译文按哪种切法存的:2 = 代码块由插件保管;没有这个字段 = v0.2.2 及以前,只按空行切,围栏混在段落里。
// 旧记录一直按旧切法显示(见 segFor),画面和以前一样,不会错位、不会丢;重翻整楼时才换成新切法(见 canRecut)。
// 译文按段落指纹存,不按序号:改了一段只有那一段要重翻;新 swipe 继承来的旧记录也只会命中「文字完全相同」的段落。
// 显示全文随时可以从 mes + segs 重新装回,不花钱。

import { assemble, hash, segment } from './segment.js';
import { tidyTranslation } from './translate.js';

export const RECORD_VERSION = 1;
const CUT = 2;

export const srcFingerprint = (mes) => hash(String(mes ?? ''));

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 取记录;没有或格式不对返回 null。 */
export function getRecord(message) {
    const r = message?.extra?.parallax;
    return isObj(r) && r.v === RECORD_VERSION && isObj(r.segs) ? r : null;
}

/** 记录是否就是这份原文的(整楼指纹一致)。 */
export const recordMatches = (message) => getRecord(message)?.src === srcFingerprint(message?.mes);

/** 装回用哪组标签:记录里留着翻译当时的那组(换了预设也能原样重建),没有才用当前的。 */
export const tagsFor = (message, fallback) => {
    const r = getRecord(message);
    return Array.isArray(r?.tags) ? r.tags : (fallback || []);
};

// 新旧切法只在有围栏、或有整段样式脚本的楼上才有差别
const CUT_MATTERS_RE = /`{3}|~{3}|<(?:style|script)[\s>]/i;

/** 有译文、而且是按旧切法存的。一段译文都没有的旧记录没什么可保的,直接用新切法。 */
export function usesPlainCut(message) {
    const rec = getRecord(message);
    return !!rec && rec.cut !== CUT && Object.keys(rec.segs).length > 0 && CUT_MATTERS_RE.test(String(message.mes ?? ''));
}

/**
 * 切分一楼,用它的译文存下时的那种切法。凡是要拿段落去对译文的地方都从这里取段落,不要直接调 segment。
 * 旧切法的段落里可能混着围栏和代码,每段多带一个 parts:真正要送翻的小段(按新切法把这一段再切开)。
 * parts 为空 = 整段是代码,本来就不用翻;还没有译文的话不算缺段。
 */
export function segFor(message, tags) {
    const mes = message?.mes;
    if (!usesPlainCut(message)) return segment(mes, tags);
    const { segs } = getRecord(message);
    const code = segment(mes, tags).paras.filter(p => p.skip === 'code');
    const seg = segment(mes, tags, { plainCut: true });
    for (const u of seg.units) {
        u.parts = code.some(c => u.start >= c.start && u.end <= c.end) ? [] : segment(u.core, []).units;
        if (!u.parts.length && typeof segs[u.fp] !== 'string') u.skip = 'code';
    }
    return { ...seg, units: seg.units.filter(u => !u.skip) };
}

/** 旧切法的楼整楼重翻时能不能换成新切法:手改过的段落在新切法里都还在才行,否则换了手改的就没了。 */
export function canRecut(message, tags) {
    if (!usesPlainCut(message)) return false;
    const now = new Set(segment(message.mes, tags).units.map(u => u.fp));
    return Object.keys(manualOf(getRecord(message))).every(fp => now.has(fp));
}

/** v0.2.2 会把译文里的围栏删掉:段落原文的首行、末行是围栏,而译文里一个围栏都没有时,补回去。不用补的返回 null。 */
export function refence(core, text) {
    const isFence = (l) => /^\s*(?:`{3,}|~{3,})[^`]*$/.test(l);
    if (String(text).split('\n').some(isFence)) return null;
    const lines = core.split('\n');
    const head = isFence(lines[0]) ? `${lines[0]}\n` : '';
    const tail = lines.length > 1 && isFence(lines.at(-1)) ? `\n${lines.at(-1)}` : '';
    return head || tail ? head + text + tail : null;
}

/** 当前原文里还没有译文的段落(按指纹去重)。 */
export function missingUnits(message, tags) {
    const segs = getRecord(message)?.segs || {};
    const seen = new Set();
    const out = [];
    for (const u of segFor(message, tags).units) {
        if (seen.has(u.fp) || typeof segs[u.fp] === 'string') continue;
        seen.add(u.fp);
        out.push(u);
    }
    return out;
}

function liveFps(message, tags, recut = false) {
    return new Set((recut ? segment(message?.mes, tags) : segFor(message, tags)).units.map(u => u.fp));
}

/**
 * 写入:把新译文并进记录,顺手清掉对不上当前原文任何段落的旧条目,重算缺段数。
 * results: Map<fp, text> 或普通对象。只收当前原文里确实存在的段落;同一段已有译文的会被新的盖掉。
 * recut:旧切法的记录这次换成新切法(整楼重翻)。
 * 返回写入后的记录。
 */
export function writeResults(message, tags, results, { keepOff = false, recut = false } = {}) {
    if (!isObj(message.extra)) message.extra = {};
    const old = getRecord(message);
    const plain = usesPlainCut(message) && !recut;
    const live = liveFps(message, tags, recut);
    const segs = {};
    if (old) for (const [fp, t] of Object.entries(old.segs)) if (live.has(fp) && typeof t === 'string') segs[fp] = t;
    const entries = results instanceof Map ? [...results] : Object.entries(results || {});
    for (const [fp, t] of entries) if (live.has(fp) && typeof t === 'string' && t) segs[fp] = t;
    const missing = [...live].filter(fp => !(fp in segs)).length;
    // 手改标记和 segs 同一个规矩:那一段的译文还在就留着,原文那一段没了就一起清掉。这里只保留,不新增。
    const manual = {};
    for (const [fp, on] of Object.entries(manualOf(old))) if (on === true && fp in segs) manual[fp] = true;
    const rec = {
        v: RECORD_VERSION,
        src: srcFingerprint(message.mes),
        segs,
        missing,
        at: Date.now(),
        off: keepOff ? !!old?.off : false,
        tags: [...(tags || [])],
    };
    // 旧切法的译文一段都没留下(原文整个换了):按新切法重算
    if (plain && !Object.keys(segs).length) return writeResults(message, tags, results, { keepOff, recut: true });
    if (!plain) rec.cut = CUT;
    if (Object.keys(manual).length) rec.manual = manual;
    message.extra.parallax = rec;
    return rec;
}

// ── 手改的段落 ──

const manualOf = (rec) => (isObj(rec?.manual) ? rec.manual : {});

/** 这一段的译文是不是用户手改的。 */
export const isManual = (message, fp) => manualOf(getRecord(message))[fp] === true;

/**
 * 保存一段手改的译文。text 是已还原占位符的文字(和 segs 里存的一样)。
 * 收拾后(去首尾空白、段内空行压成换行,和模型译文同一个规矩;整块的网页里空行有用,只去首尾空白)与现有译文不同才写入并标成手改,返回 true;
 * 文字没变、是空的、这一楼没有记录、或这一段已不在当前原文里:什么都不改,返回 false。
 */
export function saveManual(message, tags, fp, text) {
    const rec = getRecord(message);
    const t = tidyTranslation(text);
    if (!rec || !t || (typeof rec.segs[fp] === 'string' && tidyTranslation(rec.segs[fp]) === t)) return false;
    const { units } = segFor(message, tags);
    const live = new Set(units.map(u => u.fp));
    if (!live.has(fp)) return false;
    rec.segs[fp] = units.find(u => u.fp === fp).page ? String(text).trim() : t;
    rec.manual = { ...manualOf(rec), [fp]: true };
    rec.missing = [...live].filter(f => typeof rec.segs[f] !== 'string').length;
    rec.at = Date.now();
    return true;
}

/** 清掉这些段落的手改标记(译文不动)。返回有没有清掉什么。 */
export function clearManual(message, fps) {
    const rec = getRecord(message);
    if (!isObj(rec?.manual)) return false;
    let changed = false;
    for (const fp of fps || []) if (fp in rec.manual) { delete rec.manual[fp]; changed = true; }
    if (!Object.keys(rec.manual).length) delete rec.manual;
    return changed;
}

/**
 * 原文变了(编辑、新 swipe 继承了旧记录)时的核对:不调模型,只清旧条目、重算缺段数。
 * 记录本来就对得上时什么都不改,返回 false。
 */
export function reconcile(message, fallbackTags) {
    const old = getRecord(message);
    if (!old || old.src === srcFingerprint(message.mes)) return false;
    writeResults(message, tagsFor(message, fallbackTags), null, { keepOff: true });
    return true;
}

/**
 * 按记录重建显示:写或删 message.extra.display_text。
 * 用户切到看原文(off)、一段都没翻成、装回结果与原文相同时,不写 display_text。
 * 返回 { changed, shown }:changed = display_text 有没有变,shown = 现在是否在显示译文。
 */
export function renderDisplay(message, fallbackTags) {
    const rec = getRecord(message);
    if (!rec) return { changed: false, shown: false };
    if (!isObj(message.extra)) message.extra = {};
    const before = message.extra.display_text;
    let next;
    if (!rec.off && Object.keys(rec.segs).length) {
        const text = assemble(message.mes, tagsFor(message, fallbackTags), rec.segs, { plainCut: usesPlainCut(message) });
        if (text !== String(message.mes ?? '')) next = text;
    }
    if (next === undefined) delete message.extra.display_text;
    else message.extra.display_text = next;
    return { changed: before !== next, shown: next !== undefined };
}

/** 有可显示的译文吗(不管当前是否在看原文)。 */
export function hasTranslation(message) {
    const rec = getRecord(message);
    return !!rec && Object.keys(rec.segs).length > 0;
}

/** 切换原文 / 译文显示,不调模型。返回切换后是否在显示译文。 */
export function setOff(message, off, fallbackTags) {
    const rec = getRecord(message);
    if (!rec) return false;
    rec.off = !!off;
    return renderDisplay(message, fallbackTags).shown;
}

/**
 * 清除整个聊天的译文:删 extra.parallax 和 extra.display_text。返回被清的楼号。
 * 各 swipe 存档(swipe_info[].extra)里的也一并删,否则切回旧 swipe 时酒馆会把它们装回来。
 */
export function clearChat(chat) {
    const touched = [];
    const strip = (extra) => {
        if (!isObj(extra)) return false;
        const had = extra.parallax !== undefined || extra.display_text !== undefined;
        delete extra.parallax;
        delete extra.display_text;
        return had;
    };
    (chat || []).forEach((m, i) => {
        let had = strip(m?.extra);
        if (Array.isArray(m?.swipe_info)) for (const info of m.swipe_info) had = strip(info?.extra) || had;
        if (had) touched.push(i);
    });
    return touched;
}
