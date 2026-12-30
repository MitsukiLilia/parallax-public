// 触发门闸与任务队列。
// 门闸:只有「正常生成、没被停、AI 楼、有正文」的渲染事件才自动翻;每次没翻都留一句原因给面板。
// 队列:同一时间只跑一个任务;写回前核对聊天、楼层、swipe、原文指纹,对不上就只存仍然对得上的段落或整个丢弃。
// 重翻(整楼 / 单段)也走这条队列,只是段落按任务带的指纹集合取,不按「缺哪段」取。

import { getSettings, presetTags, currentCharacter, effectiveLang } from './settings.js';
import { callLLM, llmOptsFrom } from './llm.js';
import { mergeGlossary, translateUnits } from './translate.js';
import { assemble, segment } from './segment.js';
import { compileGuards, guardUnits } from './guard.js';
import * as store from './store.js';
import { status, emitChange, pushNotice } from './bus.js';

export const config = { saveDelay: 60 };

const env = {
    getCtx: () => globalThis.SillyTavern.getContext(),
    redraw: null,          // (ctx, mesId) => boolean:重画一楼(updateMessageBlock + 按钮状态),返回是否真的动了页面
    afterNotify: null,     // (mesId) => void:通知发完、display_text 放回之后(刷新按钮用)
    renderedIds: null,     // () => number[]:当前已渲染到页面上的楼号
    call: null,            // 测试用:替换模型调用 (ctx, system, user, settings) => Promise<string>
    regexScripts: null,    // (ctx) => 酒馆里正在生效的正则脚本:美化正则认的字由插件保管,不送翻(见 guard.js)
};
export function configure(opts) { Object.assign(env, opts); }

// 最近一次真实生成(dryRun 的不算:酒馆算 token 时也会发 dryRun 的开始事件,不能让它冲掉状态)
const gen = { type: null, stopped: false };
let selfDepth = 0;   // >0 = 我们自己的翻译请求在飞
let epoch = 0;       // 切聊天、清除译文时 +1,在途任务的写回随之作废
const queue = [];
let running = null;
let idleWaiters = [];
const reasons = new Map(); // mesId → 最近一次没自动翻的原因(只存内存,切聊天清空)
let saveTimer = null;

const ctxNow = () => env.getCtx();
export const chatIdOf = (ctx) => String(ctx.getCurrentChatId?.() ?? ctx.chatId ?? '');
const isAiFloor = (m) => !!m && !m.is_user && !m.is_system;
const onlyEllipsis = (mes) => {
    const t = String(mes ?? '').replace(/\s+/g, '');
    return !t || /^(?:\.|…|。|・|‥)+$/.test(t);
};

/** 当前选用的标签;已有译文的楼沿用翻译当时的那组,免得换了勾选之后旧段落对不上。 */
function tagsForFloor(ctx, m) {
    return store.hasTranslation(m) ? store.tagsFor(m, presetTags(ctx)) : presetTags(ctx);
}

/**
 * 排一次保存。优先交给酒馆自己的防抖保存(saveMetadataDebounced,存的是整本聊天):切聊天时酒馆会撤掉它。
 * 自己定时直接调 saveChat 有个空档——切聊天途中「聊天已清空、文件名已指向新聊天、内容还没读回来」,
 * 定时器落在这里会把空聊天写进新聊天的文件。没有防抖保存可用时才自己定时,到点先核对还是不是排队时那个聊天。
 */
export function scheduleSave() {
    const ctx = ctxNow();
    if (typeof ctx.saveMetadataDebounced === 'function') {
        try { ctx.saveMetadataDebounced(); } catch (err) { console.warn('[Parallax] 保存排队失败', err); }
        return;
    }
    const chatId = chatIdOf(ctx);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        const now = ctxNow();
        if (chatIdOf(now) !== chatId || !now.chat?.length) return; // 聊天换了或正空着:不存
        try { now.saveChat?.(); } catch (err) { console.warn('[Parallax] 保存失败', err); }
    }, config.saveDelay);
}

// 正在补发「这一楼刚被重画」通知的楼:mesId → Promise。见 notifyRedrawn。
const notifying = new Map();
const renotify = new Set();

function redraw(ctx, mesId) {
    let drawn = false;
    try { drawn = !!env.redraw?.(ctx, mesId); } catch (err) { console.warn('[Parallax] 重画失败', err); }
    if (drawn) notifyRedrawn(ctx, mesId);
}

/**
 * 重画之后通知别的扩展「这一楼的正文刚被换过」(MESSAGE_UPDATED,酒馆在用户编辑完一楼之后发的也是它)。
 * updateMessageBlock 会把正文区整个换掉,靠渲染事件在正文里生成界面的扩展(把代码块变成面板的那类)不知道要重做,
 * 面板就会退回成一大段源码。
 *
 * 通知期间 display_text 留在消息上:有的扩展收到通知会按消息数据把这一楼再画一遍,
 * 那时候数据上没有译文,它画出来的就是原文(v0.1.1 把 display_text 临时拿开,撞的就是这个)。
 * 反过来,酒馆自带的翻译扩展在这个事件上见到 display_text 就当成「自己的旧译文过期了」而删掉并用原文重画。
 * 所以不整批发,而是按顺序一个一个叫监听器(见 dispatchUpdated):谁把 display_text 删了,当场按记录放回并重画,
 * 排在它后面的扩展拿到的仍是译文。本模块自己的 MESSAGE_UPDATED 监听在通知期间跳过这一楼。
 */
function notifyRedrawn(ctx, mesId) {
    const ev = (ctx.eventTypes ?? ctx.event_types)?.MESSAGE_UPDATED;
    const m = ctx.chat?.[mesId];
    if (!ev || !ctx.eventSource?.emit || !m) return;
    if (notifying.has(mesId)) { renotify.add(mesId); return; } // 通知还没发完又重画了一次:发完再补一发
    const myEpoch = epoch;
    const alive = () => myEpoch === epoch && ctxNow().chat?.[mesId] === m;
    const p = Promise.resolve()
        .then(() => dispatchUpdated(ctx, ev, mesId, m, alive))
        .catch(err => console.warn('[Parallax] 重画通知失败', err))
        .finally(() => {
            notifying.delete(mesId);
            // 聊天没换、还是那条消息:最后再按记录核对一次(不通知)
            if (alive()) restoreIfWiped(m, mesId);
            try { env.afterNotify?.(mesId); } catch { /* 按钮刷新失败不要紧 */ }
            if (renotify.delete(mesId) && alive()) notifyRedrawn(ctxNow(), mesId);
            if (!notifying.size) settle();
        });
    notifying.set(mesId, p);
}

/** 记录说该显示译文、消息上却没有 display_text(被别处删了):按记录放回并重画,不再通知。返回是否动了。 */
function restoreIfWiped(m, mesId) {
    const rec = store.getRecord(m);
    if (!rec || rec.off || m.extra?.display_text !== undefined) return false;
    const now = ctxNow();
    if (!store.renderDisplay(m, presetTags(now)).shown) return false;
    try { env.redraw?.(now, mesId); } catch (err) { console.warn('[Parallax] 重画失败', err); }
    scheduleSave();
    return true;
}

/**
 * 按酒馆事件总线的规矩(顺序、逐个等待、单个出错不影响后面的)把 MESSAGE_UPDATED 发给每个监听器,
 * 每叫完一个就核对一次 display_text。拿不到监听器列表时退回整批发送:那时只能把 display_text 临时拿开,
 * 发完由 notifyRedrawn 的收尾放回。
 */
async function dispatchUpdated(ctx, ev, mesId, m, alive) {
    const list = ctx.eventSource.events?.[ev];
    if (!Array.isArray(list)) {
        if (m.extra?.display_text !== undefined) delete m.extra.display_text;
        await ctx.eventSource.emit(ev, mesId);
        return;
    }
    for (const fn of list.slice()) {
        if (typeof fn !== 'function') continue;
        try { await fn.call(ctx.eventSource, mesId); } catch (err) { console.error('[Parallax] 别的扩展处理重画通知时出错', err); }
        if (!alive()) return;
        restoreIfWiped(m, mesId);
    }
}

/** 译文是否在显示:通知期间 display_text 可能被别的扩展删掉、还没来得及放回,那段时间按记录算。 */
function isShown(m, mesId) {
    const rec = store.getRecord(m);
    if (!rec || rec.off) return false;
    return m.extra?.display_text !== undefined || notifying.has(mesId);
}

function note(mesId, msg) {
    reasons.set(mesId, msg);
    status.skip = { ts: Date.now(), mesId, msg };
    emitChange();
}
export const reasonFor = (mesId) => reasons.get(Number(mesId)) || '';

// 自己的模型调用都从这里过,只用来计数。三条调用路径(独立 API / 连接配置 / generateRaw)都不发
// GENERATION_STARTED,所以翻译途中开始的生成一定是用户发起的,照常自动翻译、排在当前任务后面。
async function selfCall(fn) {
    selfDepth++;
    try { return await fn(); } finally { selfDepth--; }
}
export const isSelfCalling = () => selfDepth > 0;

/** 为什么不自动翻;返回 null = 可以翻。 */
export function autoBlockReason(ctx, mesId, type) {
    const s = getSettings(ctx);
    if (!s.enabled) return '总开关已关';
    if (!s.auto) return '自动翻译已关';
    const m = ctx.chat?.[mesId];
    if (!m) return '楼层不存在';
    if (m.is_user) return '用户楼不自动翻译';
    if (m.is_system) return '系统楼不自动翻译';
    if (type === 'first_message') return '开场白只手动翻译';
    if (type === 'quiet' || gen.type === 'quiet') return '后台生成(quiet)不自动翻译';
    if (gen.stopped) return '这次生成被手动停止了';
    if (onlyEllipsis(m.mes)) return '正文为空或只有省略号';
    if (segment(m.mes, tagsForFloor(ctx, m)).mode === 'none') return '这楼没找到勾选的标签';
    return null;
}

// ── 重建显示(不调模型) ──

/**
 * 按记录重建一楼的显示。原文变过的先核对(清旧条目、重算缺段)。
 * force:就算 display_text 没变也重画(酒馆刚用原文画过这一楼的情况)。
 */
export function refreshFloor(ctx, mesId, { force = false } = {}) {
    const m = ctx.chat?.[mesId];
    if (!m || !store.getRecord(m)) return false;
    const reconciled = store.reconcile(m, presetTags(ctx));
    const { changed, shown } = store.renderDisplay(m, presetTags(ctx));
    if (changed || (force && shown) || reconciled) redraw(ctx, mesId);
    if (changed || reconciled) scheduleSave();
    return changed;
}

// ── 队列 ──

// 重翻任务的键带上「要重翻哪些段落」:它和同一楼的普通任务(只翻缺的段落)要做的事不一样,
// 谁也不能把谁当成重复任务吞掉;同一组段落的重翻连点两次才算重复。
const taskKey = (chatId, mesId, m, redo) =>
    `${chatId}|${mesId}|${m.swipe_id ?? 0}|${store.srcFingerprint(m.mes)}${redo ? `|redo:${[...redo].sort().join(',')}` : ''}`;

/**
 * 入队一楼。mode: 'auto' | 'manual' | 'fill' | 'bulk'(成批补翻) | 'redo'(重翻)。同键任务不重复入队。返回是否入队。
 * 重翻任务另带:
 *   redo: Set<段落指纹>,要重翻的段落。任务按它取段落,不看缺不缺;旧译文留到新译文写回的那一刻才被盖掉,所以失败时旧的还在。
 *   recut: 旧切法的楼这次换成新切法(整楼重翻;redo 里的指纹也是新切法的)。
 *   overwriteManual: 手改过的段落也照翻,成功后清掉手改标记(「重翻此段」:用户点名要重翻这一段)。
 *   onDone(written: Set<fp>): 任务结束(成功、失败、被丢弃、被撤掉)时叫一次,written 是真的写进去的段落。
 */
export function enqueue(ctx, mesId, mode = 'manual', { redo = null, recut = false, overwriteManual = false, onDone = null } = {}) {
    const m = ctx.chat?.[mesId];
    if (!m) return false;
    const chatId = chatIdOf(ctx);
    const key = taskKey(chatId, mesId, m, redo);
    if (running?.key === key || queue.some(t => t.key === key)) return false;
    queue.push({ key, chatId, mesId, swipeId: m.swipe_id ?? 0, src: store.srcFingerprint(m.mes), mode, epoch, redo, recut, overwriteManual, onDone });
    status.queued = queue.length;
    emitChange();
    pump();
    return true;
}

const NOTHING = new Set();
function finish(task) {
    try { task.onDone?.(task.written || NOTHING); } catch (err) { console.warn('[Parallax] 任务收尾回调失败', err); }
}

/** 把排队中符合条件的任务撤掉(等结果的一方照样收到「什么都没写」)。返回撤掉的数量。 */
function dropQueued(pred) {
    let n = 0;
    for (let i = queue.length - 1; i >= 0; i--) {
        if (!pred(queue[i])) continue;
        finish(queue.splice(i, 1)[0]);
        n++;
    }
    status.queued = queue.length;
    return n;
}

function pump() {
    if (running) return;
    const next = queue.shift();
    status.queued = queue.length;
    if (!next) { settle(); return; }
    running = next;
    runTask(next)
        .catch(err => { console.warn('[Parallax] 任务异常', err); status.busy = null; status.last = { ts: Date.now(), mesId: next.mesId, kind: 'error', missing: 0, msg: String(err?.message || err) }; })
        .finally(() => { running = null; finish(next); emitChange(); pump(); });
}

/** 队列跑空、通知也都发完了,才放行等待的人。 */
function settle() {
    if (running || queue.length || notifying.size) return;
    const w = idleWaiters; idleWaiters = [];
    for (const fn of w) fn();
}

/** 等队列跑空、重画通知发完(测试与面板用)。 */
export function whenIdle() {
    if (!running && !queue.length && !notifying.size) return Promise.resolve();
    return new Promise(r => idleWaiters.push(r));
}
export const currentTask = () => running;

function defaultCall(ctx, system, user, s) {
    return callLLM(ctx, system, user, llmOptsFrom(s, ctx));
}

async function runTask(task) {
    if (task.epoch !== epoch) return;
    const ctx = ctxNow();
    const s = getSettings(ctx);
    if (chatIdOf(ctx) !== task.chatId) return;
    const m = ctx.chat?.[task.mesId];
    // 排队期间楼被改了:这份任务已经过期,新的事件会按新原文另行入队
    if (!m || store.srcFingerprint(m.mes) !== task.src || (m.swipe_id ?? 0) !== task.swipeId) return;
    const tags = tagsForFloor(ctx, m);
    const seg = task.recut ? segment(m.mes, tags) : store.segFor(m, tags);
    if (seg.mode === 'none') {
        note(task.mesId, '这楼没找到勾选的标签');
        status.last = { ts: Date.now(), mesId: task.mesId, kind: 'error', missing: 0, msg: '这楼没找到勾选的标签' };
        return;
    }
    const keepOff = task.mode === 'fill' || task.mode === 'bulk' || task.mode === 'redo';
    // 重翻:按任务带的指纹集合取段落(这些段落本来有译文,missingUnits 里找不到它们)。
    // 整楼重翻不碰手改过的段落:入队之后才手改的也算,所以到这里再筛一次。
    const units = task.redo
        ? seg.units.filter(u => task.redo.has(u.fp) && (task.overwriteManual || !store.isManual(m, u.fp)))
        : store.missingUnits(m, tags);
    if (!units.length) {
        if (task.redo) return;
        if (!store.getRecord(m) && !seg.units.length) {
            status.last = { ts: Date.now(), mesId: task.mesId, kind: 'ok', missing: 0, msg: '这楼没有需要翻译的文字' };
            return;
        }
        store.writeResults(m, tags, null, { keepOff });
        store.renderDisplay(m, tags);
        redraw(ctx, task.mesId);
        scheduleSave();
        status.last = { ts: Date.now(), mesId: task.mesId, kind: 'ok', missing: 0, msg: '' };
        return;
    }
    const ch = currentCharacter(ctx);
    const glossary = mergeGlossary(s.glossary.common, ch ? s.glossary.chars[ch.key] : '');
    status.busy = { mesId: task.mesId, batch: 0, batches: 0, retry: false };
    emitChange(); // 按钮的进行态由订阅 bus 的一方更新,不重画正文
    const call = (system, user) => selfCall(() => (env.call || defaultCall)(ctx, system, user, s));
    // 语言在任务开始时取:当前预设记的那个,没有就用全局的
    const lang = effectiveLang(ctx, s);
    // 旧切法的段落里可能混着围栏和代码:拆成小段去翻,回来再拼回那一段,围栏和代码原样在原位
    const sent = units.flatMap(u => u.parts || [u]);
    try { guardUnits(sent, m.mes, compileGuards(env.regexScripts?.(ctx))); }
    catch (err) { console.warn('[Parallax] 读取美化正则失败,这次照普通文字翻', err); }
    const res = await translateUnits(sent, {
        call, prompt: lang.prompt, lang: lang.residue, glossary, batchChars: s.batchChars,
        settled: Math.max(0, seg.units.length - units.length),
        onProgress: (p) => { status.busy = { mesId: task.mesId, batch: p.batch, batches: p.batches, retry: p.retry }; emitChange(); },
    });
    status.busy = null;
    const fresh = new Map();
    const pieces = Object.fromEntries(res.done);
    for (const u of units) {
        const parts = u.parts || [u];
        if (!parts.every(p => p.fp in pieces)) continue;
        // 重翻时模型把原文原样交了回来:已有的译文比原文强,不盖
        const old = task.redo ? store.getRecord(m)?.segs[u.fp] : undefined;
        if (parts.length && typeof old === 'string' && old !== u.core && parts.every(p => pieces[p.fp] === p.core)) continue;
        fresh.set(u.fp, u.parts ? assemble(u.core, [], pieces) : pieces[u.fp]);
    }
    // 旧切法的代码块可能跨好几段。重翻的这段把围栏带回来了,同一楼里别的段落丢掉的围栏也一起补上,免得只剩半边
    if (units.some(u => fresh.has(u.fp) && store.refence(u.core, ''))) {
        for (const u of seg.units) {
            const old = store.getRecord(m)?.segs[u.fp];
            if (!u.parts || fresh.has(u.fp) || store.isManual(m, u.fp) || typeof old !== 'string') continue;
            const fixed = store.refence(u.core, old);
            if (fixed) fresh.set(u.fp, fixed);
        }
    }

    // ── 写回前核对 ──
    const ctx2 = ctxNow();
    if (task.epoch !== epoch || chatIdOf(ctx2) !== task.chatId) {
        status.last = { ts: Date.now(), mesId: task.mesId, kind: 'discarded', missing: 0, msg: '聊天已切换,本次译文已丢弃' };
        return;
    }
    const m2 = ctx2.chat?.[task.mesId];
    if (!m2) {
        status.last = { ts: Date.now(), mesId: task.mesId, kind: 'discarded', missing: 0, msg: '楼层已不在,本次译文已丢弃' };
        return;
    }
    const intact = store.srcFingerprint(m2.mes) === task.src && (m2.swipe_id ?? 0) === task.swipeId;
    const tags2 = intact ? tags : tagsForFloor(ctx2, m2);
    // 翻译期间用户手改了其中的段落:手改的优先,模型的结果不盖上去(「重翻此段」是用户点名要盖的,除外)
    const done = task.overwriteManual ? fresh : new Map([...fresh].filter(([fp]) => !store.isManual(m2, fp)));
    if (!intact) {
        // 原文变了:按段落指纹存本来就安全,只存仍然对得上的段落
        const live = new Set(store.segFor(m2, tags2).units.map(u => u.fp));
        if (![...done.keys()].some(fp => live.has(fp))) {
            status.last = { ts: Date.now(), mesId: task.mesId, kind: 'discarded', missing: 0, msg: '翻译期间这楼的原文变了,译文没有可用的段落' };
            return;
        }
    }
    // 重翻没成的段落不在 done 里,writeResults 只盖 done 里有的:旧译文原样留着
    // 换切法要等每一段都有着落(翻成了,或新旧切法里是同一段、有旧译文):差一段就还按旧切法存,免得那一段变回原文
    const recut = task.recut && intact && store.canRecut(m2, tags2)
        && seg.units.every(u => done.has(u.fp) || typeof store.getRecord(m2).segs[u.fp] === 'string');
    const rec = store.writeResults(m2, tags2, done, { keepOff, recut });
    if (task.overwriteManual) store.clearManual(m2, done.keys());
    task.written = new Set([...done.keys()].filter(fp => typeof rec.segs[fp] === 'string'));
    store.renderDisplay(m2, tags2);
    redraw(ctx2, task.mesId);
    scheduleSave();
    const got = task.recut ? task.written : done;
    const kept = task.redo ? new Set(units.map(u => u.fp).filter(fp => !got.has(fp))).size : 0;
    const keptMsg = kept ? `有 ${kept} 段没重翻成,旧译文保留` : '';
    const kind = res.error ? 'error' : (rec.missing ? 'partial' : 'ok');
    status.last = { ts: Date.now(), mesId: task.mesId, kind, missing: rec.missing, msg: res.error || keptMsg, requests: res.requests };
    if (res.error) pushNotice(`第 ${task.mesId + 1} 楼翻译失败:${res.error}`);
    else if (kept) pushNotice(`第 ${task.mesId + 1} 楼${keptMsg}`);
    // 成批补翻时调用本身失败(网络、鉴权、额度):后面的多半也一样,别一楼一楼撞下去
    if (res.error && task.mode === 'bulk') {
        const dropped = cancelQueued('bulk');
        if (dropped) pushNotice(`已停止补翻,剩下 ${dropped} 楼没翻`);
    }
}

// ── 手动操作 ──

export function latestAiFloor(ctx) {
    const chat = ctx.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) if (isAiFloor(chat[i])) return i;
    return -1;
}

/** 翻译一楼(只翻没有译文的段落;已有的不重花钱)。 */
export function translateFloor(ctx, mesId) {
    const s = getSettings(ctx);
    if (!s.enabled) { pushNotice('Parallax 已关闭'); return false; }
    const m = ctx.chat?.[mesId];
    if (!m) return false;
    if (store.getRecord(m)?.off) { store.setOff(m, false, presetTags(ctx)); redraw(ctx, mesId); scheduleSave(); }
    return enqueue(ctx, mesId, 'manual');
}

/** 这个聊天里还有没翻完的 AI 楼(用户楼不算;被隐藏的旧楼算——隐藏只是不发给模型)。返回楼号。 */
export function untranslatedFloors(ctx) {
    const out = [];
    (ctx.chat || []).forEach((m, i) => {
        if (!m || m.is_user || onlyEllipsis(m.mes)) return;
        const tags = tagsForFloor(ctx, m);
        if (segment(m.mes, tags).mode === 'none') return;
        if (store.missingUnits(m, tags).length) out.push(i);
    });
    return out;
}

/** 把没翻完的楼全部排进队列(已有的译文不重翻,正在看原文的楼不替用户切回译文)。返回入队的楼数。 */
export function translateAllMissing(ctx) {
    if (!getSettings(ctx).enabled) { pushNotice('Parallax 已关闭'); return 0; }
    let n = 0;
    for (const i of untranslatedFloors(ctx)) if (enqueue(ctx, i, 'bulk')) n++;
    return n;
}

/** 撤掉还在排队的任务(正在翻的那一楼照常翻完)。mode 给了就只撤这一类。返回撤掉的数量。 */
export function cancelQueued(mode) {
    const n = dropQueued(t => !mode || t.mode === mode);
    emitChange();
    return n;
}

// ── 重翻与手改 ──

/** 整楼重翻会动哪些段落:fps = 没手改过的段落(去重),manual = 手改过、会保留的段数。没有译文的楼两样都是空。 */
export function redoPlan(ctx, mesId) {
    const m = ctx.chat?.[mesId];
    if (!m || !store.hasTranslation(m)) return { fps: [], manual: 0 };
    const tags = tagsForFloor(ctx, m);
    const recut = store.canRecut(m, tags);
    const all = [...new Set((recut ? segment(m.mes, tags) : store.segFor(m, tags)).units.map(u => u.fp))];
    const fps = all.filter(fp => !store.isManual(m, fp));
    return { fps, manual: all.length - fps.length, ...(recut && { recut }) };
}

/** 重翻一楼里没手改过的全部段落,新译文盖掉旧的;没翻成的段落旧译文保留。返回是否入队。 */
export function retranslateFloor(ctx, mesId) {
    if (!getSettings(ctx).enabled) { pushNotice('Parallax 已关闭'); return false; }
    const { fps, recut = false } = redoPlan(ctx, mesId);
    if (!fps.length) return false;
    return enqueue(ctx, mesId, 'redo', { redo: new Set(fps), recut });
}

/** 只重翻一段(手改过的也照翻,成功后清掉手改标记)。返回 Promise<boolean>:这一段有没有换上新译文。 */
export function retranslateSeg(ctx, mesId, fp) {
    return new Promise((resolve) => {
        if (!getSettings(ctx).enabled) { pushNotice('Parallax 已关闭'); resolve(false); return; }
        const queued = enqueue(ctx, mesId, 'redo', { redo: new Set([fp]), overwriteManual: true, onDone: (written) => resolve(written.has(fp)) });
        if (!queued) resolve(false);
    });
}

/** 保存一段手改的译文(文字没变就什么都不做)。返回有没有写入。 */
export function saveManualSeg(ctx, mesId, fp, text) {
    const m = ctx.chat?.[mesId];
    if (!m) return false;
    store.reconcile(m, presetTags(ctx));
    const tags = store.tagsFor(m, presetTags(ctx));
    if (!store.saveManual(m, tags, fp, text)) return false;
    store.renderDisplay(m, tags);
    redraw(ctx, mesId);
    scheduleSave();
    emitChange();
    return true;
}

/** 有译文但正在看原文的楼:切回译文(进入按段编辑态之前用)。已经在显示译文就什么都不做。 */
export function showTranslation(ctx, mesId) {
    const m = ctx.chat?.[mesId];
    if (!m || !store.getRecord(m)?.off) return;
    store.setOff(m, false, presetTags(ctx));
    redraw(ctx, mesId);
    scheduleSave();
}

/** 无条件把一楼按当前数据重画一遍(按段编辑态结束后用:期间被推迟的重画都在这里补上)。 */
export function repaintFloor(ctx, mesId) {
    const m = ctx.chat?.[mesId];
    if (!m) return;
    if (store.getRecord(m)) {
        const reconciled = store.reconcile(m, presetTags(ctx));
        const { changed } = store.renderDisplay(m, presetTags(ctx));
        if (changed || reconciled) scheduleSave();
    }
    redraw(ctx, mesId);
}

/** 每楼按钮:译文在显示 → 看原文;有译文在看原文 → 切回译文;没有译文 → 翻译。 */
export function toggleFloor(ctx, mesId) {
    const m = ctx.chat?.[mesId];
    if (!m) return 'none';
    if (store.hasTranslation(m)) {
        store.reconcile(m, presetTags(ctx));
        const rec = store.getRecord(m);
        const showing = isShown(m, mesId);
        if (showing) { store.setOff(m, true, presetTags(ctx)); redraw(ctx, mesId); scheduleSave(); return 'original'; }
        if (store.hasTranslation(m)) { store.setOff(m, false, presetTags(ctx)); redraw(ctx, mesId); scheduleSave(); return 'translated'; }
    }
    return translateFloor(ctx, mesId) ? 'translating' : 'none';
}

/** 一楼当前的显示状态,给按钮和面板用。 */
export function floorState(ctx, mesId) {
    const m = ctx.chat?.[mesId];
    if (!m) return { busy: false, has: false, shown: false, missing: 0 };
    const rec = store.getRecord(m);
    const busy = (running && running.mesId === mesId && running.chatId === chatIdOf(ctx)) || queue.some(t => t.mesId === mesId);
    return {
        busy: !!busy,
        has: store.hasTranslation(m),
        shown: isShown(m, mesId),
        missing: rec?.src === store.srcFingerprint(m.mes) && !store.usesPlainCut(m) ? rec.missing : (rec ? store.missingUnits(m, store.tagsFor(m, presetTags(ctx))).length : 0),
    };
}

/** 清除本聊天全部译文:作废在途任务、清空队列、删记录、重画。 */
export function clearChatTranslations(ctx) {
    epoch++;
    dropQueued(() => true);
    const touched = store.clearChat(ctx.chat);
    for (const i of touched) redraw(ctx, i);
    scheduleSave();
    emitChange();
    return touched.length;
}

// ── 事件 ──

export function onGenerationStarted(type, _params, dryRun) {
    if (dryRun) return;
    gen.type = type ?? null;
    gen.stopped = false;
}
export function onGenerationStopped() { gen.stopped = true; }
export function onGenerationEnded() { /* 状态保留到下一次开始:渲染事件可能在结束事件之后才到 */ }

export function onCharacterMessageRendered(mesId, type) {
    const ctx = ctxNow();
    const id = Number(mesId);
    if (!Number.isInteger(id) || !ctx.chat?.[id]) return;
    refreshFloor(ctx, id); // 新 swipe 继承的旧记录、续写后的原文变化,先按指纹核对
    const why = autoBlockReason(ctx, id, type);
    if (why) { note(id, why); return; }
    const m = ctx.chat[id];
    if (!store.missingUnits(m, tagsForFloor(ctx, m)).length && store.hasTranslation(m)) return;
    reasons.delete(id);
    enqueue(ctx, id, 'auto');
}

/** 切 swipe:有对得上的译文就直接重建;正在生成的新 swipe 什么都不做,等渲染事件。 */
export function onMessageSwiped(mesId) {
    const ctx = ctxNow();
    const id = Number(mesId);
    const m = ctx.chat?.[id];
    if (!m) return;
    if (Array.isArray(m.swipes) && Number(m.swipe_id) >= m.swipes.length) return;
    refreshFloor(ctx, id, { force: true });
}

function maybeFill(ctx, id) {
    const s = getSettings(ctx);
    const m = ctx.chat?.[id];
    if (!s.enabled || !s.auto || !isAiFloor(m) || !store.hasTranslation(m)) return;
    if (store.missingUnits(m, tagsForFloor(ctx, m)).length) enqueue(ctx, id, 'fill');
}

export function onMessageEdited(mesId) {
    const ctx = ctxNow();
    const id = Number(mesId);
    if (!ctx.chat?.[id]) return;
    refreshFloor(ctx, id);
    maybeFill(ctx, id);
}

/** 编辑完成后酒馆会先用原文画一次再发 UPDATED,所以这里有译文就强制重画。 */
export function onMessageUpdated(mesId) {
    const ctx = ctxNow();
    const id = Number(mesId);
    if (!ctx.chat?.[id] || notifying.has(id)) return; // 自己补发的通知:不重画,不然会转圈
    refreshFloor(ctx, id, { force: true });
    maybeFill(ctx, id);
}

export function onMessageDeleted() {
    // 楼号可能整体前移:原因表作废;在途任务写回前会按原文指纹核对,不在这里处理
    reasons.clear();
    emitChange();
}

export function onChatChanged() {
    epoch++;
    dropQueued(() => true);
    status.skip = null;
    reasons.clear();
    gen.type = null; gen.stopped = false;
    rebuildRendered();
    emitChange();
}

/** 已渲染的楼里,有译文却没有 display_text 的(被别处清掉了)按记录重建。只看已渲染的楼:长聊天打开时不整本遍历。 */
export function rebuildRendered() {
    const ctx = ctxNow();
    const ids = env.renderedIds?.() ?? [];
    let n = 0;
    for (const id of ids) {
        const m = ctx.chat?.[id];
        const rec = m && store.getRecord(m);
        if (!rec || rec.off || m.extra?.display_text !== undefined || notifying.has(id)) continue;
        if (refreshFloor(ctx, id)) n++;
    }
    return n;
}

/** 正在跑或排队中的楼号(按钮进行态用)。 */
export function busyIds() {
    const ids = new Set(queue.map(t => t.mesId));
    if (running) ids.add(running.mesId);
    return ids;
}

/** 测试台用:当前门闸状态快照。 */
export const debugState = () => ({ gen: { ...gen }, selfDepth, epoch, queued: queue.length, running: !!running });
