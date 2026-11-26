// 按段手改译文的编辑态(画在酒馆页面里,不在面板的 Shadow DOM 里)。同一时间只有一楼处于编辑态。
//
// 画法:不去动酒馆渲染出来的正文(.mes_text)——那里经过 Markdown、正则和别的扩展处理,和段落对不上;
// 也不把列表塞进 .mes_text 里面:别的扩展收到通知会重画那里,酒馆的原生编辑在找不到编辑框时还会把那里显示的文字当正文写回。
// 所以编辑态期间只是把 .mes_text 藏起来(样式),在它后面并排放一个自己的列表;列表里的文字酒馆从不读取。
// 退出时把列表拿掉、.mes_text 放出来,再按当前数据把这一楼重画一遍。
//
// 编辑态期间这一楼的重画由 index.js 的 redraw 推迟(问这里的 holds):藏着的正文区不该被重画——
// 靠渲染事件在正文里生成界面的扩展会在量不到尺寸的状态下重建。推迟的重画在退出时一次补上。

import * as gate from '../core/gate.js';
import * as store from '../core/store.js';
import { segment } from '../core/segment.js';
import { presetTags } from '../core/settings.js';
import { subscribe, pushNotice } from '../core/bus.js';
import { tidyTranslation } from '../core/translate.js';

export const EDIT_NOTE = '点段落修改译文。只改中文显示，不改正文。再点一次「改译文」按钮退出。';
const DISCARD_ASK = '这一段有没保存的改动,放弃吗?';
const FLOOR_CLS = 'parallax-editing';

// 「是否放弃改动」怎么问:默认用浏览器自带的确认框;测试台换成自己的。
export const segEditConfig = { confirm: (msg) => globalThis.confirm(msg) };

const h = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text; // 一律当文字放:原文、译文里的标签按原样显示,不当 HTML 解析
    return el;
};

/**
 *   getCtx: 取酒馆 context
 *   mesEl(id): 这一楼的 .mes 元素
 *   onState(id): 某一楼进入或退出编辑态之后叫一次(刷新按钮高亮用)
 */
export function createSegEdit({ getCtx, mesEl, onState }) {
    // 当前编辑态:{ id, m, chatId, el, box, open: null | { i, fp }, busy: Set<fp>, sig }
    // open = 展开着的那一段(i 是它在段落列表里的位置,同一楼里文字相同的两段指纹一样,所以按位置认)
    let st = null;
    let unsub = null;

    const unitsOf = (ctx, m) => segment(m.mes, store.tagsFor(m, presetTags(ctx))).units;
    const segText = (m, fp) => {
        const t = store.getRecord(m)?.segs?.[fp];
        return typeof t === 'string' ? t : null;
    };

    /** 编辑态还站得住吗:聊天、消息、页面元素都还是进来时的那个,这一楼仍有译文且在显示译文,酒馆的原生编辑框没开。 */
    function valid() {
        if (!st) return false;
        const ctx = getCtx();
        return gate.chatIdOf(ctx) === st.chatId && ctx.chat?.[st.id] === st.m
            && st.box.isConnected && mesEl(st.id) === st.el && !st.el.querySelector('.edit_textarea')
            && store.hasTranslation(st.m) && !store.getRecord(st.m).off;
    }

    /** 只收拾界面和状态,不重画。返回刚结束的那份状态。 */
    function cleanup() {
        if (!st) return null;
        const old = st;
        st = null;
        unsub?.(); unsub = null;
        old.box.remove();
        old.el.classList.remove(FLOOR_CLS);
        try { onState?.(old.id); } catch { /* 按钮刷新失败不要紧 */ }
        return old;
    }

    /** 退出编辑态并按正常流程重画这一楼(楼已经不是原来那一楼时只收拾,不重画)。 */
    function exit() {
        const old = cleanup();
        if (!old) return;
        const ctx = getCtx();
        if (gate.chatIdOf(ctx) === old.chatId && ctx.chat?.[old.id] === old.m && mesEl(old.id) === old.el) gate.repaintFloor(ctx, old.id);
    }

    /** 退出但不重画:切聊天、切 swipe 时用,那之后酒馆或门闸会自己画这一楼。 */
    function drop() { cleanup(); }

    function enter(id) {
        const ctx = getCtx();
        const m = ctx.chat?.[id];
        const el = mesEl(id);
        const text = el?.querySelector('.mes_text');
        if (!m || !text || m.is_user || m.is_system) return false;
        if (el.querySelector('.edit_textarea')) { pushNotice('先完成或取消这一楼的正文编辑'); return false; }
        if (st) exit();
        gate.refreshFloor(ctx, id); // 原文变过的先核对,免得拿旧记录进来
        if (!store.hasTranslation(m)) return false;
        const box = h('div', 'parallax-edit');
        box.addEventListener('click', onClick);
        box.addEventListener('keydown', onKeydown);
        st = { id, m, chatId: gate.chatIdOf(ctx), el, box, open: null, busy: new Set(), sig: '' };
        el.classList.add(FLOOR_CLS);
        text.after(box);
        // 正在看原文的先切回译文。这时编辑态已经立起来,切换带来的重画会被推迟到退出时(数据和按钮当场就对)。
        gate.showTranslation(ctx, id);
        unsub = subscribe(onBus);
        render();
        try { onState?.(id); } catch { /* 按钮刷新失败不要紧 */ }
        return true;
    }

    // ── 画列表 ──

    const signature = (ctx) => {
        const rec = store.getRecord(st.m);
        return [store.srcFingerprint(st.m.mes), JSON.stringify(rec?.segs || {}), JSON.stringify(rec?.manual || {}), [...st.busy].join(','), presetTags(ctx).join(',')].join('|');
    };

    function buildSeg(u, i, draft) {
        const t = segText(st.m, u.fp);
        const open = st.open?.i === i;
        const busy = st.busy.has(u.fp);
        const node = h('div', 'parallax-seg');
        node.dataset.i = String(i);
        if (store.isManual(st.m, u.fp)) node.classList.add('parallax-seg-manual');
        if (t === null) node.classList.add('parallax-seg-missing');
        if (busy) node.classList.add('parallax-seg-busy');
        if (!open) {
            node.setAttribute('role', 'button');
            node.tabIndex = 0;
            if (t === null) node.append(h('span', 'parallax-seg-tag', '未翻译'));
            node.append(h('div', 'parallax-seg-text', t ?? u.core));
            return node;
        }
        node.classList.add('parallax-seg-open');
        node.append(h('div', 'parallax-seg-src', u.core));
        const area = h('textarea', 'parallax-seg-input');
        area.value = draft ?? t ?? '';
        area.rows = Math.min(12, Math.max(3, area.value.split('\n').length + 1));
        area.placeholder = '这一段还没有译文';
        area.spellcheck = false;
        area.disabled = busy;
        const actions = h('div', 'parallax-seg-actions');
        for (const [act, label] of [['save', '保存'], ['cancel', '取消'], ['redo', '重翻此段']]) {
            const b = h('button', 'parallax-seg-btn', label);
            b.type = 'button';
            b.dataset.act = act;
            b.disabled = busy;
            actions.append(b);
        }
        node.append(area, actions);
        return node;
    }

    /**
     * 重画列表。keepOpen:展开着的那一段原地留着不重建(正在打字的文本框一旦被换掉就丢焦点,手机上键盘会收起来),
     * 只更新它的忙碌状态;别的段落照常换新。段落数变了(原文被改)就整个重建,没保存的文字带过去。
     */
    function render({ keepOpen = false } = {}) {
        if (!st) return;
        const ctx = getCtx();
        const units = unitsOf(ctx, st.m);
        if (st.open && units[st.open.i]?.fp !== st.open.fp) st.open = null;
        st.sig = signature(ctx);
        const olds = [...st.box.querySelectorAll(':scope > .parallax-seg')];
        const openNode = st.open ? olds.find(n => n.classList.contains('parallax-seg-open') && Number(n.dataset.i) === st.open.i) : null;
        if (keepOpen && openNode && olds.length === units.length) {
            units.forEach((u, i) => {
                if (olds[i] !== openNode) { olds[i].replaceWith(buildSeg(u, i)); return; }
                const busy = st.busy.has(u.fp);
                openNode.classList.toggle('parallax-seg-busy', busy);
                openNode.classList.toggle('parallax-seg-manual', store.isManual(st.m, u.fp));
                for (const c of openNode.querySelectorAll('textarea, button')) c.disabled = busy;
            });
            return;
        }
        const draft = keepOpen && openNode ? openNode.querySelector('textarea')?.value : undefined;
        st.box.replaceChildren(h('p', 'parallax-edit-note', EDIT_NOTE), ...units.map((u, i) => buildSeg(u, i, st.open?.i === i ? draft : undefined)));
    }

    /** 展开着的那一段有没有没保存的改动。 */
    function dirty() {
        if (!st?.open) return false;
        const area = st.box.querySelector('.parallax-seg-open textarea');
        return !!area && tidyTranslation(area.value) !== (segText(st.m, st.open.fp) ?? '');
    }

    function openSeg(i) {
        if (dirty() && !segEditConfig.confirm(DISCARD_ASK)) return;
        const u = unitsOf(getCtx(), st.m)[i];
        if (!u) return;
        st.open = { i, fp: u.fp };
        render();
        st.box.querySelector('.parallax-seg-open textarea')?.focus();
    }

    function doAct(act) {
        if (!st?.open) return;
        const { fp } = st.open;
        const { id } = st;
        const ctx = getCtx();
        if (act === 'cancel') { st.open = null; render(); return; }
        if (act === 'save') {
            const value = st.box.querySelector('.parallax-seg-open textarea')?.value ?? '';
            if (!tidyTranslation(value)) { pushNotice('译文不能是空的'); return; }
            st.open = null;
            gate.saveManualSeg(ctx, id, fp, value); // 文字没变时什么都不写、不算手改
            render();
            return;
        }
        if (act === 'redo') {
            const session = st;
            st.busy.add(fp);
            render({ keepOpen: true });
            gate.retranslateSeg(ctx, id, fp).then((ok) => {
                if (st !== session) return; // 这期间编辑态已经结束或换了一楼
                st.busy.delete(fp);
                // 成功:收起这一段,列表显示新译文(手改标记已由门闸清掉)。失败:原样留着,错误由门闸报
                if (ok && st.open?.fp === fp) st.open = null;
                render({ keepOpen: !ok });
            });
        }
    }

    function onClick(e) {
        if (!st || !(e.target instanceof Element)) return;
        const seg = e.target.closest('.parallax-seg');
        if (!seg) return;
        const act = e.target.closest('[data-act]');
        if (act) { if (!act.disabled) doAct(act.dataset.act); return; }
        if (seg.classList.contains('parallax-seg-open')) return;
        openSeg(Number(seg.dataset.i));
    }

    // 收起的段落是个「按钮」:键盘上回车、空格也能展开
    function onKeydown(e) {
        if (!st || (e.key !== 'Enter' && e.key !== ' ') || !(e.target instanceof Element)) return;
        if (!e.target.matches('.parallax-seg[role="button"]')) return;
        e.preventDefault();
        openSeg(Number(e.target.dataset.i));
    }

    /** 数据变了(翻译任务写回、原文被改)就跟着刷新;编辑态站不住了就退出。 */
    function refresh() {
        if (!st) return;
        if (!valid()) { exit(); return; }
        if (signature(getCtx()) !== st.sig) render({ keepOpen: true });
    }
    function onBus() { refresh(); }

    return {
        /** 每楼的「改译文」按钮:没在编辑这一楼就进入,正在编辑就退出(有没保存的改动先问一句)。 */
        toggle(id) {
            if (st?.id !== id) return enter(id);
            if (dirty() && !segEditConfig.confirm(DISCARD_ASK)) return true;
            exit();
            return false;
        },
        exit, drop, refresh,
        isEditing: (id) => !!st && st.id === id,
        /**
         * 这一楼的重画要不要推迟(index.js 的 redraw 问)。正在编辑且站得住:推迟。
         * 正在编辑但站不住了(译文被清、被切去看原文、元素换了):就地收拾掉,让这次重画照常画。
         */
        holds(id) {
            if (!st || st.id !== id) return false;
            if (valid()) return true;
            cleanup();
            return false;
        },
        get editingId() { return st ? st.id : -1; },
    };
}
