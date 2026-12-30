// 装配层:取 ctx、绑酒馆事件、魔杖菜单入口、每楼按钮、挂面板。逻辑都在 core/,这里只接线。
// 按段手改译文的编辑态在 ui/segedit.js,这里管它的入口按钮、自动退出和「编辑态期间不重画」。
import * as gate from './core/gate.js';
import { getSettings } from './core/settings.js';
import { status, subscribe } from './core/bus.js';
import { createPanel } from './ui/panel.js';
import { createSegEdit } from './ui/segedit.js';
import { ICON_MENU, ICON_FLOOR, ICON_EDIT_TR } from './ui/icons.js';

// 自报家门:排查「更新了却在跑旧码」时,控制台比对版本号即知真伪。
export const PARALLAX_VERSION = '0.2.4';
globalThis.__PARALLAX_VERSION = PARALLAX_VERSION;
console.info(`[Parallax] v${PARALLAX_VERSION} 已加载`);

const getCtx = () => globalThis.SillyTavern.getContext();
const BTN = 'parallax-mes-btn';
const EDIT_BTN = 'parallax-edit-btn';

// 酒馆的正则扩展:取「现在生效的正则脚本」用。取不到(酒馆太旧、路径变了)就只读全局的那一组。
let regexEngine = null;
import(new URL('../../regex/engine.js', import.meta.url).href).then((m) => { regexEngine = m; }).catch(() => {});

function regexScripts(ctx) {
    const ext = ctx.extensionSettings || {};
    if (ext.disabledExtensions?.includes?.('regex')) return [];
    if (typeof regexEngine?.getRegexScripts === 'function') return regexEngine.getRegexScripts({ allowedOnly: true });
    return Array.isArray(ext.regex) ? ext.regex : [];
}

let panel = null;
let segEdit = null; // 按段手改译文的编辑态(ui/segedit.js)

function waitForExtensionsMenu(cb) {
    const found = document.getElementById('extensionsMenu');
    if (found) { cb(found); return; }
    const timer = setInterval(() => {
        const el = document.getElementById('extensionsMenu');
        if (el) { clearInterval(timer); cb(el); }
    }, 400);
}

// ── 每楼按钮 ──

function makeButton() {
    const b = document.createElement('div');
    b.className = `mes_button ${BTN}`;
    b.title = 'Parallax:翻译 / 切换原文';
    b.setAttribute('role', 'button');
    b.innerHTML = ICON_FLOOR;
    return b;
}

/** 「改译文」按钮:这一楼有译文才显示,所以先藏着,由 updateButton 放出来。 */
function makeEditButton() {
    const b = document.createElement('div');
    b.className = `mes_button ${EDIT_BTN} parallax-none`;
    b.title = 'Parallax:改译文';
    b.setAttribute('role', 'button');
    b.innerHTML = ICON_EDIT_TR;
    return b;
}

/** 往一个 .mes_buttons 里放按钮(放在编辑按钮前面,不藏进「更多」里);「改译文」紧挨在译/原切换按钮后面。 */
function putButton(container) {
    if (!container) return;
    let b = container.querySelector(`.${BTN}`);
    if (!b) {
        b = makeButton();
        const edit = container.querySelector('.mes_edit');
        if (edit) container.insertBefore(b, edit); else container.appendChild(b);
    }
    if (!container.querySelector(`.${EDIT_BTN}`)) b.after(makeEditButton());
}

/** 模板里放一份:之后酒馆新画的每一楼都自带;已经画好的楼补上。 */
function installButtons() {
    putButton(document.querySelector('#message_template .mes_buttons'));
    for (const el of document.querySelectorAll('#chat .mes .mes_buttons')) putButton(el);
}

const mesEl = (id) => document.querySelector(`#chat .mes[mesid="${id}"]`);

function updateButton(ctx, id) {
    const el = mesEl(id);
    if (!el) return;
    putButton(el.querySelector('.mes_buttons'));
    const b = el.querySelector(`.${BTN}`);
    if (!b) return;
    const st = gate.floorState(ctx, id);
    b.classList.toggle('parallax-busy', st.busy);
    b.classList.toggle('parallax-on', st.shown);
    b.title = st.busy ? 'Parallax:翻译中'
        : st.shown ? `Parallax:显示原文${st.missing ? `(缺 ${st.missing} 段)` : ''}`
            : st.has ? 'Parallax:显示译文' : 'Parallax:翻译这一楼';
    const eb = el.querySelector(`.${EDIT_BTN}`);
    if (!eb) return;
    const editing = !!segEdit?.isEditing(id);
    eb.classList.toggle('parallax-none', !st.has && !editing);
    eb.classList.toggle('parallax-on', editing);
    eb.title = editing ? 'Parallax:退出改译文' : 'Parallax:改译文';
}

function renderedIds() {
    return [...document.querySelectorAll('#chat .mes[mesid]')].map(el => Number(el.getAttribute('mesid'))).filter(Number.isInteger);
}

/** 重画一楼:正文按 display_text ?? mes 重画(酒馆的规则),再刷新按钮状态。返回是否真的动了页面(门闸据此决定要不要通知别的扩展)。 */
function redraw(ctx, id) {
    const m = ctx.chat?.[id];
    const el = m && mesEl(id);
    // 这一楼正在按段改译文:正文区藏着,由自己的段落列表顶替。这时不重画——数据照改,列表会跟着刷新,
    // 页面上的正文等退出编辑态时一次补画(segedit 的 exit)。编辑态已经站不住的(译文被清、切去看原文)
    // holds 会就地收拾掉并返回 false,这次重画照常进行。要排在下面的编辑框检查之前:原生编辑框一开,编辑态就该让位。
    if (el && segEdit?.holds(id)) {
        updateButton(ctx, id);
        return false;
    }
    // 这一楼正开着编辑框:不能重画。重画会把编辑框换掉,之后点「完成」酒馆找不到编辑框,
    // 会把页面上显示的文字(译文)当成正文写回去。记下来,编辑结束后再画。
    if (el && el.querySelector('.edit_textarea')) {
        pendingAfterEdit.add(id);
        updateButton(ctx, id);
        return false;
    }
    const drawn = !!el;
    if (drawn) ctx.updateMessageBlock?.(id, m);
    updateButton(ctx, id);
    return drawn;
}

// 编辑期间被推迟的重画:编辑结束(完成或取消)后补上。完成时酒馆自己会发 MESSAGE_UPDATED,这里主要管取消。
const pendingAfterEdit = new Set();
function flushAfterEdit() {
    if (!pendingAfterEdit.size) return;
    const ctx = getCtx();
    for (const id of [...pendingAfterEdit]) {
        const el = mesEl(id);
        if (el?.querySelector('.edit_textarea')) continue; // 还在编辑
        pendingAfterEdit.delete(id);
        if (el && ctx.chat?.[id]) gate.refreshFloor(ctx, id, { force: true });
    }
}
function onEditEndClick(e) {
    if (!pendingAfterEdit.size || !(e.target instanceof Element)) return;
    if (e.target.closest('.mes_edit_cancel, .mes_edit_done')) setTimeout(flushAfterEdit, 100);
}

// 只刷新进行态变了的楼:不遍历整本聊天
let lastBusy = new Set();
function onStatus() {
    const now = gate.busyIds();
    const ctx = getCtx();
    for (const id of new Set([...lastBusy, ...now])) updateButton(ctx, id);
    lastBusy = now;
}

function onFloorButton(e) {
    const b = e.target.closest?.(`.${BTN}`);
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    const id = Number(b.closest('.mes')?.getAttribute('mesid'));
    if (!Number.isInteger(id)) return;
    const ctx = getCtx();
    gate.toggleFloor(ctx, id);
    updateButton(ctx, id);
}

function onEditButton(e) {
    const b = e.target.closest?.(`.${EDIT_BTN}`);
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    const id = Number(b.closest('.mes')?.getAttribute('mesid'));
    if (!Number.isInteger(id)) return;
    const before = segEdit.editingId;
    segEdit.toggle(id);
    const ctx = getCtx();
    updateButton(ctx, id);
    if (before >= 0 && before !== id) updateButton(ctx, before);
}

/**
 * 用户点了酒馆原生的编辑按钮:先退出按段编辑态并把正文画回来,再轮到酒馆开它的编辑框。
 * 挂在捕获阶段,所以排在酒馆自己的处理之前。
 */
function onNativeEditClick(e) {
    if (segEdit.editingId < 0 || !(e.target instanceof Element)) return;
    const edit = e.target.closest('.mes_edit');
    if (!edit || Number(edit.closest('.mes')?.getAttribute('mesid')) !== segEdit.editingId) return;
    // 只收拾界面、把正文区放出来,这里不重画:重画和随后补发的通知会落在酒馆打开编辑框的前后,
    // 把刚建好的编辑框冲掉——酒馆却仍以为这一楼在编辑,下一次点编辑就会把页面上的译文当正文写回去(真机实测撞到过)。
    // 编辑框里的文字取自消息数据,不取自页面,所以正文区这时是旧画面也没关系;编辑结束后按「推迟的重画」补上。
    const id = segEdit.editingId;
    segEdit.drop();
    pendingAfterEdit.add(id);
}

// ── 事件 ──

function bind(ctx) {
    const { eventSource, eventTypes: ev } = ctx;
    const on = (name, fn) => { if (ev[name]) eventSource.on(ev[name], fn); };
    on('GENERATION_STARTED', gate.onGenerationStarted);
    on('GENERATION_STOPPED', gate.onGenerationStopped);
    on('GENERATION_ENDED', gate.onGenerationEnded);
    on('CHARACTER_MESSAGE_RENDERED', (id, type) => { gate.onCharacterMessageRendered(id, type); updateButton(getCtx(), Number(id)); });
    // 按段编辑态的自动退出:切 swipe、切聊天之后这一楼由酒馆或门闸来画,只收拾不重画(drop);
    // 删楼、加载更多消息可能让楼号挪位,退出并在还是原来那一楼时画回去(exit)。清除译文、切去看原文走 redraw 里的 holds。
    on('MESSAGE_SWIPED', (id) => { if (segEdit.isEditing(Number(id))) segEdit.drop(); gate.onMessageSwiped(id); updateButton(getCtx(), Number(id)); });
    on('MESSAGE_EDITED', (id) => { gate.onMessageEdited(id); segEdit.refresh(); });
    on('MESSAGE_UPDATED', (id) => { gate.onMessageUpdated(id); segEdit.refresh(); updateButton(getCtx(), Number(id)); });
    on('MESSAGE_DELETED', (...args) => { segEdit.exit(); gate.onMessageDeleted(...args); });
    on('CHAT_CHANGED', () => { segEdit.drop(); pendingAfterEdit.clear(); installButtons(); gate.onChatChanged(); refreshAllButtons(); });
    on('MORE_MESSAGES_LOADED', () => { segEdit.exit(); installButtons(); gate.rebuildRendered(); refreshAllButtons(); });
}

function refreshAllButtons() {
    const ctx = getCtx();
    for (const id of renderedIds()) updateButton(ctx, id);
}

function main() {
    segEdit = createSegEdit({ getCtx, mesEl, onState: (id) => updateButton(getCtx(), id) });
    gate.configure({ getCtx, redraw, renderedIds, regexScripts, afterNotify: (id) => updateButton(getCtx(), id) });
    panel = createPanel({ getCtx, onChanged: refreshAllButtons });
    const ctx = getCtx();
    getSettings(ctx);
    bind(ctx);
    subscribe(onStatus);
    document.addEventListener('click', onFloorButton, true);
    document.addEventListener('click', onEditEndClick, true);
    document.addEventListener('click', onEditButton, true);
    document.addEventListener('click', onNativeEditClick, true);
    installButtons();

    waitForExtensionsMenu((menu) => {
        if (document.getElementById('parallax-menu-item')) return;
        const item = document.createElement('a');
        item.id = 'parallax-menu-item';
        item.className = 'list-group-item';
        item.href = '#';
        item.title = 'Parallax';
        item.innerHTML = `${ICON_MENU}<span>Parallax</span>`;
        item.addEventListener('click', (e) => { e.preventDefault(); panel.toggle(); });
        menu.appendChild(item);
    });
    // 扩展在聊天已打开之后才加载:CHAT_CHANGED 早已过去,补一次重建
    gate.rebuildRendered();
    refreshAllButtons();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main);
else main();

/** 测试台入口:不属于对外 API。 */
export const api = {
    get panel() { return panel; },
    get segEdit() { return segEdit; },
    gate, status,
};
