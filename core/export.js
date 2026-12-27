// 导出译文(纯函数,不碰酒馆、不调模型):把聊天里 AI 楼的译文拼成一份纯文本,给人当小说读。
// 译文本来就按楼存在消息上,这里只是装回、取出指定标签里的内容、去掉标签。

import { assemble, blockKind, findFences, findRegions, scanTagTokens } from './segment.js';
import * as store from './store.js';

const COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
const BREAK_TAGS = new Set(['br', 'hr']);
// 这几种标签的内容是给浏览器看的代码,不是给人读的字,连内容一起去掉。
const CODE_ELEMENT_RE = /<(style|script)(?:\s[^<>]*)?>[\s\S]*?<\/\1\s*>/gi;
// 网页的 <head>(里面的 <title> 是浏览器标签页的名字)整段不要。单独出现的 <title> 只在整页网页里才去掉:
// 数据块(xml 写的状态栏之类)里叫 title 的字段是给人读的,要留着。
const HEAD_RE = /<head(?:\s[^<>]*)?>[\s\S]*?<\/head\s*>/gi;
const TITLE_RE = /<title(?:\s[^<>]*)?>[\s\S]*?<\/title\s*>/gi;
const IS_PAGE_RE = /<!doctype|<html[\s>]/i;
const DOCTYPE_RE = /<!doctype[^>]*>/gi;
const PROC_INST_RE = /<\?[\s\S]*?\?>/g; // <?xml version="1.0"?> 这类处理指令
// 表格:一格一格之间留个空,一行一行之间换行,免得去掉标签后字都连在一起。
const CELL_END = new Set(['td', 'th']);
const ROW_END = new Set(['tr']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** 标签都去掉以后,把剩下的常见字符实体还原成字(&amp; 放在最后一步之外:这里一次替换,不会二次还原)。 */
const decodeEntities = s => s.replace(/&(?:(amp|lt|gt|quot|apos|nbsp)|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi, (m, name, dec, hex) => {
    if (name) return ENTITIES[name.toLowerCase()];
    const code = dec ? Number(dec) : parseInt(hex, 16);
    try { return code > 0 ? String.fromCodePoint(code) : m; } catch { return m; }
});

/**
 * 代码块按装的东西处理:代码(css、js……)整块不要;网页(预设的状态栏、美化面板)去掉围栏,留里面给人读的字;
 * 信、歌词这类普通文字原样不动。最后把样式、脚本、标题连内容一起去掉(代码块外面的也算)。
 */
function dropPageCode(src) {
    // 每一块各自判断是不是整页网页:同一楼里既有 xml 状态栏又有网页面板时,不能因为后者就把前者的 title 字段删掉
    const clean = (piece, page) => {
        const c = piece.replace(CODE_ELEMENT_RE, '').replace(HEAD_RE, '').replace(PROC_INST_RE, '');
        return (page || IS_PAGE_RE.test(piece) ? c.replace(TITLE_RE, '') : c).replace(DOCTYPE_RE, '');
    };
    let out = '';
    let pos = 0;
    for (const f of findFences(src)) {
        if (!f.inner) continue;
        const body = src.slice(f.inner.start, f.inner.end);
        const kind = blockKind(f.info, body);
        if (kind === 'text' && !scanTagTokens(body).length) continue;
        out += clean(src.slice(pos, f.start), false) + (kind === 'code' ? '' : clean(body, kind === 'page' && IS_PAGE_RE.test(body)));
        pos = f.end;
    }
    return out + clean(src.slice(pos), false);
}

/** 去掉注释和标签,只留文字;<br> 换成换行,多余的空行压成一个。 */
export function stripMarkup(text) {
    const src = dropPageCode(String(text ?? '').replace(COMMENT_RE, ''));
    let out = '';
    let pos = 0;
    for (const t of scanTagTokens(src)) {
        out += src.slice(pos, t.start);
        const name = t.name.toLowerCase();
        const closing = src[t.start + 1] === '/';
        if (BREAK_TAGS.has(name)) out += '\n';
        else if (closing && CELL_END.has(name)) out += '　';
        else if (closing && ROW_END.has(name)) out += '\n';
        pos = t.end;
    }
    out += src.slice(pos);
    return decodeEntities(out)
        .split(/\r?\n/).map(l => l.replace(/[ \t　]+$/, '')).join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * 一楼的导出文字。
 *   fallbackTags: 这楼没有翻译记录时用哪组标签切分(当前预设勾选的那组)
 *   exportTags:   导出哪些标签里的内容;空 = 跟翻译用的那组一样
 * 返回 { text, state }:state = 'full' 全是译文 / 'partial' 部分是原文 / 'none' 全是原文。
 */
export function floorText(message, fallbackTags = [], exportTags = []) {
    const mes = String(message?.mes ?? '');
    const rec = store.getRecord(message);
    const tags = store.tagsFor(message, fallbackTags);
    const shown = rec ? assemble(mes, tags, rec.segs, { plainCut: store.usesPlainCut(message) }) : mes;
    const total = new Set(store.segFor(message, tags).units.map(u => u.fp)).size;
    const missing = store.missingUnits(message, tags).length;
    const state = missing === 0 ? 'full' : (missing < total ? 'partial' : 'none'); // 没有可译文字的楼算 full
    const want = exportTags.length ? exportTags : tags;
    const reg = findRegions(shown, want);
    const text = reg.regions.map(r => stripMarkup(shown.slice(r.start, r.end))).filter(Boolean).join('\n\n');
    return { text, state };
}

const STATE_NOTE = { full: '', partial: '(部分未翻译)', none: '(未翻译)' };

/**
 * 整个聊天的导出文本。titles:每楼前面加不加「第N章」小标题(预设自己会写标题的可以关掉)。
 * 没翻完的楼总要标出来:有小标题就跟在小标题后面,没有就单独一行放在这楼正文前面。
 * 只收 AI 楼(用户楼不收);被隐藏的旧楼照收——隐藏只是不发给模型,读的时候还是正文。
 * 返回 { text, floors, untranslated }:floors = 收进来的楼数,untranslated = 其中不是全译文的楼数。
 */
export function buildExport(chat, { fallbackTags = [], exportTags = [], title = '', titles = true } = {}) {
    const parts = [];
    let floors = 0, untranslated = 0;
    (chat || []).forEach((m, i) => {
        if (!m || m.is_user) return;
        const { text, state } = floorText(m, fallbackTags, exportTags);
        if (!text) return;
        floors++;
        if (state !== 'full') untranslated++;
        // 小标题按收进来的顺序编号(第1章、第2章……),阅读器能认成目录;关掉就只留正文和未翻译的标记
        const head = (titles ? `第${floors}章` : '') + STATE_NOTE[state];
        parts.push(head ? `${head}\n\n${text}` : text);
    });
    const head = title ? `${title}\n\n\n` : '';
    return { text: head + parts.join('\n\n\n') + (parts.length ? '\n' : ''), floors, untranslated };
}
