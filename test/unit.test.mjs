// 纯函数单元测试:node --test test/
// 样本文字全部自编,中性内容;人名一律用「角色甲」「角色乙」,术语用「某术语」。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    findRegions, segment, assemble, maskInline, unmask, paraFingerprint, scanPairedTags, hasStructuralTag,
} from '../core/segment.js';
import {
    parseReply, judge, parseGlossary, mergeGlossary, pickGlossary, translateUnits, chunkUnits, tidyTranslation, hasKana, hasEnglishRun,
} from '../core/translate.js';
import { buildSystemPrompt, buildUserMessage, DEFAULT_PROMPT, GLOSSARY_HEAD, PLACEHOLDER_NOTE } from '../core/prompts.js';
import { writeResults, renderDisplay, reconcile, getRecord, missingUnits, srcFingerprint, clearChat, setOff } from '../core/store.js';

// ── 样本 ──

const CONTENT_BODY = [
    '',
    '　雨が上がった。角色甲は窓を開けて、湿った空気を吸い込んだ。',
    '',
    '「……もう行くの？」',
    '　背後から角色乙の声がした。',
    '',
    '<!-- 場面転換 -->',
    '',
    '　彼は<ruby>某術語<rt>なにか</rt></ruby>を手に取り、静かに笑った。<br>',
    'それから、何も言わずに扉を閉めた。<!-- 注 -->',
    '',
    '***',
    '',
    '<div class="sep"></div>',
    '',
].join('\n');

const LONG_SAMPLE = [
    '<thinking>',
    '角色甲の気持ちを整理する。',
    '',
    '- 前の場面から続く',
    '</thinking>',
    `<content>${CONTENT_BODY}</content>`,
    '<status>',
    '時刻：夕方',
    '',
    '場所：駅前',
    '</status>',
    '<panel><div class="card" data-x="1">好感度 ★★★</div>',
    '',
    '<span>メモ：明日また会う</span></panel>',
    '',
].join('\n');

/** 假翻译:把假名换成「译」,保留占位符和其余字符。 */
const fakeZh = (s) => s.replace(/[ぁ-ゖァ-ヺ]/g, '译');

/** 用 fakeZh 翻完全部可译段落,得到 segs 表(已还原占位符)。 */
function segsFor(mes, tags, pick = () => true) {
    const segs = {};
    for (const u of segment(mes, tags).units) if (pick(u)) segs[u.fp] = unmask(fakeZh(u.masked), u.tokens);
    return segs;
}

// ── 切分 ──

test('切分:单标签', () => {
    const r = findRegions(LONG_SAMPLE, ['content']);
    assert.equal(r.mode, 'tags');
    assert.equal(r.regions.length, 1);
    assert.equal(LONG_SAMPLE.slice(r.regions[0].start, r.regions[0].end), CONTENT_BODY);
    const seg = segment(LONG_SAMPLE, ['content']);
    assert.deepEqual(seg.units.map(u => u.core), [
        '雨が上がった。角色甲は窓を開けて、湿った空気を吸い込んだ。',
        '「……もう行くの？」\n　背後から角色乙の声がした。',
        '彼は<ruby>某術語<rt>なにか</rt></ruby>を手に取り、静かに笑った。<br>\nそれから、何も言わずに扉を閉めた。<!-- 注 -->',
    ]);
    // 区域外的思维链、状态栏、面板一段都不送翻
    for (const u of seg.units) assert.ok(!/時刻|好感度|気持ち/.test(u.core));
});

test('切分:多组同名标签各成一个区域', () => {
    const mes = '<content>一つ目の段落です。</content>\n<status>状態</status>\n<content>二つ目の段落です。</content>';
    const r = findRegions(mes, ['content']);
    assert.equal(r.regions.length, 2);
    assert.deepEqual(segment(mes, ['content']).units.map(u => u.core), ['一つ目の段落です。', '二つ目の段落です。']);
});

test('切分:嵌套只取外层(同名、异名都一样)', () => {
    const same = '<content>外側の文。<content>内側の文。</content>外側の続き。</content>';
    const r1 = findRegions(same, ['content']);
    assert.equal(r1.regions.length, 1);
    assert.equal(same.slice(r1.regions[0].start, r1.regions[0].end), '外側の文。<content>内側の文。</content>外側の続き。');
    const cross = '<main>前置き。<content>本文。</content>後書き。</main><content>別の本文。</content>';
    const r2 = findRegions(cross, ['main', 'content']);
    assert.deepEqual(r2.regions.map(x => cross.slice(x.start, x.end)), ['前置き。<content>本文。</content>後書き。', '別の本文。']);
});

test('切分:未闭合的标签从最后一个开标签算到楼尾', () => {
    const mes = '<status>状態</status>\n<content>\n書きかけの本文。\n\n続きの段落。';
    const r = findRegions(mes, ['content']);
    assert.equal(r.regions.length, 1);
    assert.equal(r.regions[0].end, mes.length);
    assert.deepEqual(segment(mes, ['content']).units.map(u => u.core), ['書きかけの本文。', '続きの段落。']);
    // 两个未闭合:取最后一个
    const two = '<content>一つ目。\n<content>二つ目。';
    const r2 = findRegions(two, ['content']);
    assert.equal(r2.regions.length, 1);
    assert.equal(two.slice(r2.regions[0].start), '二つ目。');
});

test('切分:勾选为空、或这楼完全没有结构性标签,整楼作为一个区域', () => {
    const tagged = '<content>本文。</content><status>状態</status>';
    const r0 = findRegions(tagged, []);
    assert.equal(r0.mode, 'whole');
    assert.deepEqual(r0.regions, [{ start: 0, end: tagged.length, tag: null }]);
    const plain = '一行目の文章。\n\n二行目の文章。';
    const r1 = findRegions(plain, ['content']);
    assert.equal(r1.mode, 'whole');
    assert.equal(segment(plain, ['content']).units.length, 2);
    // 只有行内排版标签、注释:也算「没有标签」,整楼翻
    const inline = '<b>強調</b>された文。<!-- メモ --><br>\n\n次の文。';
    assert.equal(hasStructuralTag(inline), false);
    assert.equal(findRegions(inline, ['content']).mode, 'whole');
});

test('切分:有别的标签却没有勾选的标签 → 空区域 + no-selected-tag', () => {
    const mes = '<status>状態</status>\n本文だけがある。';
    const seg = segment(mes, ['content']);
    assert.equal(seg.mode, 'none');
    assert.equal(seg.reason, 'no-selected-tag');
    assert.deepEqual(seg.regions, []);
    assert.deepEqual(seg.units, []);
    // 注释里的勾选标签不算数
    assert.equal(segment('<status>x</status><!-- <content>偽</content> -->', ['content']).reason, 'no-selected-tag');
});

test('切分:段内行内标签与 HTML 注释换成占位符,还原后逐字一致', () => {
    const seg = segment(LONG_SAMPLE, ['content']);
    const u = seg.units[2];
    assert.equal(u.masked, '彼は⟦1⟧某術語⟦2⟧なにか⟦3⟧⟦4⟧を手に取り、静かに笑った。⟦5⟧\nそれから、何も言わずに扉を閉めた。⟦6⟧');
    assert.deepEqual(u.tokens, ['<ruby>', '<rt>', '</rt>', '</ruby>', '<br>', '<!-- 注 -->']);
    assert.equal(unmask(u.masked, u.tokens), u.core);
    // 段落里没有标签时不产生占位符
    assert.deepEqual(seg.units[0].tokens, []);
    assert.deepEqual(maskInline('a<!-- <b> -->b'), { masked: 'a⟦1⟧b', tokens: ['<!-- <b> -->'] });
});

test('切分:纯标签 / 纯符号 / 纯注释 / 空白段落原样保留', () => {
    const seg = segment(LONG_SAMPLE, ['content']);
    const skipped = seg.paras.filter(p => p.skip).map(p => [p.skip, p.core]);
    assert.deepEqual(skipped, [
        ['comment', '<!-- 場面転換 -->'],
        ['symbol', '***'],
        ['symbol', '<div class="sep"></div>'],
    ]);
    // 区域开头、结尾的空行切出空段落,原样保留
    const blank = segment('<content>\n\n\n本文。\n\n</content>', ['content']);
    assert.deepEqual(blank.paras.map(p => [p.skip, p.core]), [['blank', ''], [null, '本文。'], ['blank', '']]);
    // 注释里的空行不切段(否则注释后半截会被当成正文送翻)
    const mes = '本文の段落。\n\n<!-- 一行目\n\n二行目 -->\n\n次の段落。';
    assert.deepEqual(segment(mes, []).paras.map(p => [p.skip, p.core]), [
        [null, '本文の段落。'], ['comment', '<!-- 一行目\n\n二行目 -->'], [null, '次の段落。'],
    ]);
});

test('切分:段落指纹只看去首尾空白后的原文', () => {
    assert.equal(paraFingerprint('　文章。 \n'), paraFingerprint('文章。'));
    assert.notEqual(paraFingerprint('文章。'), paraFingerprint('文章!'));
    const a = segment('<content>\n\n　同じ段落。\n\n</content>', ['content']).units[0].fp;
    const b = segment('<content>同じ段落。</content>', ['content']).units[0].fp;
    assert.equal(a, b);
});

// ── 装回 ──

test('装回:区域外逐字节不变(含思维链、状态栏、面板的长样本)', () => {
    const tags = ['content'];
    const seg = segment(LONG_SAMPLE, tags);
    const region = seg.regions[0];
    // 恒等译文 → 必须与原文完全相同(换行、缩进、注释全部原样)
    const identity = Object.fromEntries(seg.units.map(u => [u.fp, u.core]));
    assert.equal(assemble(LONG_SAMPLE, tags, identity), LONG_SAMPLE);
    // 真译文:区域前后两截逐字节一致,区域内段落之间的分隔也一致
    const out = assemble(LONG_SAMPLE, tags, segsFor(LONG_SAMPLE, tags));
    assert.notEqual(out, LONG_SAMPLE);
    const prefix = LONG_SAMPLE.slice(0, region.start);
    const suffix = LONG_SAMPLE.slice(region.end);
    assert.ok(out.startsWith(prefix));
    assert.ok(out.endsWith(suffix));
    assert.equal(Buffer.from(out.slice(0, prefix.length)).compare(Buffer.from(prefix)), 0);
    assert.equal(Buffer.from(out.slice(out.length - suffix.length)).compare(Buffer.from(suffix)), 0);
    // 区域内:把每段译文换回原文,应还原出原文
    let back = out;
    for (const u of seg.units) back = back.replace(unmask(fakeZh(u.masked), u.tokens), u.core);
    assert.equal(back, LONG_SAMPLE);
    // 行内标签还原到了正确位置
    assert.ok(out.includes('彼译<ruby>某術語<rt>译译译</rt></ruby>译手译取译'));
});

test('装回:CRLF 与全角空格缩进原样保留', () => {
    const mes = '<content>\r\n　一段目です。\r\n\r\n　二段目です。\r\n</content>\r\n<status>x</status>';
    const tags = ['content'];
    const out = assemble(mes, tags, segsFor(mes, tags));
    assert.equal(out, '<content>\r\n　一段目译译。\r\n\r\n　二段目译译。\r\n</content>\r\n<status>x</status>');
});

test('装回:只翻了一部分段落时,其余保持原文', () => {
    const tags = ['content'];
    const seg = segment(LONG_SAMPLE, tags);
    const first = seg.units[0];
    const out = assemble(LONG_SAMPLE, tags, segsFor(LONG_SAMPLE, tags, u => u.fp === first.fp));
    assert.ok(out.includes(fakeZh(first.core)));
    assert.ok(!out.includes(first.core));
    for (const u of seg.units.slice(1)) assert.ok(out.includes(u.core), u.core);
    // 没有任何译文 → 与原文完全相同
    assert.equal(assemble(LONG_SAMPLE, tags, {}), LONG_SAMPLE);
});

test('装回:装回后再切分,段落结构与未翻段落的指纹不变', () => {
    const tags = ['content'];
    const before = segment(LONG_SAMPLE, tags);
    assert.deepEqual(segment(LONG_SAMPLE, tags), before); // 切分是确定的
    const firstFp = before.units[0].fp;
    const out = assemble(LONG_SAMPLE, tags, segsFor(LONG_SAMPLE, tags, u => u.fp === firstFp));
    const after = segment(out, tags);
    assert.equal(after.paras.length, before.paras.length);
    assert.deepEqual(after.paras.map(p => p.skip), before.paras.map(p => p.skip));
    assert.deepEqual(after.units.slice(1).map(u => u.fp), before.units.slice(1).map(u => u.fp));
    // 原文没变,再装一次仍得到同样的结果(重建不花钱、结果稳定)
    assert.equal(assemble(LONG_SAMPLE, tags, segsFor(LONG_SAMPLE, tags, u => u.fp === firstFp)), out);
    // 译文里多出的空行会被压掉,不会把一段拆成两段
    assert.equal(tidyTranslation('第一行\n\n\n第二行\n'), '第一行\n第二行');
});

// ── 解析 ──

test('解析:三种编号写法', () => {
    for (const [a, b] of [['[[1]]', '[[2]]'], ['【1】', '【2】'], ['[1]', '[2]']]) {
        const m = parseReply(`${a}\n第一段\n${b}\n第二段`);
        assert.equal(m.get(1), '第一段', a);
        assert.equal(m.get(2), '第二段', a);
    }
    assert.equal(parseReply('[[ 3 ]]\n带空格的编号').get(3), '带空格的编号');
});

test('解析:带代码围栏和首尾杂文', () => {
    const raw = '好的,以下是译文:\n```text\n[[1]]\n雨停了。\n[[2]]\n「……要走了吗?」\n```\n以上,如有需要请告诉我。';
    const m = parseReply(raw);
    assert.equal(m.get(1), '雨停了。');
    assert.equal(m.get(2), '「……要走了吗?」');
    // 无围栏时,末段之后空一行的结束语不算进译文
    const m2 = parseReply('译文如下\n[[1]]\n第一段\n\n希望对你有帮助。');
    assert.equal(m2.get(1), '第一段');
    // 段内换行保留
    assert.equal(parseReply('[[1]]\n第一行\n第二行').get(1), '第一行\n第二行');
});

test('解析:只取 <parallax_output> 标签里面的,段内空行不截断', () => {
    // 标签外的开场白、结束语都不要;中间段和最后一段里的空行照收
    const raw = '好的,以下是译文:\n<parallax_output>\n[[1]]\n第一行\n\n第二行\n[[2]]\n末段第一行\n\n末段第二行\n</parallax_output>\n希望对你有帮助。';
    const m = parseReply(raw);
    assert.equal(tidyTranslation(m.get(1)), '第一行\n第二行');
    assert.equal(tidyTranslation(m.get(2)), '末段第一行\n末段第二行');
    // 没有闭标签(输出被截断):取到末尾
    const cut = parseReply('<parallax_output>\n[[1]]\n一\n[[2]]\n二的前半');
    assert.equal(cut.get(1), '一');
    assert.equal(cut.get(2), '二的前半');
    assert.equal(cut.has(3), false);
    // 标签大小写不敏感;标签里再套代码围栏也认
    assert.equal(parseReply('<PARALLAX_OUTPUT>\n```\n[[1]]\n一\n```\n</PARALLAX_OUTPUT>').get(1), '一');
    // 模型没写标签:中间段的空行照收,只有最后一段按空行切掉结束语
    const bare = parseReply('[[1]]\n第一行\n\n第二行\n[[2]]\n末段\n\n希望对你有帮助。');
    assert.equal(tidyTranslation(bare.get(1)), '第一行\n第二行');
    assert.equal(bare.get(2), '末段');
});

test('解析:缺号、乱序、编号后同一行有字', () => {
    const miss = parseReply('[[1]]\n一\n[[3]]\n三');
    assert.equal(miss.has(2), false);
    assert.equal(miss.get(3), '三');
    const shuffled = parseReply('[[2]]\n二\n[[1]]\n一');
    assert.equal(shuffled.get(1), '一');
    assert.equal(shuffled.get(2), '二');
    const inline = parseReply('[[1]] 同一行的译文\n[[2]]【不是编号的括号】也照收\n续行');
    assert.equal(inline.get(1), '同一行的译文');
    assert.equal(inline.get(2), '【不是编号的括号】也照收\n续行');
});

// ── 没翻成的判定 ──

test('判定:五种没翻成,加短文本原样返回被接受', () => {
    const src = '角色甲は窓を開けて、湿った空気を吸い込んだ。';
    assert.equal(judge(src, undefined), 'missing');
    assert.equal(judge(src, '   '), 'empty');
    assert.equal(judge(src, src), 'same');
    assert.equal(judge(src, '角色甲打开窗,吸了一口潮湿的空气だった。'), 'kana');
    assert.equal(judge('彼は⟦1⟧笑った⟦2⟧', '他⟦1⟧笑了'), 'placeholder');
    assert.equal(judge('彼は⟦1⟧笑った', '他⟦1⟧⟦1⟧笑了'), 'placeholder');
    assert.equal(judge('彼は⟦1⟧笑った', '他⟦1⟧笑了'), null);
    // 短文本(≤12 字符)原样返回:接受为「不用翻」
    assert.equal(judge('OK, 3:00 PM', 'OK, 3:00 PM'), null);
    // 带假名的短句原样返回仍算没翻
    assert.equal(judge('「うん」', '「うん」'), 'kana');
    assert.equal(judge(src, '角色甲打开窗,吸了一口潮湿的空气。'), null);
    // 长音符、中点不算假名
    assert.equal(hasKana('角色甲・角色乙ー'), false);
});

test('判定:英语原文看「连着 4 个以上英文单词」,人名和缩写留着不算', () => {
    const src = 'She opened the window and breathed in the damp night air.';
    assert.equal(judge(src, src, 'en'), 'same');
    assert.equal(judge(src, '她打开窗,吸了一口 the damp night air.', 'en'), 'kana');
    assert.equal(judge(src, '她打开窗,吸了一口潮湿的夜气。', 'en'), null);
    // 人名、缩写、两三个词的专名留着不算没翻
    assert.equal(judge(src, 'Evelyn 打开窗,用 GPS 查了 New York 的方向。', 'en'), null);
    assert.equal(hasEnglishRun("Don't you dare, Evelyn"), true);
    assert.equal(hasEnglishRun('角色甲 and 角色乙'), false);
    // 假名判据只管日语:英语线不查假名,日语线不查英文
    assert.equal(judge('彼は英語で言った。', '他用英语说:Leave me alone right now.', 'ja'), null);
});

// ── 译名表 ──

test('译名表:四种分隔符', () => {
    const g = parseGlossary('角色甲 = 甲\n角色乙→乙\n某術語 => 某术语\n某場所＝某地\n\n# 注释行\n没有分隔符的行');
    assert.deepEqual(g, [
        { src: '角色甲', dst: '甲' }, { src: '角色乙', dst: '乙' }, { src: '某術語', dst: '某术语' }, { src: '某場所', dst: '某地' },
    ]);
});

test('译名表:只带出现过的条目;角色卡覆盖通用', () => {
    const merged = mergeGlossary('角色甲 = 通用甲\n某術語 = 某术语', '角色甲 = 卡内甲\n某場所 = 某地');
    assert.deepEqual(merged, [{ src: '角色甲', dst: '卡内甲' }, { src: '某術語', dst: '某术语' }, { src: '某場所', dst: '某地' }]);
    const picked = pickGlossary(merged, '角色甲は某場所へ向かった。');
    assert.deepEqual(picked.map(x => x.src), ['角色甲', '某場所']);
    const sys = buildSystemPrompt('', picked);
    assert.ok(sys.startsWith(DEFAULT_PROMPT));
    assert.ok(sys.includes(`${GLOSSARY_HEAD}：\n角色甲 = 卡内甲\n某場所 = 某地`));
    assert.ok(!sys.includes('某術語'));
    // 表为空时整节不出现;无占位符时不带占位符说明
    const bare = buildSystemPrompt('', []);
    assert.ok(!bare.includes(GLOSSARY_HEAD));
    assert.ok(!bare.includes(PLACEHOLDER_NOTE));
    assert.ok(buildSystemPrompt('', [], { placeholders: true }).includes(PLACEHOLDER_NOTE));
    assert.equal(buildUserMessage(['一', '二']), '[[1]]\n一\n[[2]]\n二');
});

// ── 补缺与对半拆分 ──

const mkUnits = (n, len = 30) => Array.from({ length: n }, (_, i) => {
    const masked = `第${i + 1}段の文章です。`.padEnd(len, 'あ');
    return { fp: 'fp' + i, masked, tokens: [] };
});
const parseUser = (user) => [...user.matchAll(/\[\[(\d+)\]\]\n([^\n]*)/g)].map(m => ({ n: +m[1], text: m[2] }));
const reply = (items) => items.map(it => `[[${it.n}]]\n${fakeZh(it.text)}`).join('\n');

test('补缺:第一次只回一半,补译一次回全', async () => {
    const calls = [];
    const call = async (sys, user) => {
        const items = parseUser(user);
        calls.push(items.length);
        return reply(calls.length === 1 ? items.slice(0, Math.ceil(items.length / 2)) : items);
    };
    const res = await translateUnits(mkUnits(6), { call, batchChars: 100000 });
    assert.deepEqual(calls, [6, 3]); // 补译只发没翻成的 3 段
    assert.equal(res.requests, 2);
    assert.equal(res.done.size, 6);
    assert.equal(res.failed.size, 0);
    assert.equal(res.error, null);
});

test('补缺:毫无新增时对半拆分;只剩一段再试一次后放弃', async () => {
    // 前两次什么都不回,之后正常:6 段 → 拆 3+3,第二次又空 → 拆 2+1 ……
    let k = 0;
    const sizes = [];
    const call = async (sys, user) => {
        const items = parseUser(user);
        sizes.push(items.length);
        k++;
        return k <= 2 ? '抱歉,无法完成。' : reply(items);
    };
    const res = await translateUnits(mkUnits(6), { call, batchChars: 100000 });
    assert.deepEqual(sizes, [6, 3, 2, 1, 3]);
    assert.equal(res.done.size, 6);
    assert.equal(res.requests, 5);
});

test('补缺:始终截断(每次只回第一段)时硬上限 8 生效,部分成功照样交回', async () => {
    let n = 0;
    const call = async (sys, user) => { n++; return reply(parseUser(user).slice(0, 1)); };
    const res = await translateUnits(mkUnits(12), { call, batchChars: 100000 });
    assert.equal(n, 8);
    assert.equal(res.requests, 8);
    assert.equal(res.done.size, 8);
    assert.equal(res.failed.size, 4);
});

test('补缺:始终空回复时拆分到底并受硬上限约束', async () => {
    let n = 0;
    const call = async () => { n++; return ''; };
    const res = await translateUnits(mkUnits(8), { call, batchChars: 100000 });
    assert.equal(n, 8);
    assert.equal(res.done.size, 0);
    assert.equal(res.failed.size, 8);
});

test('分批:按字符数上限在段落边界切批,顺序发送;调用报错不重试并报原文', async () => {
    const units = mkUnits(5, 40); // 每段 40 字符
    assert.deepEqual(chunkUnits(units, 100).map(b => b.length), [2, 2, 1]);
    const seen = [];
    const call = async (sys, user) => {
        const items = parseUser(user);
        seen.push(items.map(i => i.text.slice(0, 3)));
        if (seen.length === 2) throw { error: { message: 'HTTP 401 Unauthorized' } };
        return reply(items);
    };
    const res = await translateUnits(units, { call, batchChars: 100 });
    assert.equal(res.requests, 2);
    assert.equal(res.error, 'HTTP 401 Unauthorized');
    assert.equal(res.done.size, 2); // 第一批已翻成的照样交回
    assert.deepEqual(seen.map(s => s[0]), ['第1段', '第3段']);
});

test('补缺:占位符在译文里还原;同一段落出现两次只翻一次', async () => {
    const seg = segment('<content>彼は<b>某術語</b>を見た。\n\n彼は<b>某術語</b>を見た。</content>', ['content']);
    assert.equal(seg.units.length, 2);
    let sent = 0;
    const call = async (sys, user) => {
        assert.ok(sys.includes(PLACEHOLDER_NOTE));
        assert.ok(!user.includes('<b>'));
        sent = parseUser(user).length;
        return '[[1]]\n他看见了⟦1⟧某术语⟦2⟧。';
    };
    const res = await translateUnits(seg.units, { call });
    assert.equal(sent, 1);
    assert.equal(res.done.get(seg.units[0].fp), '他看见了<b>某术语</b>。');
});

// ── 存储 ──

test('存储:写入、装回、off 切换、清掉对不上的旧条目、继承记录按指纹识别', () => {
    const tags = ['content'];
    const msg = { mes: LONG_SAMPLE, extra: {} };
    const units = segment(LONG_SAMPLE, tags).units;
    const res = new Map([[units[0].fp, '雨停了。'], ['stale-fp', '旧译文']]);
    const rec = writeResults(msg, tags, res);
    assert.equal(rec.src, srcFingerprint(LONG_SAMPLE));
    assert.deepEqual(Object.keys(rec.segs), [units[0].fp]); // 对不上的条目不收
    assert.equal(rec.missing, 2);
    assert.equal(renderDisplay(msg).shown, true);
    assert.ok(msg.extra.display_text.includes('雨停了。'));
    assert.equal(msg.mes, LONG_SAMPLE); // 消息本体不动
    assert.equal(setOff(msg, true), false);
    assert.equal(msg.extra.display_text, undefined);
    assert.equal(setOff(msg, false), true);
    assert.equal(missingUnits(msg, tags).length, 2);
    // 一段都没翻成:不写 display_text
    const empty = { mes: LONG_SAMPLE, extra: {} };
    writeResults(empty, tags, new Map());
    renderDisplay(empty);
    assert.equal('display_text' in empty.extra, false);
    // 新 swipe 继承了旧记录:原文不同 → reconcile 清掉旧条目
    const child = { mes: '<content>まったく別の本文。</content>', extra: structuredClone(msg.extra) };
    delete child.extra.display_text;
    assert.equal(reconcile(child, tags), true);
    assert.deepEqual(getRecord(child).segs, {});
    assert.equal(getRecord(child).missing, 1);
    renderDisplay(child);
    assert.equal(child.extra.display_text, undefined);
    // 清除整个聊天(含 swipe 存档)
    const chat = [msg, { mes: 'x', extra: {}, swipe_info: [{ extra: structuredClone(msg.extra) }] }, { mes: 'y' }];
    assert.deepEqual(clearChat(chat), [0, 1]);
    assert.equal(chat[1].swipe_info[0].extra.parallax, undefined);
});

// ── 标签扫描 ──

test('扫描:列出成对标签、预览与字数,行内标签不列', () => {
    const list = scanPairedTags(LONG_SAMPLE);
    // 按首次出现的位置排:content 里那个分隔用的 div 排在 status 之前
    assert.deepEqual(list.map(x => x.tag), ['thinking', 'content', 'div', 'status', 'panel']);
    const content = list.find(x => x.tag === 'content');
    assert.ok(content.preview.startsWith('雨が上がった。'));
    const max = list.reduce((a, b) => (b.chars > a.chars ? b : a));
    assert.equal(max.tag, 'content');
});

// ── 导出译文 ──

import { stripMarkup, floorText, buildExport } from '../core/export.js';

test('导出:去标签与注释,<br> 变换行,空行压成一个', () => {
    assert.equal(stripMarkup('甲<!-- 注 -->乙<br>丙\n\n\n\n<b>丁</b>  '), '甲乙\n丙\n\n丁');
});

test('导出:代码块里的网页只留给人读的字,普通代码块原样', () => {
    const page = '正文。\n\n```html\n<!DOCTYPE html>\n<html><head><title>面板</title><style>\n.a { color: red; }\n</style></head>\n<body><div class="a">体力 9/10</div>\n<script>\nif (1 < 2) { run(); }\n</script></body></html>\n```\n\n后文。';
    assert.equal(stripMarkup(page), '正文。\n\n体力 9/10\n\n后文。');
    assert.equal(stripMarkup('甲\n<style>.a{}</style>\n乙'), '甲\n\n乙');
    assert.equal(stripMarkup('甲\n\n```\n留言:明天见\n```\n\n乙'), '甲\n\n```\n留言:明天见\n```\n\n乙');
    assert.equal(stripMarkup('甲\n\n```\n没有收尾的 <b>代码块</b>'), '甲\n\n```\n没有收尾的 代码块');
});

test('导出:只收 AI 楼,取指定标签,译文优先,没翻的标出来', () => {
    const mk = (mes, extra = {}) => ({ mes, extra, is_user: false });
    const body = '<think>考える</think>\n<content>\n一段目。\n\n二段目。\n</content>\n<status>\n状態。\n</status>';
    const tags = ['content', 'status'];
    const a = mk(body);
    const units = missingUnits(a, tags);
    writeResults(a, tags, new Map(units.map((u, i) => [u.fp, `译文${i + 1}`])));
    const b = mk(body.replace('一段目', '別の一段目'));
    const ub = missingUnits(b, tags);
    writeResults(b, tags, new Map([[ub[0].fp, '只翻了这一段']]));
    const c = mk(body.replace('一段目', '三楼的一段目'));
    const hidden = { ...mk(body), is_system: true };
    writeResults(hidden, tags, new Map(missingUnits(hidden, tags).map((u, i) => [u.fp, `隐藏楼译文${i + 1}`])));
    const chat = [{ mes: 'ユーザーの入力', is_user: true }, a, { mes: 'again', is_user: true }, b, c, hidden];

    assert.deepEqual(floorText(a, tags, ['content']), { text: '译文1\n\n译文2', state: 'full' });
    assert.equal(floorText(a, tags, []).text, '译文1\n\n译文2\n\n译文3'); // 不指定 = 翻译用的那组
    assert.equal(floorText(b, tags, ['content']).state, 'partial');
    assert.equal(floorText(c, tags, ['content']).state, 'none');

    const res = buildExport(chat, { fallbackTags: tags, exportTags: ['content'], title: '角色甲' });
    assert.equal(res.floors, 4);
    assert.equal(res.untranslated, 2);
    assert.ok(res.text.startsWith('角色甲\n\n\n第1章\n\n译文1\n\n译文2\n\n\n第2章(部分未翻译)\n\n只翻了这一段\n\n二段目。'));
    assert.ok(res.text.includes('第3章(未翻译)\n\n三楼的一段目。'));
    assert.ok(res.text.includes('第4章\n\n隐藏楼译文1')); // 被隐藏的旧楼照收,章号按收进来的顺序
    const bare = buildExport(chat, { fallbackTags: tags, exportTags: ['content'], titles: false });
    // 关掉小标题:没有章号,没翻完的楼照样标出来,翻完的楼不标
    assert.ok(bare.text.startsWith('译文1\n\n译文2\n\n\n(部分未翻译)\n\n只翻了这一段\n\n二段目。\n\n\n(未翻译)\n\n三楼的一段目。'));
    assert.ok(!/第\d+章/.test(bare.text));
    assert.ok(bare.text.includes('\n\n\n隐藏楼译文1'));
    assert.equal(bare.untranslated, 2);
    assert.ok(!res.text.includes('ユーザー') && !res.text.includes('考える') && !res.text.includes('状態') && !res.text.includes('<'));
});

test('导出:没有标签的楼(开场白之类)整楼导出', () => {
    const m = { mes: 'ようこそ。\n\n<b>始まり</b>だ。', extra: {}, is_user: false };
    assert.deepEqual(floorText(m, ['content'], ['content']), { text: 'ようこそ。\n\n始まりだ。', state: 'none' });
});

// ── 设置迁移 ──

test('设置:旧默认每批 20000 跟到新默认 80000,自己改过的数值不动', async () => {
    const { getSettings, DEFAULT_SETTINGS } = await import('../core/settings.js');
    assert.equal(DEFAULT_SETTINGS.batchChars, 80000);
    assert.equal(getSettings({ extensionSettings: {} }).batchChars, 80000);
    assert.equal(getSettings({ extensionSettings: { parallax: { v: 2, batchChars: 20000 } } }).batchChars, 80000);
    assert.equal(getSettings({ extensionSettings: { parallax: { v: 2, batchChars: 12000 } } }).batchChars, 12000);
    assert.equal(getSettings({ extensionSettings: { parallax: { batchChars: 6000 } } }).batchChars, 80000);
    // 迁移只跑一次:升到 v3 之后再手动填 20000 会留住
    const s = getSettings({ extensionSettings: { parallax: { v: 3, batchChars: 20000 } } });
    assert.equal(s.batchChars, 20000);
    assert.equal(s.v, 3);
});

// ── 残留检查的三种取值 ──

test('判定:残留检查 ja / en / none 三种取值,none 真的不查残留', () => {
    const src = '角色甲は窓を開けて、湿った空気を吸い込んだ。';
    const kanaLeft = '角色甲打开窗,吸了一口潮湿的空气だった。';
    const enLeft = '角色甲打开窗,then breathed in the damp night air.';
    assert.equal(judge(src, kanaLeft, 'ja'), 'kana');
    assert.equal(judge(src, enLeft, 'ja'), null);
    assert.equal(judge(src, kanaLeft, 'en'), null);
    assert.equal(judge(src, enLeft, 'en'), 'kana');
    // none:假名、成句的英文留着都不算没翻成(不能落到假名检查上)
    assert.equal(judge(src, kanaLeft, 'none'), null);
    assert.equal(judge(src, enLeft, 'none'), null);
    assert.equal(judge('「うん」', '「うん」', 'none'), null); // 短文本原样返回:接受
    // none 之下另外四条照查
    assert.equal(judge(src, undefined, 'none'), 'missing');
    assert.equal(judge(src, '  ', 'none'), 'empty');
    assert.equal(judge(src, src, 'none'), 'same');
    assert.equal(judge('彼は⟦1⟧笑った', '他笑了', 'none'), 'placeholder');
    // 不认识的取值仍按假名查
    assert.equal(judge(src, kanaLeft, 'xx'), 'kana');
});

test('判定:translateUnits 的 lang 传 none 时带假名的译文照收', async () => {
    const units = [{ fp: 'a', masked: '角色甲は窓を開けて、湿った空気を吸い込んだ。', tokens: [] }];
    const call = async () => '[[1]]\n角色甲打开窗,吸了一口潮湿的空气だった。';
    assert.equal((await translateUnits(units, { call, lang: 'ja' })).done.size, 0);
    const res = await translateUnits(units, { call, lang: 'none' });
    assert.equal(res.done.size, 1);
    assert.equal(res.requests, 1);
});

// ── 语言解析 ──

import { findLang, resolveLang, SOURCE_LANGS } from '../core/prompts.js';
import { getSettings as readSettings, effectiveLang, setPresetLang, newLangId } from '../core/settings.js';

const langCtx = (parallax, preset = '预设甲') => ({
    extensionSettings: { parallax },
    getPresetManager: () => ({ getSelectedPresetName: () => preset }),
});

test('语言:内置、带 base 的自定义、无 base 的自定义、id 不存在', () => {
    const s = { langs: [
        { id: 'c1', label: '日语·口语', prompt: '译法一', base: 'ja' },
        { id: 'c2', label: '英语·书面', prompt: '译法二', base: 'en' },
        { id: 'c3', label: '别的语言', prompt: '译法三', base: null },
    ] };
    const ja = resolveLang(s, 'ja');
    assert.deepEqual([ja.id, ja.label, ja.residue, ja.builtin], ['ja', '日语', 'ja', true]);
    assert.equal(ja.prompt, DEFAULT_PROMPT);
    const en = resolveLang(s, 'en');
    assert.deepEqual([en.id, en.residue, en.builtin], ['en', 'en', true]);
    assert.notEqual(en.prompt, DEFAULT_PROMPT);
    // 带 base:译法用自己的,残留检查和译名表提示跟 base 走
    const c1 = resolveLang(s, 'c1');
    assert.deepEqual([c1.id, c1.label, c1.prompt, c1.residue, c1.builtin], ['c1', '日语·口语', '译法一', 'ja', false]);
    assert.equal(c1.glossaryHint, ja.glossaryHint);
    const c2 = resolveLang(s, 'c2');
    assert.equal(c2.residue, 'en');
    assert.equal(c2.glossaryHint, en.glossaryHint);
    // 无 base:不查残留,提示是通用的那一句
    const c3 = resolveLang(s, 'c3');
    assert.deepEqual([c3.prompt, c3.residue, c3.builtin], ['译法三', 'none', false]);
    assert.ok(c3.glossaryHint && c3.glossaryHint !== ja.glossaryHint && c3.glossaryHint !== en.glossaryHint);
    // id 不存在(被删了):回退到日语;findLang 如实返回 null
    assert.equal(findLang(s, 'gone'), null);
    assert.equal(resolveLang(s, 'gone').id, 'ja');
    assert.equal(resolveLang({}, undefined).id, 'ja');
    assert.deepEqual(SOURCE_LANGS.map(l => l.id), ['ja', 'en']);
});

test('语言:设置归一化丢掉格式不对的项,新 id 不与内置和已有的冲突', () => {
    const s = readSettings(langCtx({ langs: [
        { id: 'c1', label: '可用', prompt: '译法', base: 'en' },
        { id: 'c2', label: '  ', prompt: '译法', base: null },      // 名字为空
        { id: 'c3', label: '没写译法', prompt: '', base: null },     // 译法为空
        { id: 'ja', label: '冒充内置', prompt: '译法', base: null }, // 与内置冲突
        { id: 'c1', label: '重复 id', prompt: '译法', base: null },
        { id: 'c4', label: '奇怪的 base', prompt: '译法', base: 'xx' },
        'not-an-object', null,
    ] }));
    assert.deepEqual(s.langs.map(l => [l.id, l.label, l.base]), [['c1', '可用', 'en'], ['c4', '奇怪的 base', null]]);
    assert.deepEqual(readSettings(langCtx({})).langs, []);
    const id = newLangId(s);
    assert.ok(id && id !== 'ja' && id !== 'en' && !s.langs.some(l => l.id === id));
});

test('语言:预设记的覆盖全局;预设没记、或记的语言已被删,用全局的', () => {
    const base = () => ({
        sourceLang: 'en',
        langs: [{ id: 'c1', label: '自定义', prompt: '译法', base: null }],
        presets: { '预设甲': { tags: ['content'], lang: 'c1' }, '预设乙': { tags: ['content'] }, '预设丙': { lang: 'gone' } },
    });
    assert.equal(effectiveLang(langCtx(base(), '预设甲')).id, 'c1');
    assert.equal(effectiveLang(langCtx(base(), '预设甲')).residue, 'none');
    assert.equal(effectiveLang(langCtx(base(), '预设乙')).id, 'en'); // 升级上来的用户:没记过,沿用原来的全局值
    assert.equal(effectiveLang(langCtx(base(), '预设丙')).id, 'en'); // 记的那个被删了
    assert.equal(effectiveLang(langCtx(base(), '没见过的预设')).id, 'en');
    // 写入时保留这个预设的其他字段;全局值不动
    const ctx = langCtx(base(), '预设乙');
    const s = readSettings(ctx);
    setPresetLang(ctx, s, 'ja');
    assert.deepEqual(s.presets['预设乙'], { tags: ['content'], lang: 'ja' });
    assert.equal(s.sourceLang, 'en');
    assert.equal(effectiveLang(ctx).id, 'ja');
    // 没有预设名:记在空名下
    const bare = langCtx(base(), '');
    setPresetLang(bare, readSettings(bare), 'c1');
    assert.equal(effectiveLang(bare).id, 'c1');
});

// ── 手改的段落 ──

import { saveManual, clearManual, isManual } from '../core/store.js';

const MANUAL_MES = '<content>\n一段目の文章です。\n\n二段目の文章です。\n\n三段目の文章です。\n</content>';
function manualMsg() {
    const tags = ['content'];
    const msg = { mes: MANUAL_MES, extra: {} };
    const units = segment(MANUAL_MES, tags).units;
    writeResults(msg, tags, new Map(units.map((u, i) => [u.fp, `机翻${i + 1}`])));
    return { msg, tags, units };
}

test('手改:写入并标记;文字没变不算手改;空文字、不存在的段落不接受', () => {
    const { msg, tags, units } = manualMsg();
    assert.equal(getRecord(msg).manual, undefined); // 没有手改段时不带这个字段
    assert.equal(getRecord(msg).v, 1);
    assert.equal(saveManual(msg, tags, units[1].fp, '  手改的第二段  '), true);
    assert.equal(getRecord(msg).segs[units[1].fp], '手改的第二段');
    assert.equal(isManual(msg, units[1].fp), true);
    assert.equal(isManual(msg, units[0].fp), false);
    assert.equal(getRecord(msg).v, 1);
    // 文字没变(只差首尾空白):什么都不改
    assert.equal(saveManual(msg, tags, units[0].fp, ' 机翻1\n'), false);
    assert.equal(isManual(msg, units[0].fp), false);
    assert.equal(getRecord(msg).segs[units[0].fp], '机翻1');
    assert.equal(saveManual(msg, tags, units[0].fp, '   '), false);
    assert.equal(getRecord(msg).segs[units[0].fp], '机翻1');
    assert.equal(saveManual(msg, tags, 'no-such-fp', '文字'), false);
    assert.equal(saveManual({ mes: MANUAL_MES, extra: {} }, tags, units[0].fp, '文字'), false); // 没有记录的楼
    // 显示跟着手改走
    renderDisplay(msg);
    assert.ok(msg.extra.display_text.includes('手改的第二段') && msg.extra.display_text.includes('机翻3'));
    // 给还没有译文的段落手写一段:缺段数跟着减
    const part = { mes: MANUAL_MES, extra: {} };
    writeResults(part, tags, new Map([[units[0].fp, '机翻1']]));
    assert.equal(getRecord(part).missing, 2);
    assert.equal(saveManual(part, tags, units[2].fp, '手写的第三段'), true);
    assert.equal(getRecord(part).missing, 1);
});

test('手改:普通写入保留标记;原文那一段变了就连译文带标记一起清;clearManual 只清标记', () => {
    const { msg, tags, units } = manualMsg();
    saveManual(msg, tags, units[0].fp, '手改一');
    saveManual(msg, tags, units[1].fp, '手改二');
    // 普通写入(补译、重建):标记不动
    writeResults(msg, tags, new Map([[units[2].fp, '新机翻3']]));
    assert.deepEqual(getRecord(msg).manual, { [units[0].fp]: true, [units[1].fp]: true });
    assert.equal(getRecord(msg).segs[units[0].fp], '手改一');
    assert.equal(getRecord(msg).segs[units[2].fp], '新机翻3');
    // 第二段的原文被改:那一段的旧译文和标记一起清掉,别的段落不受影响
    msg.mes = MANUAL_MES.replace('二段目の文章です。', '二段目を書き直した。');
    assert.equal(reconcile(msg, tags), true);
    const rec = getRecord(msg);
    assert.deepEqual(rec.manual, { [units[0].fp]: true });
    assert.equal(rec.segs[units[1].fp], undefined);
    assert.equal(rec.missing, 1);
    assert.equal(missingUnits(msg, tags).length, 1);
    // clearManual:只清标记,译文留着;清空后字段也拿掉
    assert.equal(clearManual(msg, [units[0].fp]), true);
    assert.equal(getRecord(msg).manual, undefined);
    assert.equal(getRecord(msg).segs[units[0].fp], '手改一');
    assert.equal(clearManual(msg, [units[0].fp]), false);
});

// ── 重翻(门闸 + 假模型) ──

import * as gate from '../core/gate.js';

function gateWorld(parallax = {}) {
    const world = { chat: [], chatId: 'chat-redo', calls: [], reply: (items) => reply(items), preset: '预设甲' };
    const ctx = () => ({
        chat: world.chat, chatId: world.chatId, characterId: undefined, characters: [], groupId: null,
        extensionSettings: world.settings,
        getCurrentChatId: () => world.chatId,
        getPresetManager: () => ({ getSelectedPresetName: () => world.preset }),
        saveMetadataDebounced() {}, saveSettingsDebounced() {},
    });
    world.settings = { parallax: { presets: { '预设甲': { tags: ['content'] } }, ...parallax } };
    gate.configure({
        getCtx: ctx, redraw: null, afterNotify: null, renderedIds: null,
        call: async (c, system, user) => {
            world.calls.push({ system, user });
            if (world.fail) throw new Error(world.fail);
            return world.reply(parseUser(user));
        },
    });
    gate.onChatChanged(); // 作废上一个测试留下的队列
    world.ctx = ctx;
    return world;
}

test('重翻整楼:只发没手改的段落,新译文盖掉旧的,手改段和标记保留', async () => {
    const w = gateWorld();
    const { msg, tags, units } = manualMsg();
    w.chat.push(msg);
    saveManual(msg, tags, units[1].fp, '手改的第二段');
    assert.deepEqual(gate.redoPlan(w.ctx(), 0), { fps: [units[0].fp, units[2].fp], manual: 1 });
    assert.equal(gate.retranslateFloor(w.ctx(), 0), true);
    await gate.whenIdle();
    assert.equal(w.calls.length, 1);
    assert.deepEqual(parseUser(w.calls[0].user).map(i => i.text), ['一段目の文章です。', '三段目の文章です。']);
    const rec = getRecord(msg);
    assert.equal(rec.segs[units[0].fp], fakeZh('一段目の文章です。'));
    assert.equal(rec.segs[units[2].fp], fakeZh('三段目の文章です。'));
    assert.equal(rec.segs[units[1].fp], '手改的第二段');
    assert.deepEqual(rec.manual, { [units[1].fp]: true });
    assert.equal(rec.missing, 0);
    // 全是手改段:没有可重翻的,不入队、不发请求
    saveManual(msg, tags, units[0].fp, '手改一');
    saveManual(msg, tags, units[2].fp, '手改三');
    assert.deepEqual(gate.redoPlan(w.ctx(), 0), { fps: [], manual: 3 });
    assert.equal(gate.retranslateFloor(w.ctx(), 0), false);
    await gate.whenIdle();
    assert.equal(w.calls.length, 1);
});

test('重翻整楼:调用失败、或模型漏段时,旧译文保留', async () => {
    const w = gateWorld();
    const { msg, units } = manualMsg();
    w.chat.push(msg);
    w.fail = 'HTTP 500';
    assert.equal(gate.retranslateFloor(w.ctx(), 0), true);
    await gate.whenIdle();
    assert.equal(w.calls.length, 1);
    assert.deepEqual(units.map(u => getRecord(msg).segs[u.fp]), ['机翻1', '机翻2', '机翻3']);
    assert.equal(getRecord(msg).missing, 0);
    // 模型始终漏掉第二段:翻成的两段换新,漏掉的那一段旧译文还在
    w.fail = null;
    w.reply = (items) => reply(items.filter(it => !it.text.includes('二段目')));
    assert.equal(gate.retranslateFloor(w.ctx(), 0), true);
    await gate.whenIdle();
    const rec = getRecord(msg);
    assert.equal(rec.segs[units[0].fp], fakeZh('一段目の文章です。'));
    assert.equal(rec.segs[units[1].fp], '机翻2');
    assert.equal(rec.segs[units[2].fp], fakeZh('三段目の文章です。'));
    assert.equal(rec.missing, 0);
});

test('重翻此段:只发这一段,成功后清手改标记;失败时译文和标记都不动', async () => {
    const w = gateWorld();
    const { msg, tags, units } = manualMsg();
    w.chat.push(msg);
    saveManual(msg, tags, units[1].fp, '手改的第二段');
    saveManual(msg, tags, units[2].fp, '手改的第三段');
    w.fail = 'HTTP 500';
    assert.equal(await gate.retranslateSeg(w.ctx(), 0, units[1].fp), false);
    assert.equal(getRecord(msg).segs[units[1].fp], '手改的第二段');
    assert.equal(isManual(msg, units[1].fp), true);
    w.fail = null;
    w.calls.length = 0;
    assert.equal(await gate.retranslateSeg(w.ctx(), 0, units[1].fp), true);
    assert.equal(w.calls.length, 1);
    assert.deepEqual(parseUser(w.calls[0].user).map(i => i.text), ['二段目の文章です。']);
    const rec = getRecord(msg);
    assert.equal(rec.segs[units[1].fp], fakeZh('二段目の文章です。'));
    assert.deepEqual(rec.manual, { [units[2].fp]: true }); // 别的段落的标记不受影响
    assert.equal(rec.segs[units[0].fp], '机翻1');
    assert.equal(rec.segs[units[2].fp], '手改的第三段');
    await gate.whenIdle();
});

test('重翻:不被同一楼的普通任务吞掉,反之亦然;翻译期间手改的段落不被盖掉', async () => {
    const w = gateWorld();
    const tags = ['content'];
    const msg = { mes: MANUAL_MES, extra: {} };
    const units = segment(MANUAL_MES, tags).units;
    writeResults(msg, tags, new Map([[units[0].fp, '机翻1']])); // 第二、三段缺
    w.chat.push(msg);
    let release;
    const hold = new Promise(r => { release = r; });
    const plain = w.reply;
    w.reply = async (items) => { await hold; return plain(items); };
    assert.equal(gate.enqueue(w.ctx(), 0, 'fill'), true);          // 普通任务(在跑)
    assert.equal(gate.retranslateFloor(w.ctx(), 0), true);         // 同一楼的重翻:照样入队
    assert.equal(gate.enqueue(w.ctx(), 0, 'manual'), false);       // 同键的普通任务:去重
    assert.equal(gate.retranslateFloor(w.ctx(), 0), false);        // 同一组段落的重翻:去重
    const one = gate.retranslateSeg(w.ctx(), 0, units[0].fp);      // 段落不同的重翻:另算
    // 普通任务还在等模型时,用户给缺的第三段手写了译文
    await new Promise(r => setTimeout(r, 5));
    assert.equal(gate.saveManualSeg(w.ctx(), 0, units[2].fp, '手写的第三段'), true);
    release();
    assert.equal(await one, true);
    await gate.whenIdle();
    const sent = w.calls.map(c => parseUser(c.user).map(i => i.text.slice(0, 3)));
    // 普通任务发缺的两段;整楼重翻这时第三段已是手改,只发前两段;最后是单段重翻
    assert.deepEqual(sent, [['二段目', '三段目'], ['一段目', '二段目'], ['一段目']]);
    const rec = getRecord(msg);
    assert.equal(rec.segs[units[2].fp], '手写的第三段');
    assert.deepEqual(rec.manual, { [units[2].fp]: true });
    assert.equal(rec.missing, 0);
});

test('重翻:语言在任务开始时按「当前预设 → 全局」取,残留检查跟着走', async () => {
    const w = gateWorld({
        sourceLang: 'ja',
        langs: [{ id: 'c1', label: '自定义', prompt: '自定义的译法正文', base: null }],
        presets: { '预设甲': { tags: ['content'], lang: 'c1' }, '预设乙': { tags: ['content'] } },
    });
    const mk = () => ({ mes: '<content>一段目の文章です。</content>', extra: {} });
    w.chat.push(mk(), mk());
    w.reply = (items) => items.map(it => `[[${it.n}]]\n译文里留着かな`).join('\n');
    gate.enqueue(w.ctx(), 0, 'manual');
    await gate.whenIdle();
    assert.ok(w.calls[0].system.startsWith('自定义的译法正文'));
    assert.equal(getRecord(w.chat[0]).missing, 0); // 无 base:不查残留,带假名的译文照收
    w.preset = '预设乙';                           // 这个预设没记:用全局的日语
    w.calls.length = 0;
    gate.enqueue(w.ctx(), 1, 'manual');
    await gate.whenIdle();
    assert.ok(w.calls[0].system.startsWith(DEFAULT_PROMPT));
    assert.equal(getRecord(w.chat[1])?.missing, 1); // 日语线:带假名 = 没翻成
});

test('解析:回复里的围栏都是模型自己加的,全部去掉;包整份输出的那对连同后面的结束语一起不要', () => {
    // 送出去的段落里没有围栏(由插件保管),模型给某一段套上的围栏不能留,否则和插件放回的叠成两层
    const m = parseReply('[[1]]\n前文\n[[2]]\n```html\n⟦1⟧油量九成⟦2⟧\n```\n[[3]]\n结尾');
    assert.deepEqual([...m.values()], ['前文', '⟦1⟧油量九成⟦2⟧', '结尾']);
    const m2 = parseReply('译文:\n```text\n[[1]]\n前文\n```js\nlet a = 1;\n```\n[[2]]\n后文\n```\n以上。');
    assert.deepEqual([...m2.values()], ['前文\nlet a = 1;', '后文']);
    // 外层只有开围栏(输出被截断),里面那一对不能当成它的收尾
    const m3 = parseReply('```\n<parallax_output>\n[[1]]\n甲\n[[2]]\n```\n乙\n```\n[[3]]\n丙');
    assert.deepEqual([...m3.values()], ['甲', '乙', '丙']);
    assert.deepEqual([...parseReply('```\n[[1]]\n甲\n[[2]]\n```\n乙\n```\n[[3]]\n丙').values()], ['甲', '乙', '丙']);
    // 行首的行内代码不是围栏
    assert.equal(parseReply('[[1]]\n```灯```亮了').get(1), '```灯```亮了');
});

// ── 围栏代码块 ──

import { blockKind, findFences, maskPage, pageText } from '../core/segment.js';
import { looksForeign } from '../core/translate.js';
import { segFor, usesPlainCut, canRecut } from '../core/store.js';

const F = '```';
const LETTER = `${F}\n友へ。\n\n鍵は青い缶の底です。\n雨の日は窓を閉めて。\n\n追伸、猫をよろしく。\n${F}`;
const CSS = `${F}css\n.lamp { color: #123456; }\n\n.lamp p { margin: 0; }\n${F}`;
const PAGE = `${F}html\n<!DOCTYPE html>\n<html>\n<head>\n<style>\n.box { padding: 8px; }\n\n.box p { margin: 0; }\n</style>\n</head>\n<body>\n<div class="box"><p>油の残りは三割です</p></div>\n\n<script>\nconst box = document.querySelector(".box");\n\nbox.dataset.ready = "1";\n</script>\n</body>\n</html>\n${F}`;
const wrapFloor = (...p) => `<content>\n${p.join('\n\n')}\n</content>`;
const fenceLines = (s) => s.split('\n').filter(l => /^\s*```/.test(l));
/** 假模型:逐段套 fn;记下每次请求收到的段落。 */
const echoCall = (log, fn = fakeZh) => async (sys, user) => {
    const items = ('\n' + user).split(/\n\[\[\d+\]\]\n/).slice(1);
    log.push(items);
    return `<parallax_output>\n${items.map((t, i) => `[[${i + 1}]]\n${fn(t, i)}`).join('\n')}\n</parallax_output>`;
};

test('代码块:中间有空行也算一整块,围栏行不进任何一段;没收尾的只有那一行单独留出来', () => {
    const mes = wrapFloor('手紙が届いた。', LETTER, '画面も直した。', CSS, '状態が映った。', PAGE, '夜が来た。');
    const { units, paras } = segment(mes, ['content']);
    assert.deepEqual(units.map(u => u.core.slice(0, 6)), ['手紙が届いた', '友へ。', '鍵は青い缶の', '追伸、猫をよ', '画面も直した', '状態が映った', '<!DOCT', '夜が来た。'].map(s => s.slice(0, 6)));
    for (const u of units) assert.ok(!u.core.includes(F) && !u.masked.includes(F), u.core);
    assert.deepEqual(paras.filter(p => p.skip === 'code').map(p => p.core), [CSS]);
    assert.equal(units.filter(u => u.page).length, 1);
    // 前后没有空行,围栏贴着正文:照样分得开
    assert.deepEqual(segment(`前の文。\n${F}\n中の文。\n${F}\n後の文。`, []).units.map(u => u.core), ['前の文。', '中の文。', '後の文。']);
    // 没收尾:围栏行留在原位,后面照常送翻;下一块不受牵连
    const open = `前の文。\n\n${F}\n\n中の文。\n\n${CSS}\n\n後の文。`;
    assert.deepEqual(segment(open, []).units.map(u => u.core), ['前の文。', '中の文。', '後の文。']);
    // 更长的外层围栏里可以有短的
    assert.equal(findFences('````\n```js\na\n```\n````').length, 1);
    // 注释里的围栏不算;CRLF 照认;波浪线装饰不是围栏
    assert.equal(segment(`<!--\n${F}\n-->\n\n本文。\n\n${F}\n手紙。\n${F}`, []).units.length, 2);
    assert.deepEqual(segment(`文。\r\n\r\n${F}\r\n手紙。\r\n${F}\r\n`, []).units.map(u => u.core), ['文。', '手紙。']);
    assert.deepEqual(segment('~~~歌~~~\n\n~~~ 夜の歌', []).units.map(u => u.core), ['~~~歌~~~', '~~~ 夜の歌']);
});

test('代码块:按语言标注分类;没有标注的看内容,拿不准当文字', () => {
    for (const l of ['css', 'js', 'JavaScript', 'python']) assert.equal(blockKind(l, '名前: 角色甲'), 'code', l);
    // yaml、json、xml 常用来写状态栏,里面的字要照常翻译
    for (const l of ['text', 'txt', 'plain', 'markdown', 'yaml', 'yml', 'json', 'xml']) assert.equal(blockKind(l, '<div>a</div>'), 'text', l);
    assert.equal(blockKind('html', '<p>字</p>'), 'page');
    assert.equal(blockKind('', '友へ。\n鍵は青い缶の底です。'), 'text');
    assert.equal(blockKind('手紙', '友へ。'), 'text');
    assert.equal(blockKind('', '<!DOCTYPE html>\n<html></html>'), 'page');
    assert.equal(blockKind('', '.a {\n  color: red;\n}\nlet b = 1;'), 'code');
    assert.equal(blockKind('', '一行目。\n二行目;'), 'text');
    // 网页里没有给人读的字:当代码,不送
    assert.deepEqual(segment(`${F}html\n<style>.a{}</style>\n<script>go(1); // メモ\n</script>\n${F}`, []).units, []);
});

test('代码块:网页整块一段,只露出要翻的字,代码连空行逐字还原', () => {
    const [u] = segment(PAGE, []).units;
    assert.equal(u.masked, '⟦1⟧油の残りは三割です⟦2⟧');
    assert.equal(unmask(u.masked, u.tokens), u.core);
    // 写在脚本里、给人看的台词照样露出来;普通脚本不露
    const js = '<div id="a"></div>\n<script>\nconst t = "灯りは二つ";\n\nshow(t);\n</script>';
    const m = maskPage(js);
    assert.ok(m.masked.includes('灯りは二つ') && !/\n[ \t]*\n/.test(m.masked));
    assert.equal(unmask(m.masked, m.tokens), js);
    assert.equal(maskPage('<script>const msg = "The lamp is lit again";</script>').masked.includes('The lamp is lit'), true);
    assert.equal(pageText(u.core).trim(), '油の残りは三割です');
});

test('代码块:翻完一次请求就齐,围栏的个数和位置与原文一致;代码逐字不变', async () => {
    const mes = wrapFloor('手紙が届いた。', LETTER, CSS, `${F}json\n{"a":1,"b":[2,3]}\n${F}`, PAGE, '夜が来た。');
    const units = segment(mes, ['content']).units;
    const log = [];
    const res = await translateUnits(units, { call: echoCall(log) });
    assert.equal(res.requests, 1);
    assert.equal(res.failed.size, 0);
    assert.ok(!log[0].join('\n').includes(F));
    const out = assemble(mes, ['content'], Object.fromEntries(res.done));
    assert.deepEqual(fenceLines(out), fenceLines(mes));
    assert.ok(out.includes(CSS));
    assert.equal(out, fakeZh(mes)); // 除了假名换成「译」,一个字节都没动
    // 网页块里的英文代码不算残留(英语线)
    const en = segment(`${F}html\n<script>const t = "角色甲"; // set the box ready now please\n</script><p>The lamp is lit tonight.</p>\n${F}`, []).units;
    const r2 = await translateUnits(en, { lang: 'en', call: echoCall([], t => t.replace('The lamp is lit tonight.', '今夜灯亮着。')) });
    assert.equal(r2.failed.size, 0);
});

test('不在围栏里的 <style> / <script>:整段跳过,夹在正文里的换成占位符,中间的空行不切', () => {
    const style = '<style>\n.a { margin: 0; }\n\n.b { margin: 0; }\n</style>';
    const seg = segment(`春が来た。\n\n${style}\n\n<script>go(1);</script>\n\n夏が来た。\n${style}`, []);
    assert.deepEqual(seg.paras.filter(p => p.skip === 'code').map(p => p.core), [style, '<script>go(1);</script>']);
    assert.deepEqual(seg.units.map(u => u.masked), ['春が来た。', '夏が来た。\n⟦1⟧']);
});

// ── 原样返回 ──

test('原样返回:看不出是待翻语言的直接收下,不重试', async () => {
    const zh = ['码头上的风停了下来,水面像一面镜子。', '角色甲把药箱放在栈桥边,抬头看了看天色。', '灯塔亮起来的时候,所有人都已经回家了。'];
    const log = [];
    const res = await translateUnits(segment(zh.join('\n\n'), []).units, { call: echoCall(log) });
    assert.equal(res.requests, 1);
    assert.equal(res.failed.size, 0);
    assert.equal(looksForeign('ja', '码头上的风停了下来。'), false);
    assert.equal(looksForeign('ja', '風が止んだ。'), true);
    assert.equal(looksForeign('ja', 'No cracks visible on deck.'), true); // 日文里夹的英文段落:再问一次
    assert.equal(looksForeign('ja', '晴れ → 曇り'), true);
    assert.equal(looksForeign('ja', 'GPS / WiFi'), false);
    assert.equal(looksForeign('en', '角色甲打开 GPS 看了一眼。'), false);
    assert.equal(looksForeign('en', 'The wind had stopped.'), true);
    assert.equal(looksForeign('none', '码头上的风停了下来。'), false);
    assert.equal(looksForeign('none', 'Le vent est tombé.'), true);
});

test('原样返回:待翻语言的一段最多再问一次,还是原样就收下;大部分都原样返回时照旧重试、不照收', async () => {
    const units = mkUnits(6);
    const log = [];
    const res = await translateUnits(units, { call: echoCall(log, t => (t.startsWith('第3段') ? t : fakeZh(t))) });
    assert.deepEqual(log.map(l => l.length), [6, 1]);
    assert.equal(res.failed.size, 0);
    assert.equal(res.done.get('fp2'), units[2].masked);
    // 模型偷懒,整楼原样交回:拆分重试到上限,仍算没翻成
    const lazy = await translateUnits(units, { call: echoCall([], t => t) });
    assert.equal(lazy.done.size, 0);
    assert.equal(lazy.failed.size, 6);
    assert.equal(lazy.requests, 8);
    // 补翻只送缺的那一段:比例按整楼算,不会因为「这次只有一段」就当成偷懒
    assert.equal((await translateUnits(units.slice(0, 1), { settled: 5, call: echoCall([], t => t) })).failed.size, 0);
    assert.equal((await translateUnits(units.slice(0, 1), { call: echoCall([], t => t) })).failed.size, 1);
});

// ── 带代码块的楼:重翻、手改、旧记录 ──

const itemsOf = (user) => ('\n' + user).split(/\n\[\[\d+\]\]\n/).slice(1);

test('带代码块的楼:重翻文字块里的一段只送里面的文字,代码框不散;原样交回时旧译文不动;网页手改保留空行', async () => {
    const w = gateWorld();
    const mes = wrapFloor('手紙が届いた。', LETTER, CSS, PAGE);
    const msg = { mes, extra: {} };
    w.chat.push(msg);
    gate.enqueue(w.ctx(), 0, 'manual');
    const call = (fn) => gate.configure({ call: async (c, s, user) => { w.calls.push({ user }); return itemsOf(user).map((t, i) => `[[${i + 1}]]\n${fn(t)}`).join('\n'); } });
    call(fakeZh);
    await gate.whenIdle();
    assert.equal(getRecord(msg).missing, 0);
    assert.equal(getRecord(msg).cut, 2);
    assert.deepEqual(fenceLines(msg.extra.display_text), fenceLines(mes));
    const units = segment(mes, ['content']).units;
    w.calls.length = 0;
    call(() => '新译文');
    assert.equal(await gate.retranslateSeg(w.ctx(), 0, units[1].fp), true);
    assert.deepEqual(itemsOf(w.calls[0].user), ['友へ。']);
    assert.ok(msg.extra.display_text.includes(`${F}\n新译文\n\n鍵译青译缶译底译译。`));
    assert.deepEqual(fenceLines(msg.extra.display_text), fenceLines(mes));
    call(t => t);
    assert.equal(await gate.retranslateSeg(w.ctx(), 0, units[1].fp), false);
    assert.equal(getRecord(msg).segs[units[1].fp], '新译文');
    // 网页那段手改:没动过不算改(译文里本来就有空行),改了只换改的字
    const page = units.find(u => u.page);
    const cur = getRecord(msg).segs[page.fp];
    assert.equal(gate.saveManualSeg(w.ctx(), 0, page.fp, cur), false);
    assert.equal(gate.saveManualSeg(w.ctx(), 0, page.fp, cur.replace('三割', '三成')), true);
    assert.equal(getRecord(msg).segs[page.fp], cur.replace('三割', '三成'));
});

/** 按旧版的样子存一份记录:旧切法的指纹,没有 cut 字段。segsOf(core, i) 返回 null = 那一段缺。 */
function oldRecord(mes, segsOf) {
    const units = segment(mes, ['content'], { plainCut: true }).units;
    const segs = {};
    units.forEach((u, i) => { const t = segsOf(u.core, i); if (t !== null) segs[u.fp] = t; });
    const extra = { parallax: { v: 1, src: srcFingerprint(mes), segs, missing: units.length - Object.keys(segs).length, at: 1, off: false, tags: ['content'] } };
    return { msg: { mes, extra }, units };
}

test('旧记录:按旧切法原样显示;没翻的纯代码段不再算缺;没有代码块的楼直接当新记录', () => {
    const mes = wrapFloor('手紙が届いた。', LETTER, CSS, '夜が来た。');
    const { msg, units } = oldRecord(mes, (c) => (c.includes('lamp') ? null : fakeZh(c)));
    assert.equal(usesPlainCut(msg), true);
    assert.equal(getRecord(msg).missing, 2);
    renderDisplay(msg);
    assert.equal(msg.extra.display_text, fakeZh(mes)); // 和旧版装回的一模一样
    assert.equal(missingUnits(msg, ['content']).length, 0);
    // 普通写入仍按旧切法存,旧译文一段不少
    const before = { ...getRecord(msg).segs };
    writeResults(msg, ['content'], new Map());
    assert.deepEqual(getRecord(msg).segs, before);
    assert.equal(getRecord(msg).missing, 0);
    assert.equal(getRecord(msg).cut, undefined);
    assert.equal(floorText(msg, ['content']).state, 'full');
    // 手改旧记录里带围栏的那一段
    assert.equal(saveManual(msg, ['content'], units[1].fp, `${F}\n手改的抬头`), true);
    assert.equal(canRecut(msg, ['content']), false); // 新切法里没有这一段,换了手改的就没了
    assert.equal(usesPlainCut(manualMsg().msg), false);
    // 换了原文(新 swipe 继承旧记录):旧条目清空,改用新切法
    const child = { mes: wrapFloor('別の文。', LETTER.replace(/[^\n`]+/g, '違う文。')), extra: structuredClone(msg.extra) };
    reconcile(child, ['content']);
    assert.deepEqual(getRecord(child).segs, {});
    assert.equal(getRecord(child).cut, 2);
});

test('旧记录:重翻此段不送围栏、代码框不散;整楼重翻换成新切法,没翻全就保留旧的', async () => {
    const w = gateWorld();
    const mes = wrapFloor('手紙が届いた。', LETTER, PAGE, '夜が来た。');
    const { msg, units } = oldRecord(mes, (c) => c.split('\n').filter(l => !l.startsWith(F)).join('\n').replace(/[ぁ-ゖ]/g, '旧')); // 旧版丢了围栏
    w.chat.push(msg);
    const call = (fn) => gate.configure({ call: async (c, s, user) => { w.calls.push({ user }); return itemsOf(user).map((t, i) => { const r = fn(t); return r === null ? '' : `[[${i + 1}]]\n${r}`; }).join('\n'); } });
    call(fakeZh);
    assert.equal(units[1].core, `${F}\n友へ。`);
    assert.equal(await gate.retranslateSeg(w.ctx(), 0, units[1].fp), true);
    assert.deepEqual(itemsOf(w.calls[0].user), ['友へ。']);
    assert.equal(getRecord(msg).segs[units[1].fp], `${F}\n友译。`);
    // 旧版丢掉的另外半边围栏跟着补上,别的字不动
    assert.deepEqual(fenceLines(msg.extra.display_text), fenceLines(mes));
    assert.equal(getRecord(msg).segs[units[3].fp], `追伸、猫旧旧旧旧旧。\n${F}`);
    // 有一段始终翻不出来:不换切法,别的段落的旧译文都还在
    const segsBefore = { ...getRecord(msg).segs };
    call((t) => (t.includes('油の残り') ? null : fakeZh(t)));
    assert.equal(gate.retranslateFloor(w.ctx(), 0), true);
    await gate.whenIdle();
    assert.equal(usesPlainCut(msg), true);
    assert.deepEqual(Object.keys(getRecord(msg).segs).sort(), Object.keys(segsBefore).sort());
    // 全翻成了:换成新切法,围栏回来了
    call(fakeZh);
    assert.equal(gate.retranslateFloor(w.ctx(), 0), true);
    await gate.whenIdle();
    assert.equal(getRecord(msg).cut, 2);
    assert.equal(getRecord(msg).missing, 0);
    assert.equal(msg.extra.display_text, fakeZh(mes));
});

test('导出:代码块整块不要,文字块保留,不漏 DOCTYPE', () => {
    assert.equal(stripMarkup(`甲\n\n${CSS}\n\n乙\n\n${F}\nfunction a() {\n  go(1);\n}\n${F}\n\n丙`), '甲\n\n乙\n\n丙');
    assert.equal(stripMarkup(`甲\n\n${PAGE}\n\n乙`), '甲\n\n油の残りは三割です\n\n乙');
    assert.equal(stripMarkup(`甲\n\n${LETTER}`), `甲\n\n${LETTER}`);
    // 旧版译文丢了围栏的楼
    assert.equal(stripMarkup(PAGE.split('\n').slice(1, -1).join('\n')), '油の残りは三割です');
});

test('解析:译文里以 [3]、【1】 开头的行不当成编号', () => {
    // 模型用了 [[n]]:只认这一种,数组的 [3], 和带编号的小标题都留在正文里
    const m = parseReply('<parallax_output>\n[[1]]\n{\n"a": [\n[3],\n[4]\n]\n}\n[[2]]\n[1] 灯塔的历史\n【2】早晨的准备\n</parallax_output>', 2);
    assert.equal(m.get(1), '{\n"a": [\n[3],\n[4]\n]\n}');
    assert.equal(m.get(2), '[1] 灯塔的历史\n【2】早晨的准备');
    assert.equal(m.size, 2);
    // 编号超出这一批的段数:当正文
    const m2 = parseReply('[[1]]\n第一段\n[[7]] 这不是编号\n[[2]]\n第二段', 2);
    assert.equal(m2.get(1), '第一段\n[[7]] 这不是编号');
    assert.equal(m2.get(2), '第二段');
    // 模型完全没用 [[n]] 时,宽松写法照旧认
    const m3 = parseReply('【1】第一段\n[2]\n第二段', 2);
    assert.equal(m3.get(1), '第一段');
    assert.equal(m3.get(2), '第二段');
});

test('导出:处理指令去掉、实体还原、数据块里的 title 留着、表格的格子不连在一起', async () => {
    const { stripMarkup } = await import('../core/export.js');
    assert.equal(stripMarkup('<?xml version="1.0"?>\n<status><title>灯塔看守</title><note>甲 &amp; 乙 &lt;3&gt; &#x4E2D;</note></status>'), '灯塔看守甲 & 乙 <3> 中');
    // 整页网页里的 <title> 是标签页名字,不要;<head> 整段不要
    assert.equal(stripMarkup('<!DOCTYPE html><html><head><title>面板</title><meta charset="utf-8"></head><body><p>正文</p></body></html>'), '正文');
    assert.equal(stripMarkup('<table><tr><th>星期</th><th>值班人</th></tr><tr><td>周一</td><td>角色甲</td></tr></table>'), '星期　值班人\n周一　角色甲');
});

// ── v0.2.4:键名、美化正则认的字、行首编号由插件保管 ──

import { keySpans, dataKind } from '../core/segment.js';
import { restoreLines } from '../core/translate.js';
import { regexLiterals, compileGuards, guardRanges, guardUnits } from '../core/guard.js';

/** 假模型:把每段里的假名词换成中文,占位符照抄;fn 可以另外糟蹋一下译文。 */
const fakeModel = (fn = (t) => t) => async (sys, user) => {
    const parts = user.split(/^\[\[(\d+)\]\]\n/m).slice(1);
    let out = '<parallax_output>\n';
    for (let i = 0; i < parts.length; i += 2) out += `[[${parts[i]}]]\n${fn(parts[i + 1].trim().replace(/[ぁ-ゖァ-ヺー]+/g, '译'))}\n`;
    return `${out}</parallax_output>`;
};

test('数据:yaml 的键名、缩进和列表横杠不送翻,只翻值;只剩数字的段落不送', async () => {
    const mes = ['```yaml', 'なまえ: 角色甲のともだち', 'きぶん: うれしい', 'もちもの:', '  - かさ', '  - ほん: ふるい', '', 'たいりょく: 10', 'まりょく: 5', '```'].join('\n');
    const seg = segment(mes, []);
    assert.equal(seg.units.length, 1);
    const u = seg.units[0];
    assert.equal(u.masked, '⟦1⟧ 角色甲のともだち\n⟦2⟧ うれしい\n⟦3⟧\n⟦4⟧かさ\n⟦5⟧ ふるい');
    assert.deepEqual(u.tokens, ['なまえ:', 'きぶん:', 'もちもの:', '  - ', '  - ほん:']);
    assert.equal(seg.paras.find(p => p.core.startsWith('たいりょく')).skip, 'symbol');
    let sent = '';
    const res = await translateUnits(seg.units, { call: async (s, user) => { sent = user; return fakeModel()(s, user); } });
    assert.ok(!/なまえ|きぶん|もちもの|ほん/.test(sent));
    const shown = assemble(mes, [], Object.fromEntries(res.done));
    assert.equal(shown, ['```yaml', 'なまえ: 角色甲译', 'きぶん: 译', 'もちもの:', '  - 译', '  - ほん: 译', '', 'たいりょく: 10', 'まりょく: 5', '```'].join('\n'));
});

test('数据:json 的键名不送翻;没有标注的代码块能当 JSON 读才算数据;台词样子的文字块不算', () => {
    const body = '{\n  "なまえ": "角色甲のいえ",\n  "かず": 3\n}';
    assert.equal(dataKind('', body), 'json');
    assert.equal(dataKind('', '角色甲: こんにちは\n角色乙: やあ'), null);
    assert.equal(dataKind('toml', ''), 'ini');
    const u = segment(`\`\`\`json\n${body}\n\`\`\``, []).units[0];
    assert.equal(u.masked, '{\n⟦1⟧ "角色甲のいえ",\n⟦2⟧ 3\n}');
    assert.deepEqual(keySpans('[せつ]\nなまえ = "あ"', 'ini').length, 2);
    // 没放进数据代码块的「名字: 台词」照常整行翻
    assert.equal(segment('角色甲: こんにちは', []).units[0].masked, '角色甲: こんにちは');
});

test('行首编号:原文里行首的 [[1]]、【2】、[3] 换成占位符,不会被当成新一段吞掉', async () => {
    const mes = '[[1]] はじまり\n[[2]] つづき\n\n【1】みだし\nほんぶん [[9]] はそのまま';
    const seg = segment(mes, []);
    assert.equal(seg.units[0].masked, '⟦1⟧ はじまり\n⟦2⟧ つづき');
    assert.equal(seg.units[1].masked, '⟦1⟧みだし\nほんぶん [[9]] はそのまま');
    const res = await translateUnits(seg.units, { call: fakeModel() });
    assert.equal(res.failed.size, 0);
    assert.equal(assemble(mes, [], Object.fromEntries(res.done)), '[[1]] 译\n[[2]] 译\n\n【1】译\n译 [[9]] 译');
});

const CARD_SCRIPTS = [
    { findRegex: '/<memo>\\s*とき：(.*?)\\s*\\n\\s*ところ：(.*?)\\s*\\n\\s*できごと：([\\s\\S]*?)\\s*<\\/memo>/g', replaceString: '', markdownOnly: true, placement: [2] },
    { findRegex: '/つぼみ｜(.+?)｜(.+)\\n?/g', replaceString: '', markdownOnly: true, placement: [2] },
    { findRegex: '/<memo>\\s*([\\s\\S]*?)\\s*<\\/memo>/g', replaceString: '', markdownOnly: true, placement: [2] },
    { findRegex: '/角色甲/g', replaceString: '<b>角色甲</b>', markdownOnly: true, placement: [2] },
    { findRegex: '/おわり：(.*)/g', replaceString: '', markdownOnly: true, placement: [2], disabled: true },
    { findRegex: '/まとめ：(.*)/g', replaceString: '', promptOnly: true, placement: [2] },
];

test('美化正则:源码里写死的字按顺序取出来;带量词的字、字符组、记号不算', () => {
    assert.deepEqual(regexLiterals('<memo>\\s*とき：(.*?)\\n(?:はな|つぼみ)｜[あ-ん]+x?y\\/z'), ['<memo>', 'とき：', 'はな', 'つぼみ', '｜', 'y/z']);
    assert.deepEqual(regexLiterals('a{2,3}b\\u3042\\.c'), ['bあ.c']);
});

test('美化正则:认的字不送翻、原样留在原位,卡片还能认出来;合并的行摆回去;关掉的、只管提示词的、整处都是写死的字的不管', async () => {
    const guards = compileGuards(CARD_SCRIPTS);
    assert.equal(guards.length, 3);
    const mes = '<memo>\nとき：あさ\nところ：角色甲のいえ\nできごと：あめがふった。\n</memo>\n\n<list>\nつぼみ｜かさをわすれた｜だいいち\nつぼみ｜まどがあいている｜だいに\n</list>\n\nおわり：またあした\nまとめ：角色甲はねむい';
    assert.deepEqual(guardRanges(mes, guards).map(([a, b]) => mes.slice(a, b)), ['とき：', 'ところ：', 'できごと：', 'つぼみ｜', '｜', 'つぼみ｜', '｜']);
    const seg = segment(mes, ['memo', 'list']);
    guardUnits(seg.units, mes, guards);
    assert.equal(seg.units[0].masked, '⟦1⟧あさ\n⟦2⟧角色甲のいえ\n⟦3⟧あめがふった。');
    assert.equal(seg.units[1].masked, '⟦1⟧かさをわすれた⟦2⟧だいいち\n⟦3⟧まどがあいている⟦4⟧だいに');
    // 模型把几行接成了一行、还加了缩进:行首的那几个摆回去,行中间的不动
    const res = await translateUnits(seg.units, { call: fakeModel(t => t.replace(/\n/g, ' ')) });
    assert.equal(res.failed.size, 0);
    const shown = assemble(mes, ['memo', 'list'], Object.fromEntries(res.done));
    assert.equal(shown, '<memo>\nとき：译\nところ：角色甲译\nできごと：译。\n</memo>\n\n<list>\nつぼみ｜译｜译\nつぼみ｜译｜译\n</list>\n\nおわり：またあした\nまとめ：角色甲はねむい');
    for (const s of CARD_SCRIPTS.slice(0, 2)) assert.ok(new RegExp(s.findRegex.slice(1, -2), 'g').test(shown));
    // 整楼翻译时,关掉的和只管提示词的正则认的字照常翻
    const whole = segment(mes, []);
    guardUnits(whole.units, mes, guards);
    assert.equal(whole.units.at(-1).masked, 'おわり：またあした\nまとめ：角色甲はねむい');
    assert.equal(restoreLines('a ⟦1⟧b\n  ⟦2⟧c ⟦3⟧', [1, 2]), 'a\n⟦1⟧b\n⟦2⟧c ⟦3⟧');
});
