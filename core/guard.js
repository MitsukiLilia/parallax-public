// 美化正则认的字(纯函数,不碰酒馆)。
// 预设常用显示正则把「とき：……」「つぼみ｜……｜……」这类固定写法画成卡片。正则认的是原文里的那几个字,
// 译文把它们也翻了,正则就认不出来,卡片散成一行行文字。所以这些字和标签一样由插件保管:
// 送翻前换成占位符,模型只看得见后面的内容,收回来原样放回原位。
// 哪些字要保管不靠猜:拿正在生效的显示正则去对原文,对上的那一处里,正则源码写死的字就是。

import { remask } from './segment.js';

const LETTER_RE = /\p{L}/u;
const ESC_CLASS = new Set([...'dDwWsSbBnrtfvkpP0123456789']);
const hex = (h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } };

/**
 * 正则源码(不带两边的斜杠)里写死的字:一段段连着的字面量,按出现顺序。
 * 带量词的那个字、字符组、\s \d 这类记号都不算,遇到就断开。括号里面的照样取(分组、分支里的字也是匹配时必须对上的)。
 */
export function regexLiterals(pattern) {
    const p = String(pattern ?? '');
    const out = [];
    let run = '';
    const cut = () => { if (run.trim()) out.push(run); run = ''; };
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '\\') {
            const n = p[++i] ?? '';
            const u = n === 'u' && (p.slice(i + 1).match(/^\{([0-9a-fA-F]+)\}/) || p.slice(i + 1).match(/^([0-9a-fA-F]{4})/));
            const x = n === 'x' && p.slice(i + 1).match(/^([0-9a-fA-F]{2})/);
            if (u || x) { run += hex((u || x)[1]); i += (u || x)[0].length; }
            else if (ESC_CLASS.has(n) || n === 'u' || n === 'x' || n === 'c') cut();
            else run += n;
        } else if (c === '[') {
            cut();
            for (i++; i < p.length && p[i] !== ']'; i++) if (p[i] === '\\') i++;
        } else if (c === '(') {
            cut();
            const head = p.slice(i + 1).match(/^\?(?:[:=!]|<[=!]|<[^>]*>)/);
            if (head) i += head[0].length;
        } else if (c === ')' || c === '|' || c === '^' || c === '$' || c === '.') {
            cut();
        } else if (c === '*' || c === '+' || c === '?') {
            run = run.slice(0, -1);
            cut();
        } else if (c === '{' && /^\{\d+(?:,\d*)?\}/.test(p.slice(i))) {
            run = run.slice(0, -1);
            cut();
            i = p.indexOf('}', i);
        } else run += c;
    }
    cut();
    return out;
}

/** 「/源码/旗标」或光是源码 → { body, flags }。写法照酒馆自己的解析(utils.js regexFromString)。 */
function splitRegex(input) {
    const m = String(input ?? '').match(/(\/?)(.+)\1([a-z]*)/is);
    if (!m) return null;
    if (m[3] && !/^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/.test(m[3])) return { body: String(input), flags: '' };
    return { body: m[2], flags: m[3] };
}

let cacheKey = null;
let cacheVal = [];

/**
 * 酒馆的正则脚本 → 要拿来对原文的那些。只收:开着的、只改显示的(markdownOnly)、作用于 AI 回复的(placement 含 2)、
 * 查找式里不带宏的、而且源码里至少有一段带文字的字面量。返回 [{ re, lits, all }];all = 正则带 g(不带的只认第一处)。
 */
export function compileGuards(scripts) {
    const list = (Array.isArray(scripts) ? scripts : []).filter(s => s && !s.disabled && s.markdownOnly
        && Array.isArray(s.placement) && s.placement.includes(2) && !Number(s.substituteRegex) && typeof s.findRegex === 'string');
    const key = list.map(s => s.findRegex).join('\u0000');
    if (key === cacheKey) return cacheVal;
    const out = [];
    for (const s of list) {
        const parts = splitRegex(s.findRegex);
        if (!parts) continue;
        const lits = regexLiterals(parts.body);
        if (!lits.some(l => LETTER_RE.test(l.replace(/<[^<>]*>?/g, '')))) continue; // 只认标签的正则不用管:标签本来就由插件保管
        try {
            const flags = [...new Set(`${parts.flags.replace(/[^gimsuy]/g, '')}g`)].join('');
            out.push({ re: new RegExp(parts.body, flags), lits, all: parts.flags.includes('g') });
        } catch { /* 写坏了的正则酒馆也不会跑 */ }
    }
    cacheKey = key;
    cacheVal = out;
    return out;
}

/**
 * 原文里要保管的位置:[[start, end)],按位置排好。
 * 每条正则对上的每一处,在这一处里按顺序找它写死的字。一处里写死的字得带文字(光有符号的不算有结构),
 * 而且不能整处都是写死的字(「把某个名字标成彩色」这种正则,名字还是要翻的)。
 */
export function guardRanges(src, guards) {
    const s = String(src ?? '');
    const out = [];
    for (const g of guards || []) {
        if (!g.lits.some(l => LETTER_RE.test(l) && s.includes(l))) continue;
        let matches;
        try { matches = g.all ? [...s.matchAll(g.re)] : [s.match(new RegExp(g.re.source, g.re.flags.replace('g', '')))].filter(Boolean); }
        catch { continue; }
        for (const m of matches) {
            const text = m[0];
            const found = [];
            let cur = 0;
            for (const lit of g.lits) {
                const k = text.indexOf(lit, cur);
                if (k < 0) continue;
                const lead = lit.length - lit.trimStart().length;
                found.push([m.index + k + lead, m.index + k + lit.trimEnd().length, lit]);
                cur = k + lit.length;
            }
            const letters = found.filter(f => LETTER_RE.test(f[2].replace(/<[^<>]*>?/g, '')));
            if (!letters.length) continue;
            if (found.reduce((n, f) => n + f[2].trim().length, 0) >= text.trim().length) continue;
            // 标签本来就由插件保管,不用再记
            for (const [a, b, lit] of found) if (lit.replace(/<[^<>]*>?/g, '').trim()) out.push([a, b]);
        }
    }
    return out.sort((x, y) => x[0] - y[0]);
}

/** 给这一楼要送翻的段落加上保管位置。旧切法拆出来的小段(parts)位置对不上整楼,不处理。 */
export function guardUnits(units, mes, guards) {
    if (!guards?.length || !units?.length) return units;
    const ranges = guardRanges(mes, guards);
    if (!ranges.length) return units;
    for (const u of units) {
        if (u.parts || u.page || typeof u.start !== 'number') continue;
        const spans = [];
        for (const [a, b] of ranges) {
            const x = Math.max(a, u.start), y = Math.min(b, u.end);
            if (y > x) spans.push([x - u.start, y - u.start]);
        }
        remask(u, spans);
    }
    return units;
}
