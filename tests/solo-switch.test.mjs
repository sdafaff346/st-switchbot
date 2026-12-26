// Run with: node --test "tests/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { STRINGS } from './strings.mjs';
import { context, load } from './load.mjs';

const ssw = await load(['t', 'josa', 'findIntruder', 'castNames', 'applyEdits', 'hashText', 'pickLore', 'showSummarized', 'withAvatar',
    'getState', 'trackEarlierMessages', 'onMessagesDeleted', 'chatFileCandidates', 'getSettings', 'splitCast', 'SRC_TAG', 'savedNotes']);
const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

test('all languages have the same texts and placeholders', () => {
    const keys = Object.keys(STRINGS.ko).sort();
    const holes = (text) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join();
    for (const [name, table] of Object.entries(STRINGS)) {
        assert.deepEqual(Object.keys(table).sort(), keys, name);
        for (const key of keys) assert.equal(holes(table[key]), holes(STRINGS.ko[key]), `${name} ${key}`);
    }
});

test('every text used in the code exists', () => {
    for (const [, key] of source.matchAll(/\bt\('([a-z_]+)'/g)) assert.ok(STRINGS.ko[key], key);
});

test('Korean particles follow the name', () => {
    assert.equal(ssw.t('ok_focus', { name: '린' }), '린과 1:1 모드를 켰어요.');
    assert.equal(ssw.t('intrusion_warn', { name: '세나' }), '세나가 끼어든 것 같아요');
    assert.equal(ssw.josa('하늘', '(으)로'), '로');
    assert.equal(ssw.josa('도빈', '(으)로'), '으로');
    assert.equal(ssw.josa('Rin', '이(가)'), '이(가)');
});

const CAST = ['세나', '도빈', 'Sena', '율', 'セナ', '塞娜'];
const OWN = ['린', 'Rin', 'リン', '琳'];
for (const [text, name] of [
    ['세나가 문을 열었다.', '세나'],
    ['린이 웃었다. 그때 도빈이 빵을 내려놓았다.', '도빈'],
    ['세나: 다녀왔어', '세나'],
    ['세나가 말했다. "왔어?"', '세나'],
    ['율: 안녕', '율'],
    ['율이 말했다.', '율'],
    ['Sena opened the door.', 'Sena'],
    ['Sena quietly walks in.', 'Sena'],
    ['セナがドアを開けた。', 'セナ'],
    ['塞娜推开了门。', '塞娜'],
]) test(`notices: ${text}`, () => assert.equal(ssw.findIntruder(text, CAST, OWN), name));

for (const text of [
    '세나는 지금 없다.',
    '세나가 만든 빵은 따뜻했다.',
    '세나가 좋아하는 빵을 린이 꺼냈다.',
    '린은 세나가 웃던 얼굴을 떠올렸다.',
    '"세나가 문을 열었다."',
    '세나는 어제 떠났다.',
    '세나는 린의 언니였다.',
    '린이 세나의 방을 가리켰다.',
    '규율이 엄격했다.',
    '율이 높았다.',
    "Sena's room was empty.",
    'Sena was the best baker in town.',
    'セナはいない。',
    '塞娜的房间空着。',
]) test(`stays quiet: ${text}`, () => assert.equal(ssw.findIntruder(text, CAST, OWN), ''));

test('names taken out of the list stay out', () => {
    context.characters = [{ avatar: 'bakery.png', name: '빵집' }];
    context.characterId = 0;
    ssw.getSettings().knownNames['bakery.png'] = ['린', '세나', '도빈'];
    assert.deepEqual(ssw.castNames({ mode: 'focus', name: '린', castOff: ['세나'] }), ['도빈']);
});

test('edits go back to the original without losing the old reply', () => {
    const original = [{ mes: 'a', is_user: false }, { mes: 'b', is_user: true }, { mes: 'c', is_user: false }];
    const copy = original.map((m, i) => ({ ...m, [ssw.SRC_TAG]: { i, h: ssw.hashText(m.mes) } }));
    copy[0].mes = 'A';
    copy[1].mes = 'B';
    copy[2].mes = 'C';
    original[2].mes = 'changed there too';
    const done = ssw.applyEdits(original, copy);
    assert.equal(done.length, 2);
    assert.deepEqual(original[0].swipes, ['a', 'A']);
    assert.equal(original[0].mes, 'A');
    assert.equal(original[0].swipe_info.length, 2);
    assert.equal(original[1].mes, 'B');
    assert.equal(original[2].mes, 'changed there too');
});

test('deleting earlier messages moves the start of the 1:1 part', () => {
    context.chat = ['a', 'b', 'c', 'd'].map(mes => ({ mes }));
    context.chatMetadata = { solo_switch: { mode: 'focus', name: '린', startIndex: 3 } };
    ssw.trackEarlierMessages();
    context.chat.splice(0, 2);
    ssw.onMessagesDeleted();
    assert.equal(ssw.getState().startIndex, 1);
});

test('messages hidden by the memory extension are shown again', () => {
    const [m] = ssw.showSummarized([{ mes: 'x', is_system: true, extra: { lm_hidden: true, lm_sig: 's', other: 1 } }]);
    assert.equal(m.is_system, false);
    assert.deepEqual(m.extra, { other: 1 });
});

test('a renamed chat file is still found', () => {
    ssw.getSettings().chatAliases = { 'bakery.png\nold': 'new' };
    assert.deepEqual(ssw.chatFileCandidates(['bakery.png'], 'old'), ['new', 'old']);
});

test('lorebook entries about the character come first', () => {
    const entries = [
        { keys: ['oven'], title: 'Oven', text: 'Rin repairs it.' },
        { keys: ['Rin'], title: 'Rin', text: 'A baker.' },
        { keys: ['sea'], title: 'Sea', text: 'Far away.' },
    ];
    assert.deepEqual(ssw.pickLore(entries, ['Rin']), ['Rin: A baker.', 'Oven: Rin repairs it.']);
});

test('a one-letter name is found in lorebook text only as a word', () => {
    const entries = ['린과 세나가 고친 오븐.', '기린이 산다.', '린넨 앞치마.'].map(text => ({ keys: [], title: '', text }));
    assert.deepEqual(ssw.pickLore(entries, ['린']), ['린과 세나가 고친 오븐.']);
});
