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
    assert.ok(bare.text.startsWith('译文1\n\n译文2\n\n\n只翻了这一段') && !/第\d+章/.test(bare.text)); // 关掉小标题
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
