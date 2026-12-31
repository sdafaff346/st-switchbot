// Going to a 1:1 chat and back against a small stand-in for SillyTavern's chat files, including saves that fail.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { context as c, load } from './load.mjs';

const ssw = await load(['startCardMode', 'startFocusMode', 'switchFocus', 'backFromCard', 'backFromFocusSplit', 'backFromFocusStay', 'findOrigin',
    'originChanged', 'getState', 'getSettings', 'applyEdits', 'hashText', 'SRC_TAG', 'MSG_ID', 'takeNotes', 'appendLines', 'scenesOf', 'makeRecap',
    'buildPromptText', 'onCharacterRenamed', 'onChatRenamed', 'chatFileCandidates', 'avatarChain', 'findPastSolo', 'startOf', 'placeGuard', 'reportAiError']);

const copy = (x) => structuredClone(x);
let files; // "avatar/file" -> [header, ...messages]
let toasts;
let openFile;
let failHostSave; // SillyTavern's own save does nothing and does not say so
let failPost; // (avatar, file) => true: the server refuses the save
let failLists;
let ids = 0;

const texts = (key) => files[key].slice(1).map(m => m.mes);
const user = (mes) => ({ name: 'User', is_user: true, mes, send_date: `t${mes}` });
const bot = (mes) => ({ name: 'Bakery', is_user: false, mes, send_date: `t${mes}` });
const header = (integrity) => ({ chat_metadata: { integrity } });

function read(index, file) {
    const [head, ...messages] = copy(files[`${c.characters[index].avatar}/${file}`]);
    c.characterId = index;
    openFile = file;
    c.chat = messages;
    c.chatMetadata = head.chat_metadata;
}

beforeEach(() => {
    toasts = [];
    failHostSave = () => false;
    failPost = () => false;
    failLists = [];
    globalThis.toastr = new Proxy({}, { get: (_, kind) => (text) => { toasts.push(`${kind}: ${text}`); } });
    c.extensionSettings = {};
    c.characters = [{ avatar: 'bakery.png', name: 'Bakery' }, { avatar: 'rin.png', name: 'Rin' }];
    files = { 'bakery.png/group': [header('origin-id'), bot('a'), user('b'), bot('c')], 'rin.png/first': [header('x'), bot('hi')] };
    Object.assign(c, {
        POPUP_RESULT: {},
        getRequestHeaders: () => ({}),
        humanizedDateTime: () => 'now',
        uuidv4: () => `id${++ids}`,
        getCurrentChatId: () => openFile,
        setExtensionPrompt() {},
        async saveChat() {
            if (failHostSave()) return;
            files[`${c.characters[c.characterId].avatar}/${openFile}`] = copy([{ chat_metadata: c.chatMetadata }, ...c.chat]);
        },
        async selectCharacterById(i) { read(i, c.characters[i].chat); },
        async openCharacterChat(file) { read(c.characterId, file); },
        async reloadCurrentChat() { read(c.characterId, openFile); },
    });
    c.saveMetadata = c.saveChat;
    c.eventSource = { on() {}, async emit() {} };
    globalThis.fetch = async (url, req) => {
        const body = JSON.parse(req.body);
        const key = `${body.avatar_url}/${body.file_name}`;
        const answer = (data) => ({ ok: true, json: async () => copy(data) });
        if (url === '/api/chats/get') return answer(files[key] ?? []);
        if (url === '/api/chats/save') {
            if (failPost(body.avatar_url, body.file_name)) return { ok: false, status: 500, json: async () => ({}) };
            files[key] = body.chat;
            return answer({});
        }
        if (failLists.includes(body.avatar_url)) return { ok: false, status: 500 };
        return answer(Object.entries(files).filter(([k]) => k.startsWith(`${body.avatar_url}/`))
            .map(([k, f]) => ({ file_name: `${k.split('/')[1]}.jsonl`, chat_metadata: f[0].chat_metadata, chat_items: f.length - 1, mes: f.at(-1).mes, last_mes: 1 })));
    };
    read(0, 'group');
});

async function toSolo() {
    await ssw.startCardMode(1);
    assert.equal(ssw.getState().mode, 'card');
}
const back = async (options = {}) => ssw.backFromCard(ssw.getState(), await ssw.findOrigin(ssw.getState()), { merge: true, ...options });

test('1: a second try after a failed note does not add the messages twice', async () => {
    await toSolo();
    const solo = openFile;
    c.chat.push(user('yes'), user('yes'));
    // The merge is written, but the 1:1 chat cannot note it.
    failHostSave = () => !!c.chatMetadata.solo_switch?.mergedAt;
    await back();
    assert.match(toasts.join(), /error/);
    assert.deepEqual(texts('bakery.png/group'), ['a', 'b', 'c', 'yes', 'yes']);

    failHostSave = () => false;
    read(1, solo); // as after a page refresh
    c.chat.push(bot('later'));
    await back();
    assert.deepEqual(texts('bakery.png/group'), ['a', 'b', 'c', 'yes', 'yes', 'later']);
    assert.equal(openFile, 'group');
});

test('1: a message copied with SillyTavern keeps its place as a message of its own', async () => {
    await toSolo();
    c.chat.push(user('one'));
    await back();
    read(1, Object.keys(files).find(k => k.includes('1on1')).split('/')[1]);
    c.chat.push(copy(c.chat.at(-1)));
    await back();
    assert.deepEqual(texts('bakery.png/group'), ['a', 'b', 'c', 'one', 'one']);
});

test('2: an edit goes to the same message, not to one with the same text', async () => {
    files['bakery.png/group'] = [header('origin-id'), user('yes'), bot('x'), user('yes')];
    read(0, 'group');
    await toSolo();
    c.chat[0].mes = 'edited';
    files['bakery.png/group'].splice(1, 1);
    await back({ applyChanges: true });
    assert.deepEqual(texts('bakery.png/group'), ['x', 'yes']);
    assert.ok(toasts.some(x => x.includes('edited')), 'the edit that was left out is shown');
});

test('2: an edit still arrives when earlier messages were removed there', async () => {
    await toSolo();
    c.chat[1].mes = 'B';
    files['bakery.png/group'].splice(1, 1);
    await back({ applyChanges: true });
    assert.deepEqual(texts('bakery.png/group'), ['B', 'c']);
});

test('2: copies from v1.4.0 have no id and need the same place, text and time', () => {
    const edited = { mes: 'edited', is_user: true, send_date: 'first', [ssw.SRC_TAG]: { i: 0, h: ssw.hashText('yes') } };
    const other = [{ mes: 'yes', is_user: true, send_date: 'second' }];
    assert.equal(ssw.applyEdits(other, [edited]).length, 0);
    assert.equal(other[0].mes, 'yes');
    const same = [{ mes: 'yes', is_user: true, send_date: 'first' }];
    assert.equal(ssw.applyEdits(same, [edited]).length, 1);
});

test('3: a card that took over the old file name is not mistaken for the original', async () => {
    await toSolo();
    c.characters[0] = { avatar: 'new.png', name: 'Bakery' };
    c.characters.push({ avatar: 'bakery.png', name: 'Other' });
    files['new.png/group'] = files['bakery.png/group'];
    files['bakery.png/group'] = [header('other-id'), bot('unrelated')];
    ssw.onCharacterRenamed('bakery.png', 'new.png');
    assert.equal((await ssw.findOrigin(ssw.getState())).avatar, 'new.png');
    // Without the right chat nothing is guessed.
    delete files['new.png/group'];
    assert.equal(await ssw.findOrigin(ssw.getState()), null);
});

test('3: a 1:1 from before v1.4.1 finds its original by the copied texts', async () => {
    await toSolo();
    delete ssw.getState().originId;
    assert.equal((await ssw.findOrigin(ssw.getState())).file, 'group');
    files['bakery.png/group'] = [header('other-id'), bot('unrelated')];
    assert.equal(await ssw.findOrigin(ssw.getState()), null);
});

test('4: when the chat cannot be shortened, it stays whole and in 1:1 mode', async () => {
    await ssw.startFocusMode('Rin', '');
    c.chat.push(user('private'));
    failPost = (_avatar, file) => file === 'group';
    await ssw.backFromFocusSplit(ssw.getState());
    assert.deepEqual(c.chat.map(m => m.mes), ['a', 'b', 'c', 'private']);
    assert.equal(ssw.getState().name, 'Rin');
    assert.deepEqual(texts('bakery.png/group'), ['a', 'b', 'c', 'private']);
    assert.ok(Object.keys(files).some(k => k.includes('1on1')));
    assert.ok(!toasts.some(x => x.startsWith('success: 1:1')));
});

test('4: archiving moves the 1:1 part out', async () => {
    await ssw.startFocusMode('Rin', '');
    c.chat.push(user('private'));
    await ssw.backFromFocusSplit(ssw.getState());
    assert.deepEqual(texts('bakery.png/group'), ['a', 'b', 'c']);
    assert.equal(ssw.getState(), null);
    assert.deepEqual(texts(Object.keys(files).find(k => k.includes('1on1'))), ['a', 'b', 'c', 'private']);
});

test('5: a save that silently does nothing is noticed', async () => {
    failHostSave = () => true;
    await assert.rejects(ssw.startFocusMode('Rin', ''));
    assert.equal(ssw.getState(), null);
    await assert.rejects(ssw.startCardMode(1));
    assert.equal(openFile, 'group');
    assert.ok(!toasts.some(x => x.startsWith('success')));

    failHostSave = () => false;
    await ssw.startFocusMode('Rin', '');
    c.chat.push(user('private'));
    toasts.length = 0;
    failHostSave = () => true;
    await assert.rejects(ssw.backFromFocusStay(ssw.getState()));
    await assert.rejects(ssw.backFromFocusSplit(ssw.getState()));
    assert.equal(ssw.getState().name, 'Rin');
    assert.equal(c.chat.length, 4);
    assert.deepEqual(toasts, []);
});

test('6: another chat opened in between is noticed', async () => {
    await toSolo();
    const same = ssw.placeGuard(ssw.getState());
    assert.ok(same());
    read(0, 'group');
    assert.ok(!same());
});

test('7: any change in the original is noticed, also one of the same length', async () => {
    await toSolo();
    assert.equal(ssw.originChanged(ssw.getState(), await ssw.findOrigin(ssw.getState())), false);
    files['bakery.png/group'][2].mes = 'edited there';
    const origin = await ssw.findOrigin(ssw.getState());
    assert.equal(ssw.originChanged(ssw.getState(), origin), true);
    // Changed again after the user agreed: nothing is written.
    c.chat.push(user('new'));
    files['bakery.png/group'].push(user('other tab'));
    await ssw.backFromCard(ssw.getState(), origin, { merge: true });
    assert.deepEqual(texts('bakery.png/group'), ['a', 'edited there', 'c', 'other tab']);
});

test('15: without a valid start nothing is copied or cut', async () => {
    await toSolo();
    c.chat.push(user('new'));
    for (const bad of [undefined, null, -1, 99, '3']) {
        ssw.getState().baseLength = bad;
        assert.equal(ssw.startOf(ssw.getState()), -1);
        await back();
    }
    assert.deepEqual(texts('bakery.png/group'), ['a', 'b', 'c']);
    read(0, 'group');
    c.chatMetadata.solo_switch = { mode: 'focus', name: 'Rin' };
    await ssw.backFromFocusSplit(ssw.getState());
    assert.equal(c.chat.length, 3);
});

test('8: notes of names that differ only in case are joined, not dropped', () => {
    const saved = { Alice: { note: 'old' }, alice: { note: 'new' }, Bo: { note: 'other' } };
    assert.deepEqual(ssw.takeNotes(saved, 'ALICE'), { note: 'new\n\nold', memory: '' });
    assert.deepEqual(Object.keys(saved), ['Bo']);
});

test('9, 16: long chains of renames are followed', () => {
    for (let i = 0; i < 30; i++) ssw.onChatRenamed({ avatarId: 'a.png', oldFileName: `f${i}`, newFileName: `f${i + 1}` });
    assert.equal(ssw.chatFileCandidates(['a.png'], 'f0')[0], 'f30');
    ssw.onCharacterRenamed('a.png', 'b.png');
    ssw.onChatRenamed({ avatarId: 'b.png', oldFileName: 'f30', newFileName: 'last' });
    ssw.onCharacterRenamed('b.png', 'c.png');
    assert.equal(ssw.chatFileCandidates(['a.png', 'c.png'], 'f0')[0], 'last');
    for (let i = 0; i < 30; i++) ssw.onCharacterRenamed(`n${i}.png`, `n${i + 1}.png`);
    assert.equal(ssw.avatarChain('n0.png').at(-1), 'n30.png');
    ssw.onCharacterRenamed('n30.png', 'n0.png');
    assert.equal(ssw.avatarChain('n0.png').at(-1), 'n0.png');
    // Chains stored by older versions, and a loop.
    ssw.getSettings().avatarAliases = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`o${i}`, `o${i + 1}`]));
    assert.equal(ssw.avatarChain('o0').at(-1), 'o20');
    ssw.getSettings().avatarAliases = { x: 'y', y: 'x' };
    assert.deepEqual(ssw.avatarChain('x'), ['x', 'y']);
});

test('10: one card that cannot be read does not hide the others', async () => {
    await toSolo();
    read(0, 'group');
    ssw.getSettings().knownNames['bakery.png'] = ['Sena'];
    c.characters.push({ avatar: 'sena.png', name: 'Sena' });
    failLists = ['sena.png'];
    const first = await ssw.findPastSolo(c.characters[0]);
    assert.equal(first.items.length, 1);
    assert.deepEqual(first.failed, ['sena.png']);
    failLists = [];
    assert.deepEqual(await ssw.findPastSolo(c.characters[0], first.failed), { items: [], failed: [] });
});

test('11: says so when a request keeps running after a cancel', () => {
    const cancelled = Object.assign(new Error(), { name: 'AbortError' });
    c.mainApi = 'textgenerationwebui';
    ssw.reportAiError(cancelled);
    c.mainApi = 'openai';
    c.ChatCompletionService = { presetToGeneratePayload() {}, sendRequest() {} };
    ssw.reportAiError(cancelled);
    assert.deepEqual(toasts.map(x => x.split(':')[0]), ['warning', 'info']);
});

test('13: speech examples that do not fit are left out whole and counted', () => {
    assert.deepEqual(ssw.appendLines('note', ['Speech: calm', '- hi', '- yo']), { text: 'note\n\nSpeech: calm\nSpeech examples:\n- hi\n- yo', added: 3 });
    const full = 'x'.repeat(5990);
    assert.deepEqual(ssw.appendLines(full, ['- a long line']), { text: full, added: 0 });
});

test('14: each scene is summarized with the people who were there', async () => {
    await ssw.startFocusMode('Rin', '');
    c.chat.push(user('secret for Rin'));
    await ssw.switchFocus('Sena');
    c.chat.push(user('talk with Sena'));
    const scenes = ssw.scenesOf(ssw.getState());
    assert.deepEqual(scenes.map(x => [x.people, x.messages.map(m => m.mes)]), [[['Rin'], ['secret for Rin']], [['Sena'], ['talk with Sena']]]);

    let asked;
    c.mainApi = 'other';
    c.generateRaw = async (request) => { asked = request; return 'summary'; };
    const recap = await ssw.makeRecap(scenes, null);
    assert.match(asked.prompt, /Present: Rin\n[^<]*secret for Rin\n<\/scene>[^<]*<scene>\nPresent: Sena/);
    await ssw.backFromFocusStay(ssw.getState(), recap);
    assert.equal(c.chatMetadata.solo_switch.name, 'Rin, Sena');
    assert.match(ssw.buildPromptText(), /separate private scenes/);
});

test('7: messages of an interrupted merge do not count as a change', async () => {
    await toSolo();
    const solo = openFile;
    c.chat.push(user('new'));
    failHostSave = () => !!c.chatMetadata.solo_switch?.mergedAt;
    await back();
    failHostSave = () => false;
    read(1, solo);
    assert.equal(ssw.originChanged(ssw.getState(), await ssw.findOrigin(ssw.getState())), false);
});
