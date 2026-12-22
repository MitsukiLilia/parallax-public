// 全局设置(extensionSettings.parallax)。读取时归一化:缺项补默认值,不整份深拷贝(保持酒馆持有的同一个对象)。

import { findLang, isBuiltinLang, resolveLang } from './prompts.js';

export const SETTINGS_KEY = 'parallax';

export const DEFAULT_SETTINGS = {
    enabled: true,
    auto: true,
    v: 3,                    // 设置版本:升级时迁移旧默认值用
    batchChars: 80000,
    sourceLang: 'ja',        // 原文语言的全局值:当前预设没单独记(presets[名].lang)时用它
    langs: [],               // 自定义语言 / 译法:[{ id, label, prompt, base }],base = 'ja' | 'en' | null(从哪份内置译法复制来的)
    exportTitles: true,      // 导出时每楼加「第N章」小标题
    presets: {},             // { <预设名>: { tags: [...], exportTags: [...], lang: <语言 id> } }
    glossary: { common: '', chars: {} }, // chars: { <角色卡键>: '...' }
    profileId: '',
    customApi: { enabled: false, baseUrl: '', apiKey: '', model: '', noThinking: false },
};

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 自定义语言归一化:格式不对的、名字或译法为空的、id 与内置语言或前面的项重复的,都丢掉。 */
function normalizeLangs(list) {
    const seen = new Set();
    return (Array.isArray(list) ? list : []).filter(l => {
        if (!isObj(l) || typeof l.id !== 'string' || !l.id || isBuiltinLang(l.id) || seen.has(l.id)) return false;
        if (typeof l.label !== 'string' || !l.label.trim() || typeof l.prompt !== 'string' || !l.prompt.trim()) return false;
        if (l.base !== 'ja' && l.base !== 'en') l.base = null;
        seen.add(l.id);
        return true;
    });
}

export function getSettings(ctx) {
    const store = ctx.extensionSettings;
    let cur = store[SETTINGS_KEY];
    if (!isObj(cur)) cur = store[SETTINGS_KEY] = {};
    // 0.1.2 之前的默认每批 6000:没改过的跟到新默认值
    if (Object.keys(cur).length && cur.v === undefined) { if (Number(cur.batchChars) === 6000) delete cur.batchChars; cur.v = 2; }
    // 0.1.5 之前的默认每批 20000:没改过的跟到新默认值
    if (cur.v === 2) { if (Number(cur.batchChars) === 20000) delete cur.batchChars; cur.v = 3; }
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (cur[k] === undefined) {
            const d = DEFAULT_SETTINGS[k];
            cur[k] = isObj(d) ? structuredClone(d) : d;
        }
    }
    if (!isObj(cur.presets)) cur.presets = {};
    if (!isObj(cur.glossary)) cur.glossary = { common: '', chars: {} };
    if (typeof cur.glossary.common !== 'string') cur.glossary.common = '';
    if (!isObj(cur.glossary.chars)) cur.glossary.chars = {};
    if (!isObj(cur.customApi)) cur.customApi = { ...DEFAULT_SETTINGS.customApi };
    for (const k of Object.keys(DEFAULT_SETTINGS.customApi)) {
        if (cur.customApi[k] === undefined) cur.customApi[k] = DEFAULT_SETTINGS.customApi[k];
    }
    const n = Math.floor(Number(cur.batchChars));
    cur.batchChars = Number.isFinite(n) && n >= 200 ? n : DEFAULT_SETTINGS.batchChars;
    cur.langs = normalizeLangs(cur.langs);
    cur.sourceLang = resolveLang(cur, cur.sourceLang).id;
    cur.exportTitles = cur.exportTitles !== false;
    return cur;
}

export function saveSettings(ctx) {
    ctx.saveSettingsDebounced?.();
}

// ── 与当前环境相关的取值 ──

/** 当前预设名;取不到返回 ''(这时标签勾选记在空名下,等同一份「无预设」配置)。 */
export function currentPresetName(ctx) {
    try { return String(ctx.getPresetManager?.()?.getSelectedPresetName?.() ?? ''); } catch { return ''; }
}

/** 本预设勾选的标签;未配置 = []。 */
export function presetTags(ctx, s = getSettings(ctx)) {
    const p = s.presets[currentPresetName(ctx)];
    return Array.isArray(p?.tags) ? p.tags.filter(t => typeof t === 'string' && t.trim()) : [];
}

/**
 * 生效的原文语言(resolveLang 的返回形状):当前预设单独记了、而且那个语言还在,就用它;否则用全局的 sourceLang。
 * 每次用的时候现取,切预设后自然生效,不监听预设切换。
 */
export function effectiveLang(ctx, s = getSettings(ctx)) {
    const id = s.presets[currentPresetName(ctx)]?.lang;
    return (typeof id === 'string' && findLang(s, id)) || resolveLang(s, s.sourceLang);
}

/** 记下当前预设选的语言(展开保留这个预设的其他字段)。 */
export function setPresetLang(ctx, s, id) {
    const name = currentPresetName(ctx);
    s.presets[name] = { ...(s.presets[name] || {}), lang: id };
}

/** 给新的自定义语言起一个 id:不与内置语言、已有的自定义语言重复。 */
export function newLangId(s) {
    const taken = new Set((s.langs || []).map(l => l.id));
    let id;
    do { id = `custom-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`; } while (taken.has(id) || isBuiltinLang(id));
    return id;
}

/** 当前角色卡:{ key, name };群聊或没打开角色时返回 null。 */
export function currentCharacter(ctx) {
    if (ctx.groupId) return null;
    const ch = ctx.characters?.[ctx.characterId];
    if (!ch?.avatar) return null;
    return { key: String(ch.avatar), name: String(ch.name || ch.avatar) };
}
