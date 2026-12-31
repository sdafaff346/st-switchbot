// Solo Switch - switch a multi-character bot chat into a 1:1 chat and back.
// Mode "card":  copy the chat into a new chat of a separate solo character card, merge back later (optional).
// Mode "focus": stay in the same chat/card and inject an instruction so only one character appears.

import { STRINGS, LANG_LABELS } from './i18n.js';

const MODULE_NAME = 'solo_switch';
const PROMPT_KEY = 'solo_switch_prompt';
// Second, deeper prompt: the notes/profile and memory of the 1:1 character (two-tier placement).
const PROFILE_KEY = 'solo_switch_profile';
const LOG = '[SoloSwitch]';
const LOADED_FLAG = Symbol.for('solo_switch.loaded');
const MAX_LIST = 300;

// Defaults of v1.1.x, kept to upgrade settings that were never edited.
const OLD_FOCUS_PROMPT = '[OOC: Private one-on-one scene. From now on, only {{focus}} is present with {{user}}. '
    + 'Other characters from the cast do not appear, speak, act, or get narrated unless {{user}} explicitly brings them in; '
    + 'this overrides any other instruction that puts the rest of the cast into the scene. '
    + 'Write only {{focus}}\'s dialogue, actions, and perspective, true to {{focus}}\'s established personality, voice, and relationship with {{user}}. '
    + 'Keep full continuity with earlier events, and keep writing in the same language as the story so far.]';

const OLD_BRIDGE_PROMPT = '[OOC: The earlier messages in this chat come from a story with several characters. '
    + 'From now on, the story continues as a one-on-one between {{user}} and {{char}}. '
    + 'Other characters from that story are not present unless {{user}} explicitly brings them in. '
    + 'Keep full continuity with earlier events, and keep writing in the same language as the story so far.]';

// v1.2: knowledge boundary, no writing for others, own voice (see docs/CHECKLIST.md for the sources).
const DEFAULT_FOCUS_PROMPT = '[OOC: Private one-on-one scene. From now on, only {{focus}} is present with {{user}}. '
    + 'Other characters from the cast do not appear, speak, act, or get narrated unless {{user}} explicitly brings them in; '
    + 'this overrides any other instruction that puts the rest of the cast into the scene. '
    + 'Write only {{focus}}\'s dialogue, actions, and perspective, true to {{focus}}\'s established personality, voice, and relationship with {{user}}. '
    + 'Earlier lines by other characters are context only: never continue or write their dialogue, actions, or thoughts. '
    + '{{focus}} only knows what {{focus}} witnessed or was told; events from scenes {{focus}} was absent from stay unknown to {{focus}} unless someone told them. '
    + 'Keep {{focus}}\'s own distinct speech habits and attitude, even if the group scenes had softened them. '
    + 'Keep full continuity with earlier events, and keep writing in the same language as the story so far.]';

const NOTE_LINE = 'Additional notes about {{focus}}: {{note}}';

const DEFAULT_BRIDGE_PROMPT = '[OOC: The earlier messages in this chat come from a story with several characters. '
    + 'From now on, the story continues as a one-on-one between {{user}} and {{char}}. '
    + 'Other characters from that story are not present unless {{user}} explicitly brings them in. '
    + '{{char}} only knows what {{char}} witnessed or was told; events from scenes {{char}} was absent from stay unknown to {{char}} unless someone told them. '
    + 'Keep {{char}}\'s own distinct speech habits and attitude, even if the group scenes had softened them. '
    + 'Keep full continuity with earlier events, and keep writing in the same language as the story so far.]';

// Shown for a few replies after going back to the multi-character bot.
const DEFAULT_REENTRY_PROMPT = '[OOC: The private scene between {{focus}} and {{user}} has ended and the rest of the cast is back. '
    + 'The other characters did not witness that private scene; they only know what {{focus}} or {{user}} chooses to tell them. '
    + 'Continue the group story with full continuity, in the same language as the story so far.]';

const RECAP_LINE = 'What happened in that private scene (known only to {{focus}} and {{user}}):\n{{recap}}';

// When the 1:1 part had several scenes with different people.
const APART_LINE = '[OOC: Those were separate private scenes. {{focus}}: each of them knows only the scenes they were in themselves, not the others\', unless someone tells them.]';
const APART_RECAP_LINE = 'What happened in those separate private scenes (each one known only to the people named for it and {{user}}):\n{{recap}}';

const GUEST_LINE = '[OOC: {{guest}} has joined the scene for now because {{user}} brought them in. '
    + '{{guest}} may speak and act until they leave; {{focus}} stays the main character.]';

// Generation types that must not receive the instruction (background calls of other extensions, impersonation).
// SillyTavern up to 1.19.1 ignores the filter callback of setExtensionPrompt for in-chat prompts,
// so the text itself is emptied for these generations (see applyPrompt) and the filter is kept for newer versions.
const SKIP_GEN_TYPES = new Set(['quiet', 'impersonate']);

const defaultSettings = Object.freeze({
    language: 'auto',
    copyMetadata: true,
    keepAvatars: true,
    bridgeNote: true,
    showChip: true,
    depth: 1,
    focusPrompt: DEFAULT_FOCUS_PROMPT,
    bridgePrompt: DEFAULT_BRIDGE_PROMPT,
    reentryNote: true,
    reentryCount: 3,
    reentryPrompt: DEFAULT_REENTRY_PROMPT,
    profileDepth: 4,
    detectIntrusion: true,
    elephantLink: true,
    lastTab: 'card',
    knownNames: {},
    avatarAliases: {},
    chatAliases: {},
    soloCards: {},
});

const MAX_ALIASES = 200;
const MAX_NOTE = 6000;
const MAX_CAST = 2000;
// Generation types that count as a reply for the re-entry countdown.
const REPLY_GEN_TYPES = new Set(['normal', 'swipe', 'regenerate', 'continue']);

let busy = false;
let currentGenType = null;
let countingReply = false;
/** @type {{chatId: string, mesId: number, name: string}|null} another cast member seems to talk in the last reply */
let intrusion = null;

// ---------- basics ----------

function ctx() {
    return SillyTavern.getContext();
}

function events() {
    const c = ctx();
    return c.eventTypes ?? c.event_types;
}

function getSettings() {
    const { extensionSettings } = ctx();
    if (!extensionSettings[MODULE_NAME] || typeof extensionSettings[MODULE_NAME] !== 'object') {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    const s = extensionSettings[MODULE_NAME];
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(s, key)) s[key] = structuredClone(defaultSettings[key]);
    }
    for (const key of ['knownNames', 'avatarAliases', 'chatAliases', 'soloCards']) {
        if (!s[key] || typeof s[key] !== 'object' || Array.isArray(s[key])) s[key] = {};
    }
    // Upgrade the instructions only when they are still the old defaults; edited ones are kept.
    if (s.focusPrompt === OLD_FOCUS_PROMPT) s.focusPrompt = DEFAULT_FOCUS_PROMPT;
    if (s.bridgePrompt === OLD_BRIDGE_PROMPT) s.bridgePrompt = DEFAULT_BRIDGE_PROMPT;
    return s;
}

function lang() {
    const chosen = getSettings().language;
    if (chosen && chosen !== 'auto' && STRINGS[chosen]) return chosen;
    let locale = 'en';
    try {
        locale = String(ctx().getCurrentLocale?.() || navigator.language || 'en').toLowerCase();
    } catch { /* ignore */ }
    if (locale.startsWith('ko')) return 'ko';
    if (locale.startsWith('ja')) return 'ja';
    if (locale.startsWith('zh')) return 'zh';
    return 'en';
}

function t(key, vars = {}) {
    const table = STRINGS[lang()] || STRINGS.en;
    let text = table[key] ?? STRINGS.en[key] ?? key;
    for (const [k, v] of Object.entries(vars)) {
        if (table === STRINGS.ko) text = text.replace(new RegExp(`\\{${k}\\}("?)(이\\(가\\)|은\\(는\\)|을\\(를\\)|와\\(과\\)|\\(으\\)로)`, 'g'), (_, quote, pair) => `{${k}}${quote}${josa(v, pair)}`);
        text = text.split(`{${k}}`).join(String(v));
    }
    return text;
}

/** Picks the Korean particle that fits the word before it; keeps both forms when the sound is unknown (Latin letters). */
function josa(word, pair) {
    const last = String(word ?? '').trim().slice(-1);
    let final; // index of the final consonant, 0 for none, 8 for ㄹ
    if (/[가-힣]/.test(last)) final = (last.charCodeAt(0) - 0xAC00) % 28;
    else if (/[0-9]/.test(last)) final = [21, 8, 0, 16, 0, 0, 1, 8, 8, 0][Number(last)];
    else return pair;
    if (pair === '(으)로') return final && final !== 8 ? '으로' : '로';
    const [closed, open] = { '이(가)': ['이', '가'], '은(는)': ['은', '는'], '을(를)': ['을', '를'], '와(과)': ['과', '와'] }[pair];
    return final ? closed : open;
}

function esc(text) {
    return String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[ch]));
}

function thumb(avatar) {
    if (!avatar || avatar === 'none') return '';
    try {
        return ctx().getThumbnailUrl('avatar', avatar);
    } catch {
        return '';
    }
}

function avatarHtml(avatar, name, cls = 'ssw-avatar') {
    const url = thumb(avatar);
    const initial = esc(String(name || '?').trim().charAt(0).toUpperCase() || '?');
    return url
        ? `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" decoding="async">`
        : `<span class="${cls} ssw-avatar-empty">${initial}</span>`;
}

function isGenerating() {
    const stop = document.getElementById('mes_stop');
    return !!stop && getComputedStyle(stop).display !== 'none';
}

// Background Reply (ST-Background-Reply) marks the message a background reply will land in with
// extra.bg_reply (on the message or one of its swipes). While such a marker is in the open chat,
// copying or trimming the chat would leave the reply stranded, so switching waits for it.
const BG_REPLY_MARK = 'bg_reply';

function hasBgMarker(msg) {
    if (msg?.extra?.[BG_REPLY_MARK]) return true;
    return Array.isArray(msg?.swipe_info) && msg.swipe_info.some(info => info?.extra?.[BG_REPLY_MARK]);
}

function hasPendingBackgroundReply() {
    try {
        return (ctx().chat ?? []).some(hasBgMarker);
    } catch {
        return false;
    }
}

/** Copies must never carry another chat's background-reply markers. */
function stripBgMarkers(messages) {
    for (const msg of messages) {
        if (msg?.extra) delete msg.extra[BG_REPLY_MARK];
        if (Array.isArray(msg?.swipe_info)) {
            for (const info of msg.swipe_info) if (info?.extra) delete info.extra[BG_REPLY_MARK];
        }
    }
    return messages;
}

/** '' when it is safe to copy, trim or leave the open chat. */
function busyReason() {
    if (isGenerating()) return t('err_busy');
    if (hasPendingBackgroundReply()) return t('err_bg_reply');
    return '';
}

/** '' when no memory job of 코끼리를 생각하지마 could write the same chat files while chats are copied, merged or trimmed. */
function elephantWait() {
    if (!getSettings().elephantLink || !elephantApi()) return '';
    return elephantBusy() || elephantBackgroundRunning() ? t('err_elephant_busy') : '';
}

/** Blocks the screen while chats are copied, so nothing else can switch the chat halfway (ST 1.17+). */
function showLoader() {
    try {
        const loader = ctx().loader;
        if (typeof loader?.show !== 'function') return null;
        return loader.show({
            blocking: true,
            toastMode: loader.ToastMode?.STATIC ?? 'static',
            slug: 'solo_switch',
            title: t('title'),
            message: t('working'),
        });
    } catch (err) {
        console.warn(LOG, 'loader failed', err);
        return null;
    }
}

/** Runs one switch operation at a time and keeps the UI in sync afterwards. */
async function exclusive(fn) {
    if (busy) {
        toastr.info(t('err_working'));
        return;
    }
    busy = true;
    document.body.classList.add('ssw-busy');
    const loading = showLoader();
    try {
        await fn();
    } catch (err) {
        console.error(LOG, err);
        toastr.error(t('err_save'));
    } finally {
        try { await loading?.hide(); } catch { /* ignore */ }
        busy = false;
        document.body.classList.remove('ssw-busy');
        refreshAll();
    }
}

// ---------- chat state ----------

/** @returns {any|null} validated state of the open chat */
function getState() {
    const meta = ctx().chatMetadata?.[MODULE_NAME];
    if (!meta || typeof meta !== 'object') return null;
    if (meta.mode === 'card' && meta.originFile && (meta.originAvatar || meta.originName)) return meta;
    if (meta.mode === 'focus' && typeof meta.name === 'string' && meta.name.trim()) return meta;
    return null;
}

/** Re-entry note left after going back to the multi-character bot (mode 'reentry'). */
function getReentry() {
    const meta = ctx().chatMetadata?.[MODULE_NAME];
    if (!meta || meta.mode !== 'reentry') return null;
    if (typeof meta.name !== 'string' || !meta.name.trim() || !(Number(meta.left) > 0)) return null;
    return meta;
}

/**
 * The 1:1 messages grouped by who was there: another character or a guest makes another scene.
 * @returns {{people: string[], messages: any[]}[]}
 */
function scenesOf(st) {
    const start = startOf(st);
    if (start < 0) return [];
    const now = partOf(st);
    const scenes = new Map();
    for (const m of ctx().chat.slice(start)) {
        const part = m?.[PART_TAG] ?? now;
        const people = [part.name, part.guest].filter(Boolean);
        const key = people.map(normKey).join('|');
        if (!scenes.has(key)) scenes.set(key, { people, messages: [] });
        scenes.get(key).messages.push(m);
    }
    return [...scenes.values()];
}

function peopleIn(scenes) {
    const byKey = new Map(scenes.flatMap(x => x.people).map(n => [normKey(n), n]));
    return [...byKey.values()].join(', ');
}

function makeReentry(scenes, recap) {
    const s = getSettings();
    const count = Math.min(20, Math.max(0, Number(s.reentryCount) || 0));
    const name = peopleIn(scenes);
    if (!s.reentryNote || !count || !name) return null;
    return { mode: 'reentry', name, left: count, recap: String(recap ?? '').slice(0, MAX_NOTE), createdAt: Date.now(), ...(scenes.length > 1 ? { apart: true } : {}) };
}

/** The 1:1 character's name in either mode. */
function focusName(st) {
    return String((st?.mode === 'card' ? st.soloName : st?.name) ?? '').trim();
}

const baseKey = (st) => (st.mode === 'card' ? 'baseLength' : 'startIndex');

/** Index of the first 1:1 message, or -1 when the stored value is missing or cannot be right. */
function startOf(st) {
    const start = st?.[baseKey(st)];
    return Number.isInteger(start) && start >= 0 && start <= ctx().chat.length ? start : -1;
}

/** Tells later whether the same 1:1 part is still open: dialogs and AI requests take time. */
function placeGuard(st) {
    const chatId = ctx().getCurrentChatId();
    const avatar = currentCharacter()?.avatar;
    const { mode, createdAt } = st;
    return () => {
        const now = getState();
        return now?.mode === mode && now.createdAt === createdAt && ctx().getCurrentChatId() === chatId && currentCharacter()?.avatar === avatar;
    };
}

/** @type {WeakSet<object>|null} messages of the open chat from before the 1:1 part */
let earlierMessages = null;

/** Notes which messages were there before the 1:1 part, so deleting some of them can move its start. */
function trackEarlierMessages() {
    earlierMessages = null;
    const st = getState();
    const { chat } = ctx();
    const base = st?.[baseKey(st)];
    if (!st || !chat?.length || !Number.isFinite(base)) return;
    // A branch made inside the earlier part is shorter than the stored start.
    if (base > chat.length) st[baseKey(st)] = chat.length;
    earlierMessages = new WeakSet(chat.slice(0, Math.max(0, base)));
}

/** Without this, new 1:1 messages would be counted as earlier ones after a deletion and left out when going back. */
function onMessagesDeleted() {
    const st = getState();
    const { chat } = ctx();
    if (!st || !earlierMessages) return;
    const key = baseKey(st);
    const before = Number(st[key]);
    let start = 0;
    chat.forEach((m, i) => { if (earlierMessages.has(m)) start = i + 1; });
    if (start === before) return;
    st[key] = start;
    Promise.resolve(ctx().saveMetadata?.()).catch(err => console.warn(LOG, err));
}

/** Counts a finished reply against the re-entry note, and removes it when used up. */
function consumeReentry() {
    const c = ctx();
    const meta = getReentry();
    if (!meta) return;
    meta.left = Number(meta.left) - 1;
    if (meta.left <= 0) delete c.chatMetadata[MODULE_NAME];
    renderStatus();
    Promise.resolve(c.saveMetadata?.()).catch(err => console.warn(LOG, err));
}

function currentCharacter() {
    const c = ctx();
    if (c.groupId) return null;
    if (c.characterId === undefined || c.characterId === null) return null;
    return c.characters[c.characterId] ?? null;
}

/** The names a card's picture file has had since, following the renames recorded by onCharacterRenamed. */
function avatarChain(avatar) {
    const aliases = getSettings().avatarAliases;
    const chain = [avatar];
    for (let next = aliases[avatar]; next && !chain.includes(next); next = aliases[next]) chain.push(next);
    return chain;
}

function resolveAvatar(avatar) {
    return avatarChain(avatar).at(-1);
}

function chatAliasKey(avatar, file) {
    return `${avatar}\n${file}`;
}

/** Possible current names of a chat file, newest first, following chat renames (ST 1.18+). */
function chatFileCandidates(avatars, file) {
    const aliases = getSettings().chatAliases;
    const found = [];
    let current = file;
    for (;;) {
        const next = avatars.map(a => aliases[chatAliasKey(a, current)]).find(Boolean);
        if (!next || next === file || found.includes(next)) break;
        found.unshift(next);
        current = next;
    }
    return [...found, file];
}

/** The multi-character card by file name, rename or name. findOrigin checks that the chat is the right one. */
function findOriginIndex(st) {
    const list = ctx().characters;
    const only = (found) => (found.length === 1 ? found[0] : -1);
    const where = (test) => list.map((ch, i) => (ch && test(ch) ? i : -1)).filter(i => i >= 0);
    const chain = avatarChain(st.originAvatar);
    const byFile = where(ch => chain.includes(ch.avatar));
    // Another card can have taken over the old file name; then the card's name decides.
    if (byFile.length > 1) return only(byFile.filter(i => list[i].name === st.originName));
    return byFile.length ? byFile[0] : only(where(ch => ch.name === st.originName));
}

/** Whether a chat file is the one this 1:1 was copied from. */
function isOriginChat(st, data) {
    const id = data.header?.chat_metadata?.integrity;
    if (st.originId && id) return st.originId === id;
    // Chats started before v1.4.1 did not note the id, so the copied texts are compared.
    const copied = ctx().chat.slice(0, Math.max(0, startOf(st))).map(m => m?.mes);
    const there = new Set(data.messages.map(m => m?.mes));
    return copied.filter(mes => there.has(mes)).length * 2 >= copied.length;
}

function originInfo(index, file, data) {
    // 1:1 messages an interrupted merge has already put there are not a change.
    const mine = new Set(ctx().chat.slice(Math.max(0, startOf(getState()))).map(m => m?.[MSG_ID]).filter(Boolean));
    return {
        index,
        avatar: ctx().characters[index].avatar,
        file,
        id: data.header?.chat_metadata?.integrity,
        digest: digestOf(data.messages),
        others: data.messages.filter(m => !mine.has(m?.[MSG_ID])),
    };
}

/** The card and chat file this 1:1 was copied from, or null when that is not certain. */
async function findOrigin(st) {
    const list = ctx().characters;
    const chain = avatarChain(st.originAvatar);
    const cards = new Set([findOriginIndex(st), ...list.map((ch, i) => (ch && (chain.includes(ch.avatar) || ch.name === st.originName) ? i : -1))]);
    for (const index of cards) {
        const card = list[index];
        if (!card) continue;
        for (const file of chatFileCandidates([...new Set([...chain, card.avatar])], st.originFile)) {
            const data = await fetchChatFile(card, file);
            if (data && isOriginChat(st, data)) return originInfo(index, file, data);
        }
    }
    return null;
}

async function postJson(url, body) {
    const res = await fetch(url, {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        cache: 'no-cache',
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${url} failed: ${res.status}`);
    return await res.json();
}

// ---------- marks on messages ----------
// Kept on the message itself, not in extra: SillyTavern swaps extra when a message is swiped.

// Which 1:1 part a message belongs to ({ id, name, guest }), for the start and end lines in the chat.
const PART_TAG = 'solo_switch_part';
// In a copied chat: where the message is in the multi-character chat and a hash of its text there ({ i, h }).
const SRC_TAG = 'solo_switch_src';
// The same id on a message and its copy, so a message is found again whatever happened around it.
const MSG_ID = 'solo_switch_id';

/** Gives the messages from this index on an id. SillyTavern's "copy message" also copies the id, so a repeated one is replaced. */
function ensureIds(messages, from = 0) {
    const seen = new Set();
    messages.forEach((m, i) => {
        if (!m) return;
        if (i >= from && (!m[MSG_ID] || seen.has(m[MSG_ID]))) m[MSG_ID] = ctx().uuidv4();
        if (m[MSG_ID]) seen.add(m[MSG_ID]);
    });
}

function hashText(text) {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (const ch of String(text ?? '')) {
        const n = ch.codePointAt(0);
        a = Math.imul(a ^ n, 2654435761);
        b = Math.imul(b ^ n, 1597334677);
    }
    return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

/** Changes when a message text was added, removed or edited. */
function digestOf(messages) {
    return hashText(messages.map(m => m?.mes ?? '').join('\u0001'));
}

function partOf(st) {
    const name = focusName(st);
    const guest = String(st.guest ?? '').trim();
    return { id: `${st.createdAt ?? 0}:${name}`, name, ...(guest ? { guest } : {}) };
}

/** Marks the 1:1 messages of the open chat that have no mark yet. */
function tagPart(st) {
    const start = startOf(st);
    if (start < 0) return;
    for (const m of ctx().chat.slice(start)) if (m && !m[PART_TAG]) m[PART_TAG] = partOf(st);
}

let partTimer = null;

function markPartsSoon() {
    clearTimeout(partTimer);
    partTimer = setTimeout(() => {
        try { markParts(); } catch (err) { console.warn(LOG, err); }
    }, 50);
}

/** Draws a small line where a 1:1 part starts and ends. */
function markParts() {
    const { chat } = ctx();
    const st = getState();
    const start = st ? startOf(st) : -1;
    const now = start >= 0 ? partOf(st) : null;
    const at = (i) => chat[i]?.[PART_TAG] ?? (now && chat[i] && i >= start ? now : null);
    document.querySelectorAll('#chat .mes[mesid]').forEach(el => {
        const i = Number(el.getAttribute('mesid'));
        const part = at(i);
        const starts = !!part && at(i - 1)?.id !== part.id;
        const ends = !!part && i < chat.length - 1 && at(i + 1)?.id !== part.id;
        el.classList.toggle('ssw-part-start', starts);
        el.classList.toggle('ssw-part-end', ends);
        if (starts) el.dataset.sswStart = t('part_start', { name: part.name });
        else delete el.dataset.sswStart;
        if (ends) el.dataset.sswEnd = t('part_end', { name: part.name });
        else delete el.dataset.sswEnd;
    });
}

/** Copied messages the user edited or swiped in the 1:1 chat. */
function editedEarlier(st) {
    return ctx().chat.slice(0, Math.max(0, startOf(st))).filter(m => m?.[SRC_TAG]?.h && m[SRC_TAG].h !== hashText(m.mes));
}

/** Where the original of a copied message is now, or -1 when that is not certain. */
function findOriginal(messages, m) {
    const { i, h } = m[SRC_TAG];
    if (m[MSG_ID]) {
        const at = messages.map((x, k) => (x?.[MSG_ID] === m[MSG_ID] ? k : -1)).filter(k => k >= 0);
        return at.length === 1 ? at[0] : -1;
    }
    // Copies made by v1.4.0 have no id: only the same place, text and time count.
    const old = messages[i];
    const sameTime = old?.send_date === m.send_date || (m.swipe_info ?? []).some(x => x?.send_date === old?.send_date);
    return old && hashText(old.mes) === h && sameTime ? i : -1;
}

/**
 * Writes those changes into the multi-character messages. A message that was changed or removed there too is
 * left alone. An AI message keeps its old text as another swipe.
 * @returns {{m: any, i: number}[]} what was applied
 */
function applyEdits(messages, edited) {
    const done = [];
    for (const m of edited) {
        const at = findOriginal(messages, m);
        const old = messages[at];
        if (!old || !!old.is_user !== !!m.is_user) continue;
        // Already there from an earlier try.
        if (old.mes === m.mes) {
            done.push({ m, i: at });
            continue;
        }
        if (hashText(old.mes) !== m[SRC_TAG].h) continue;
        const extra = { ...(old.extra ?? {}) };
        // These describe the old text.
        for (const key of ['display_text', 'token_count', 'reasoning', 'reasoning_duration', 'reasoning_display_text']) delete extra[key];
        if (!old.is_user) {
            if (!Array.isArray(old.swipes) || !old.swipes.length) {
                old.swipes = [old.mes];
                old.swipe_id = 0;
            }
            const current = Math.min(old.swipes.length - 1, Math.max(0, Number(old.swipe_id) || 0));
            old.swipes[current] = old.mes;
            const info = Array.isArray(old.swipe_info) ? old.swipe_info : [];
            old.swipe_info = old.swipes.map((_, k) => info[k] ?? { send_date: old.send_date, extra: k === current ? structuredClone(old.extra ?? {}) : {} });
            old.swipes.push(m.mes);
            old.swipe_info.push({ send_date: m.send_date, extra: structuredClone(extra) });
            old.swipe_id = old.swipes.length - 1;
        }
        old.mes = m.mes;
        old.extra = extra;
        done.push({ m, i: at });
    }
    return done;
}

function copyMetadataFrom(source, copy = getSettings().copyMetadata) {
    const meta = copy ? structuredClone(source ?? {}) : {};
    delete meta[MODULE_NAME];
    meta.integrity = ctx().uuidv4();
    return meta;
}

function makeHeader(metadata) {
    return { chat_metadata: metadata, user_name: 'unused', character_name: 'unused' };
}

// Messages moved between cards remember who wrote them (extra.solo_switch_name), because ST renames
// every AI message in a card's chats when that card is renamed.
const NAME_TAG = 'solo_switch_name';

/**
 * 코끼리를 생각하지마 hides messages after summarizing them. In a chat that does not get that summary
 * the copies would be lost to the AI, so they are shown again there and can be summarized anew.
 */
function showSummarized(messages) {
    for (const m of messages) {
        if (!m?.extra) continue;
        if (m.is_system && m.extra.lm_hidden) m.is_system = false;
        for (const tag of ['lm_hidden', 'lm_owner', 'lm_at', 'lm_sig']) delete m.extra[tag];
    }
    return messages;
}

function withAvatar(messages, avatar) {
    const url = getSettings().keepAvatars ? thumb(avatar) : '';
    for (const m of messages) {
        // Hidden replies (is_system without a type) are still the card's own; real system messages have a type.
        if (!m || m.is_user || (m.is_system && m.extra?.type)) continue;
        if (typeof m.name === 'string' && m.name) {
            m.extra = (m.extra && typeof m.extra === 'object') ? m.extra : {};
            if (!m.extra[NAME_TAG]) m.extra[NAME_TAG] = m.name;
        }
        if (url && !m.force_avatar) m.force_avatar = url;
    }
    return messages;
}

function avatarFileFromUrl(url) {
    try {
        return new URL(String(url), 'http://localhost/').searchParams.get('file');
    } catch {
        return null;
    }
}

/** Moved messages point at a card's picture by file name; follow renames so they never show a broken image. */
function fixStaleAvatars() {
    const aliases = getSettings().avatarAliases;
    if (!aliases || !Object.keys(aliases).length) return;
    const c = ctx();
    const chatId = c.getCurrentChatId();
    let changed = false;
    c.chat.forEach((m, i) => {
        if (!m?.force_avatar) return;
        const file = avatarFileFromUrl(m.force_avatar);
        if (!file || !aliases[file]) return;
        const target = resolveAvatar(file);
        const url = thumb(target);
        if (!url || target === file) return;
        m.force_avatar = url;
        const img = document.querySelector(`#chat .mes[mesid="${i}"] .avatar img`);
        if (img) img.src = url;
        changed = true;
    });
    if (changed) {
        setTimeout(() => {
            if (ctx().getCurrentChatId() === chatId) ctx().saveChat();
        }, 300);
    }
}

async function fetchChatFile(character, fileName) {
    const res = await fetch('/api/chats/get', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        cache: 'no-cache',
        body: JSON.stringify({ ch_name: character.name, file_name: fileName, avatar_url: character.avatar }),
    });
    if (!res.ok) throw new Error(`get chat failed: ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return null;
    const [header, ...messages] = data;
    return { header, messages };
}

/** /api/chats/get with no file name creates the card's chat folder if it is missing. */
async function ensureChatFolder(character) {
    try {
        await fetchChatFile(character, '');
    } catch { /* the save call reports real problems */ }
}

async function saveChatFile(character, fileName, header, messages) {
    const res = await fetch('/api/chats/save', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        cache: 'no-cache',
        body: JSON.stringify({
            ch_name: character.name,
            file_name: fileName,
            chat: [header, ...messages],
            avatar_url: character.avatar,
        }),
    });
    if (!res.ok) {
        let detail = '';
        try { detail = JSON.stringify(await res.json()); } catch { /* ignore */ }
        throw new Error(`save chat failed: ${res.status} ${detail}`);
    }
    if (!isSaved(await fetchChatFile(character, fileName), messages, header.chat_metadata?.[MODULE_NAME])) throw new Error('the saved chat file is not complete');
}

/** Compares a chat file with what should be in it: texts, our marks and our state. */
function isSaved(file, messages, state) {
    const marks = (m) => JSON.stringify([m?.mes, m?.[MSG_ID], m?.[PART_TAG], m?.[SRC_TAG]]);
    return !!file && file.messages.length === messages.length
        && file.messages.every((m, i) => marks(m) === marks(messages[i]))
        && JSON.stringify(file.header?.chat_metadata?.[MODULE_NAME]) === JSON.stringify(state);
}

/** Saves the open chat and reads it back: SillyTavern's own save does not tell its caller when it failed. */
async function saveOpenChat() {
    const me = currentCharacter();
    const chatId = ctx().getCurrentChatId();
    // The second try is for a message that arrived while the first was being checked.
    for (let i = 0; i < 2; i++) {
        await ctx().saveChat();
        const file = await fetchChatFile(me, chatId);
        if (ctx().getCurrentChatId() !== chatId || currentCharacter()?.avatar !== me.avatar) throw new Error('another chat was opened');
        if (isSaved(file, ctx().chat, ctx().chatMetadata[MODULE_NAME])) return;
    }
    throw new Error('the chat was not saved');
}

function putState(state) {
    if (state) ctx().chatMetadata[MODULE_NAME] = state;
    else delete ctx().chatMetadata[MODULE_NAME];
}

/** Saves a new state (null removes it) with the open chat, and puts the old one back when that fails. */
async function saveState(next) {
    const meta = ctx().chatMetadata;
    const before = meta[MODULE_NAME];
    putState(next);
    try {
        await saveOpenChat();
    } catch (err) {
        if (ctx().chatMetadata === meta) putState(before);
        throw err;
    }
}

function safeFilePart(text) {
    return String(text).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 60) || 'chat';
}

function newFileName(...parts) {
    const stamp = ctx().humanizedDateTime();
    const tag = Math.random().toString(36).slice(2, 6);
    return `${parts.map(safeFilePart).join(' - ')} - ${stamp}-${tag}`;
}

/** Switch the UI to a given character and chat file. */
async function openChatOf(charIndex, fileName) {
    const c = ctx();
    let target = c.characters[charIndex];
    if (!target) return false;
    // With lazy loading (performance.lazyLoadCharacters), selecting a card first reloads it from the
    // server, which would replace the chat name set below. Load it fully before setting the chat.
    if (target.shallow && typeof c.getOneCharacter === 'function') {
        const avatar = target.avatar;
        await c.getOneCharacter(avatar);
        target = ctx().characters[charIndex];
        if (!target || target.avatar !== avatar) return false;
    }
    target.chat = fileName; // the first load already reads our file
    await c.selectCharacterById(charIndex);
    if (String(ctx().characterId) !== String(charIndex)) return false;
    // openCharacterChat also saves this chat as the card's last chat, so it reopens after a page refresh
    await ctx().openCharacterChat(fileName);
    return ctx().getCurrentChatId() === fileName;
}

/** Solo cards used with a multi-character bot, to find its past 1:1 chats. */
function rememberSoloCard(key, avatar) {
    const s = getSettings();
    const list = Array.isArray(s.soloCards[key]) ? s.soloCards[key] : [];
    s.soloCards[key] = [avatar, ...list.filter(a => a !== avatar)].slice(0, 20);
}

function rememberName(avatar, name) {
    const s = getSettings();
    const list = Array.isArray(s.knownNames[avatar]) ? s.knownNames[avatar] : [];
    s.knownNames[avatar] = [name, ...list.filter(n => n !== name)].slice(0, 12);
    ctx().saveSettingsDebounced();
}

// ---------- prompt injection ----------

function fill(text, vars) {
    let out = String(text ?? '');
    for (const [k, v] of Object.entries(vars)) out = out.split(`{{${k}}}`).join(String(v ?? ''));
    return out;
}

/** True when the user's focus instruction places the note itself with {{note}} (older custom prompts). */
function noteInline(s) {
    return String(s.focusPrompt || '').includes('{{note}}');
}

/** Short instruction placed near the end (depth setting). */
function buildPromptText() {
    const s = getSettings();
    const st = getState();
    let text = '';
    if (st?.mode === 'focus') {
        text = String(s.focusPrompt || DEFAULT_FOCUS_PROMPT);
        const note = String(st.note ?? '').trim();
        text = fill(text, { focus: st.name.trim(), note });
    } else if (st?.mode === 'card' && s.bridgeNote) {
        text = String(s.bridgePrompt || DEFAULT_BRIDGE_PROMPT);
    } else if (!st) {
        const re = getReentry();
        if (!re || !s.reentryNote) return '';
        text = fill(s.reentryPrompt || DEFAULT_REENTRY_PROMPT, { focus: re.name });
        const recap = String(re.recap ?? '').trim();
        if (re.apart) text += '\n' + fill(APART_LINE, { focus: re.name });
        if (recap) text += '\n' + fill(re.apart ? APART_RECAP_LINE : RECAP_LINE, { focus: re.name, recap });
        return text;
    }
    const guest = String(st?.guest ?? '').trim();
    if (guest) text += (text ? '\n' : '') + fill(GUEST_LINE, { guest, focus: focusName(st) || '{{char}}' });
    const elephant = buildElephantText(st);
    if (elephant) text = text ? `${text}\n${elephant}` : elephant;
    return text;
}

/** Notes/profile and memory of the 1:1 character, placed deeper than the instruction. */
function buildProfileText() {
    const s = getSettings();
    const st = getState();
    if (!st) return '';
    const name = focusName(st);
    const note = st.mode === 'focus' && noteInline(s) ? '' : String(st.note ?? '').trim();
    const memory = String(st.memory ?? '').trim();
    if (!name || (!note && !memory)) return '';
    const parts = [`[OOC: Reference notes for ${name} in this one-on-one scene. They describe ${name} only and do not bring anyone else into the scene.`];
    if (note) parts.push(fill(NOTE_LINE, { focus: name, note }));
    if (memory) parts.push(`${name}'s memories from before this private scene, from ${name}'s point of view:\n${memory}`);
    return parts.join('\n\n') + ']';
}

function promptAllowed() {
    return !SKIP_GEN_TYPES.has(currentGenType);
}

function applyPrompt() {
    try {
        const depth = Math.min(100, Math.max(0, Number(getSettings().depth) || 0));
        const IN_CHAT = 1; // extension_prompt_types.IN_CHAT
        const SYSTEM = 0; // extension_prompt_roles.SYSTEM
        const allowed = promptAllowed();
        ctx().setExtensionPrompt(PROMPT_KEY, allowed ? buildPromptText() : '', IN_CHAT, depth, false, SYSTEM, promptAllowed);
        const profileDepth = Math.min(100, Math.max(0, Number(getSettings().profileDepth) || 0));
        ctx().setExtensionPrompt(PROFILE_KEY, allowed ? buildProfileText() : '', IN_CHAT, profileDepth, false, SYSTEM, promptAllowed);
    } catch (err) {
        console.warn(LOG, 'prompt update failed', err);
    }
}

// ---------- 코끼리를 생각하지마 (long-term memory extension) link ----------
// Read only. Solo Switch reads that extension's memory through its public read API (globalThis.Elephant,
// v2.6.5+, which hands out copies) and writes to it only through its own /lm-remember command, and only
// when the user ticks that box. Without the extension, or with the link turned off, nothing here runs.

const ELEPHANT_META = 'long_memory';
const ELEPHANT_CHANGED = 'elephant:memoryChanged';
const ELEPHANT_SECRET_CATS = new Set(['fact', 'note', 'item', 'character', 'thread']);
const ELEPHANT_NOTE_MAX = 1500; // /lm-remember keeps at most this many characters
const ELEPHANT_SOURCE = 14000; // characters of memory notes sent with an AI button

function elephantApi() {
    const api = globalThis.Elephant;
    return api && typeof api.getMemory === 'function' ? api : null;
}

/** A copy of the open chat's memory, or null. */
function elephantMemory() {
    if (!getSettings().elephantLink) return null;
    try {
        const memory = elephantApi()?.getMemory();
        return memory && typeof memory === 'object' ? memory : null;
    } catch (err) {
        console.warn(LOG, 'elephant memory not read', err);
        return null;
    }
}

function elephantBusy() {
    try { return !!elephantApi()?.isBusy?.(); } catch { return false; }
}

/** A background compress of that extension is running on this device (its heartbeat in localStorage, under 15 s old). */
function elephantBackgroundRunning() {
    try {
        const lock = JSON.parse(globalThis.localStorage?.getItem('lm_bg_lock') || 'null');
        return !!lock && Date.now() - Number(lock.at || 0) < 15000;
    } catch {
        return false;
    }
}

function normKey(name) {
    return String(name ?? '').replace(/[(（][^)）]*[)）]/g, '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function memberNames(member) {
    return [member?.name, ...(Array.isArray(member?.aliases) ? member.aliases : [])].map(x => String(x ?? '').trim()).filter(Boolean);
}

/** The cast member of the memory that one of the names belongs to. */
function elephantMember(memory, names) {
    const keys = new Set(names.map(normKey).filter(Boolean));
    if (!keys.size) return null;
    return (Array.isArray(memory?.cast) ? memory.cast : []).find(m => memberNames(m).some(n => keys.has(normKey(n)))) || null;
}

/** The character's name, the other names in the notes, and the names the memory knows them by. */
function namesFor(name, note, memory) {
    const base = [name, ...aliasesFromNote(note)].map(x => String(x ?? '').trim()).filter(Boolean);
    const member = elephantMember(memory, base);
    return [...new Set([...base, ...memberNames(member)])];
}

function mentions(text, names) {
    const low = String(text ?? '').toLowerCase();
    return names.some(n => n.length >= 2 && low.includes(n.toLowerCase()));
}

function tookPart(event, keys) {
    return (Array.isArray(event?.characters) ? event.characters : []).some(n => keys.has(normKey(n)));
}

/** Open secrets of the memory split by whether the character is among the people who know them. */
function elephantSecrets(memory, keys) {
    const entries = Array.isArray(memory?.ledger?.entries) ? memory.ledger.entries : [];
    const rank = (a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || ((Number(b.importance) || 0) - (Number(a.importance) || 0));
    const known = [];
    let hasUnknown = false;
    entries
        .filter(e => e && e.status !== 'closed' && ELEPHANT_SECRET_CATS.has(e.cat) && Array.isArray(e.knownBy) && e.knownBy.length && String(e.key ?? '').trim())
        .sort(rank)
        .forEach(e => {
            if (e.knownBy.some(n => keys.has(normKey(n)))) known.push(String(e.key).trim().slice(0, 80));
            else hasUnknown = true;
        });
    return { known: known.slice(0, 6), hasUnknown };
}

/** How the character refers to themself and to the user, as the memory recorded it. */
function elephantAddress(member) {
    if (!member) return '';
    const parts = [];
    const self = String(member.self ?? '').trim();
    if (self) parts.push(`calls themself "${self}"`);
    const user = normKey(ctx().name1);
    const calls = (Array.isArray(member.calls) ? member.calls : [])
        .filter(c => c && String(c.term ?? '').trim() && !c.note && normKey(c.to) === user)
        .sort((a, b) => (Number(!!b.manual) - Number(!!a.manual)) || ((b.last ?? -1) - (a.last ?? -1)));
    if (calls[0]) parts.push(`calls {{user}} "${String(calls[0].term).trim()}"`);
    return parts.join(' and ');
}

/**
 * Lines that line the memory notes up with the 1:1 scene. They go with the 1:1 instruction, which sits
 * nearer the end of the prompt than the memory notes, so the scene wins where the two differ.
 */
function buildElephantText(st) {
    if (!st) return '';
    const memory = elephantMemory();
    if (!memory) return '';
    const name = focusName(st);
    if (!name) return '';
    const names = namesFor(name, st.note, memory);
    const keys = new Set(names.map(normKey).filter(Boolean));
    const guest = String(st.guest ?? '').trim();
    const lines = [];
    if (String(memory.ledger?.scene?.present ?? '').trim()) {
        lines.push(`- The "Present" list in those notes is from before this scene. Only ${name}${guest ? `, ${guest}` : ''} and {{user}} are here now.`);
    }
    const { known, hasUnknown } = elephantSecrets(memory, keys);
    // The titles stay out: naming a secret here would give part of it away.
    if (hasUnknown) lines.push(`- Anything those notes mark as known only by other people is unknown to ${name}; ${name} never acts on it or hints at it.`);
    if (known.length) lines.push(`- ${name} knows: ${known.join('; ')}.`);
    const address = elephantAddress(elephantMember(memory, names));
    if (address) lines.push(`- ${name} ${address}.`);
    if (!lines.length) return '';
    return `[OOC: The long-term memory notes describe the whole cast. In this one-on-one scene:\n${lines.join('\n')}]`;
}

/** Lowest depth at which that extension places its notes in the chat, when the 1:1 instruction would not come after them. */
function elephantDepthClash() {
    if (!getSettings().elephantLink || !elephantApi()) return null;
    const es = ctx().extensionSettings?.long_memory;
    if (!es || es.enabled === false || es.injectMode === 'macro') return null;
    const depths = [es.anchorEnabled !== false ? es.anchorDepth : null, es.recallEnabled !== false ? es.recallDepth : null]
        .filter(x => x !== null && x !== undefined && x !== '')
        .map(Number)
        .filter(Number.isFinite);
    if (!depths.length) return null;
    const lowest = Math.min(...depths);
    return (Number(getSettings().depth) || 0) >= lowest ? lowest : null;
}

function cutFromEnd(lines, limit) {
    const out = [];
    let size = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (size + lines[i].length > limit && out.length) break;
        out.unshift(lines[i]);
        size += lines[i].length + 1;
    }
    return out;
}

function eventLine(e) {
    const who = Array.isArray(e.characters) && e.characters.length ? ` (with: ${e.characters.join(', ')})` : '';
    const when = String(e.when ?? '').trim();
    const meaning = String(e.meaning ?? '').trim();
    return `- ${when ? `[${when}] ` : ''}${String(e.text ?? '').trim()}${who}${meaning ? ` — ${meaning}` : ''}`;
}

/**
 * What the memory knows, for the AI buttons. The chat itself may be mostly summarized and hidden there,
 * so its notes reach further back than the chat text. 'memory': story so far, summaries, events with who
 * took part, and who knows each secret. 'profile': what the notes say about this one character.
 */
function elephantSource(name, note, kind) {
    const memory = elephantMemory();
    if (!memory) return '';
    const names = namesFor(name, note, memory);
    const keys = new Set(names.map(normKey).filter(Boolean));
    const member = elephantMember(memory, names);
    const entries = Array.isArray(memory.ledger?.entries) ? memory.ledger.entries : [];
    const events = (Array.isArray(memory.events) ? memory.events : []).filter(e => e && String(e.text ?? '').trim());
    const parts = [];
    if (kind === 'memory') {
        const saga = String(memory.saga?.text ?? '').trim();
        if (saga) parts.push(`Story so far:\n${saga.slice(-4000)}`);
        const nodes = (Array.isArray(memory.timeline) ? memory.timeline : [])
            .filter(n => n && String(n.text ?? '').trim())
            .map(n => `- ${n.when ? `[${n.when}] ` : ''}${n.title ? `${n.title}: ` : ''}${String(n.text).trim()}`);
        if (nodes.length) parts.push(`Summaries, oldest first:\n${cutFromEnd(nodes, 6000).join('\n')}`);
        if (events.length) parts.push(`Events (only the people listed took part):\n${cutFromEnd(events.map(eventLine), 3000).join('\n')}`);
        const secrets = entries.filter(e => e && e.status !== 'closed' && Array.isArray(e.knownBy) && e.knownBy.length && String(e.value ?? '').trim());
        if (secrets.length) parts.push(`Secrets and who knows them:\n${secrets.slice(0, 20).map(e => `- ${e.key}: ${e.value} (known only by: ${e.knownBy.join(', ')})`).join('\n')}`);
    } else {
        if (member) {
            const speech = String(member.speech ?? '').trim();
            if (speech) parts.push(`Speech of ${member.name}: ${speech}`);
            const address = elephantAddress(member).replace('{{user}}', ctx().name1 || 'the user');
            if (address) parts.push(`${member.name} ${address}.`);
            const quotes = speechFromMemory(member);
            if (quotes.length) parts.push(`Lines ${member.name} said:\n${quotes.map(q => `- ${q}`).join('\n')}`);
        }
        const about = entries
            .filter(e => e && e.status !== 'closed' && ['character', 'relation'].includes(e.cat) && mentions(`${e.key} ${e.value}`, names))
            .slice(0, 15)
            .map(e => `- ${e.key}: ${e.value}`);
        if (about.length) parts.push(`Notes about ${name}:\n${about.join('\n')}`);
        const own = events.filter(e => tookPart(e, keys)).map(eventLine);
        if (own.length) parts.push(`Events ${name} took part in:\n${cutFromEnd(own, 2500).join('\n')}`);
    }
    if (!parts.length) return '';
    return parts.join('\n\n').slice(-ELEPHANT_SOURCE);
}

/** Lines the memory saved for the character, pinned ones first, no AI call. */
function speechFromMemory(member, max = 5) {
    const quotes = (Array.isArray(member?.quotes) ? member.quotes : []).filter(q => q && String(q.text ?? '').trim());
    const ordered = [...quotes.filter(q => q.pinned), ...quotes.filter(q => !q.pinned).reverse()];
    const out = [];
    for (const q of ordered) {
        const text = String(q.text).trim().slice(0, 200);
        if (!out.includes(text)) out.push(text);
        if (out.length >= max) break;
    }
    return out;
}

/** The /lm-remember command of that extension, when it is there. */
function elephantRememberCommand() {
    if (!getSettings().elephantLink || !elephantApi()) return null;
    const cmd = ctx().SlashCommandParser?.commands?.['lm-remember'];
    return typeof cmd?.callback === 'function' ? cmd : null;
}

/** Texts of the user's own notes ("꼭 기억할 것") in the open chat's memory. */
function elephantNotes() {
    if (!getSettings().elephantLink) return [];
    try {
        return (elephantApi()?.getLedger?.() ?? []).filter(e => e?.cat === 'note').map(e => String(e.value ?? '').trim()).filter(Boolean);
    } catch {
        return [];
    }
}

/** Notes added since the 1:1 chat was copied. Chats copied by older versions have no list to compare with. */
function newElephantNotes(st) {
    if (!Array.isArray(st?.noteKeys) || !elephantRememberCommand()) return [];
    const before = new Set(st.noteKeys);
    return elephantNotes().filter(note => !before.has(hashText(note)));
}

/** Keeps the 1:1 summary in the open chat's memory as a "must remember" note, through the extension's own command. */
async function rememberInElephant(name, recap) {
    const body = String(recap ?? '').trim();
    if (!body) return false;
    return addElephantNote(`${t('elephant_note_head', { name, user: ctx().name1 || 'User' })}\n${body}`.slice(0, ELEPHANT_NOTE_MAX));
}

async function addElephantNote(text) {
    const cmd = elephantRememberCommand();
    if (!cmd) return false;
    const before = elephantNotes().length;
    try {
        // Called directly so the text is not read as slash-command syntax (pipes, macros).
        await cmd.callback({}, text);
    } catch (err) {
        console.warn(LOG, 'elephant note failed', err);
        toastr.warning(t('err_elephant_note'));
        return false;
    }
    // The extension says itself when it could not take the note (busy, or the same note is there).
    return elephantNotes().length > before;
}

// ---------- AI helpers (only ever run when the user presses a button) ----------

const MAX_SOURCE = 24000; // characters of chat text sent to the model

const PROFILE_SYSTEM = 'You extract a profile of ONE character from role-play material in which several characters appear. '
    + 'Include only information that clearly belongs to {{focus}}. Never attach another character\'s traits, lines, or events to {{focus}}; leave out anything uncertain. '
    + 'Write in the same language as the material. Output plain text with exactly these sections and nothing else:\n'
    + 'Basics: (age, look, job, abilities, goals, background)\n'
    + 'Also called: (nicknames, surname, titles)\n'
    + 'Personality and values:\n'
    + 'Speech: (first person, sentence endings, verbal habits)\n'
    + 'Relationships: ({{user}} first, then the others)\n'
    + 'Key events: (in order)\n'
    + 'When ..., {{focus}} ...: (3 to 5 lines in this form)\n'
    + 'Other cast: (comma-separated names of the other characters, or none)\n'
    + 'Keep it under about 300 words.';

const MEMORY_SYSTEM = 'You write {{focus}}\'s own memory of a role-play story in which several characters appear. '
    + 'Keep only what {{focus}} saw, did, or was told in the story. Leave out events from scenes {{focus}} was not present in, '
    + 'unless the story shows that someone told {{focus}} about them. Do not mention that such events exist. '
    + 'Output a bullet list of at most 25 short facts, oldest first, written about {{focus}} in the third person, '
    + 'in the same language as the story. End with one line that starts with "Feelings now:" describing {{focus}}\'s current feelings toward {{user}}.';

const RECAP_SYSTEM = 'Summarize what happened between {{focus}} and {{user}} in this private one-on-one scene. '
    + 'Output at most 6 short bullets in the same language as the story, including changes in their relationship '
    + 'and {{focus}}\'s feelings at the end. Output only the bullets.';

const SCENES_RECAP_SYSTEM = 'The input has separate private scenes from a role-play. Each one lists who was present with {{user}}. '
    + 'Summarize every scene on its own, in the order given: first a line with the names of the people present and a colon, '
    + 'then at most 4 short bullets in the same language as the story, including changes in their relationship with {{user}} and their feelings at the end. '
    + 'People know only the scenes they were present in: never mix scenes or say that someone knows about a scene they were not in. Output only the summaries.';

function cleanReply(text) {
    return String(text ?? '')
        .replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '')
        .trim();
}

function abortError() {
    const err = new Error('cancelled');
    err.name = 'AbortError';
    return err;
}

/** Rejects as soon as the signal aborts, even when the request itself cannot be cancelled. */
function abortable(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

/** Only this way of asking takes a signal; SillyTavern's generateRaw keeps running after a cancel. */
function canCancelAi() {
    const c = ctx();
    const svc = c.ChatCompletionService;
    return c.mainApi === 'openai' && typeof svc?.presetToGeneratePayload === 'function' && typeof svc?.sendRequest === 'function';
}

/**
 * One side request to the model the user has connected.
 * Chat Completion: the request goes straight to the backend with the current connection settings, so it
 * fires no generation events: other extensions' interceptors, injected prompts and prompt-ready hooks
 * (memory books, cast or direction notes) never mix into it, and it never counts as a chat reply.
 * Other APIs: generateRaw, which skips interceptors and extension prompts.
 */
async function askModel(system, user, signal) {
    const c = ctx();
    if (canCancelAi()) {
        const svc = c.ChatCompletionService;
        const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
        const model = typeof c.getChatCompletionModel === 'function' ? c.getChatCompletionModel() : undefined;
        const payload = await svc.presetToGeneratePayload({}, {}, { messages, model, stream: false });
        const res = await abortable(svc.sendRequest(payload, true, signal), signal);
        return cleanReply(typeof res === 'string' ? res : res?.content);
    }
    if (typeof c.generateRaw !== 'function') throw new Error('generateRaw is missing');
    return cleanReply(await abortable(c.generateRaw({ systemPrompt: system, prompt: user }), signal));
}

function plainText(text) {
    return String(text ?? '')
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** "Name: text" lines from the end of the list, up to limit characters. */
function transcript(messages, limit = MAX_SOURCE, stats = {}) {
    const lines = [];
    let size = 0;
    stats.skipped = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        // Messages hidden by 코끼리를 생각하지마 after it summarized them are still part of the story.
        if (!m || (m.is_system && !m.extra?.lm_hidden)) continue;
        const text = plainText(m.mes);
        if (!text) continue;
        const line = `${m.name || (m.is_user ? ctx().name1 : '?')}: ${text}`;
        if (stats.skipped || (size + line.length > limit && lines.length)) {
            stats.skipped++;
            continue;
        }
        lines.unshift(line.length > limit ? line.slice(-limit) : line);
        size += line.length + 1;
    }
    return lines.join('\n');
}

/** Full card data without changing the loaded character list (lazy-loaded cards have only a few fields). */
async function loadCardData(avatar) {
    const loaded = ctx().characters.find(ch => ch?.avatar === avatar);
    if (loaded && !loaded.shallow) return loaded;
    const res = await fetch('/api/characters/get', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ avatar_url: avatar }),
    });
    if (!res.ok) throw new Error(`get character failed: ${res.status}`);
    return await res.json();
}

function cardField(card, key) {
    return String(card?.[key] || card?.data?.[key] || '').trim();
}

/** Card whose cast the 1:1 character comes from: the open card, or the multi-bot card in card mode. */
function sourceAvatar(st) {
    if (st?.mode === 'card') {
        const i = findOriginIndex(st);
        return i >= 0 ? ctx().characters[i].avatar : null;
    }
    return currentCharacter()?.avatar ?? null;
}

/** A value from an AI-written "Heading: value" line without markdown marks, or '' when it says there is none. */
function lineValue(text) {
    const value = String(text ?? '').replace(/\*+/g, '').trim();
    return /^(?:none|n\/?a|없음|なし|無し|無|无|-)\.?$/i.test(value) ? '' : value;
}

/** Splits the "Other cast:" line off an extracted profile. */
function splitCast(text) {
    const lines = String(text).split('\n');
    let cast = '';
    const rest = lines.filter(line => {
        const m = line.match(/^\s*[-*]?\s*\**Other cast\**\s*[:：]\s*(.*)$/i);
        if (!m) return true;
        cast = lineValue(m[1]);
        return false;
    });
    return { note: rest.join('\n').trim(), cast };
}

const LORE_SOURCE = 8000; // characters of lorebook entries sent with an AI button

/** Active lorebook entries that name the character: the card's, the chat's and the globally selected books. */
async function loreAbout(names, card) {
    const c = ctx();
    const books = new Set([card?.data?.extensions?.world, c.chatMetadata?.world_info]);
    try {
        const wi = await import('/scripts/world-info.js');
        for (const name of wi.selected_world_info ?? []) books.add(name);
        const file = String(card?.avatar ?? '').replace(/\.[^.]+$/, '');
        for (const name of wi.world_info?.charLore?.find(x => x?.name === file)?.extraBooks ?? []) books.add(name);
    } catch (err) {
        console.warn(LOG, 'selected lorebooks not read', err);
    }
    const entries = [];
    for (const name of [...books].filter(Boolean)) {
        try {
            const data = await c.loadWorldInfo?.(name);
            for (const e of Object.values(data?.entries ?? {})) if (!e?.disable) entries.push({ keys: e.key ?? [], title: e.comment, text: e.content });
        } catch (err) {
            console.warn(LOG, 'lorebook not read', name, err);
        }
    }
    // A card whose built-in book was never imported.
    if (!card?.data?.extensions?.world) {
        for (const e of card?.data?.character_book?.entries ?? []) if (e?.enabled !== false) entries.push({ keys: e?.keys ?? [], title: e?.comment || e?.name, text: e?.content });
    }
    const about = pickLore(entries, names);
    let out = '';
    for (const line of about) {
        if (out.length + line.length > LORE_SOURCE) continue;
        out += (out ? '\n\n' : '') + line;
    }
    return out;
}

function pickLore(entries, names) {
    const keys = names.map(normKey).filter(Boolean);
    // A one-letter name must stand alone or be followed by a Korean particle, or it matches inside other words.
    const single = keys.filter(k => k.length < 2)
        .map(k => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(k)}(?=(?:이|가|은|는|을|를|과|와|의|에게|도|에|랑|이랑)?(?:[^\\p{L}\\p{N}]|$))`, 'iu'));
    const hit = (value, exact) => {
        const text = normKey(value);
        if (exact) return keys.includes(text);
        return keys.some(k => k.length > 1 && text.includes(k)) || single.some(re => re.test(String(value ?? '')));
    };
    const scored = entries.map(e => ({
        line: [String(e.title ?? '').trim(), plainText(e.text)].filter(Boolean).join(': '),
        // An entry about the character first, then the ones that only mention them.
        rank: (e.keys ?? []).some(k => hit(k, true)) || hit(e.title, false) ? 0 : hit(e.text, false) ? 1 : 2,
        has: !!plainText(e.text),
    })).filter(e => e.has && e.rank < 2);
    return [...new Set(scored.sort((a, b) => a.rank - b.rank).map(e => e.line))];
}

async function extractProfile(name, avatar, signal, note = '') {
    const c = ctx();
    const card = avatar ? await loadCardData(avatar) : null;
    const user = c.name1 || 'User';
    const parts = [`Character to profile: ${name}`, `The user's character: ${user}`];
    const fields = [['description', 'description'], ['personality', 'personality'], ['scenario', 'scenario'], ['mes_example', 'example_dialogue']];
    for (const [key, tag] of fields) {
        const value = plainText(cardField(card, key));
        if (value) parts.push(`<${tag}>\n${value.slice(0, 12000)}\n</${tag}>`);
    }
    const lore = await loreAbout(namesFor(name, note, elephantMemory()), card);
    if (lore) parts.push(`<lorebook>\nWorld entries that mention ${name}. They may describe other characters too.\n${lore}\n</lorebook>`);
    const notes = elephantSource(name, note, 'profile');
    if (notes) parts.push(`<memory_notes>\nNotes a long-term memory extension keeps about this story.\n${notes}\n</memory_notes>`);
    const chat = transcript(c.chat, MAX_SOURCE);
    if (chat) parts.push(`<recent_chat>\n${chat}\n</recent_chat>`);
    const reply = await askModel(fill(PROFILE_SYSTEM, { focus: name, user }), parts.join('\n\n'), signal);
    if (!reply) throw new Error('empty reply');
    return splitCast(reply);
}

/** Tells the user when a long chat did not fit into the AI request. */
function noticeSkipped({ skipped }) {
    if (skipped) toastr.info(t('ai_partial', { n: skipped }), '', { timeOut: 10000 });
}

async function makeMemory(name, signal, note = '', avatar = null) {
    const c = ctx();
    const user = c.name1 || 'User';
    const stats = {};
    const chat = transcript(c.chat, MAX_SOURCE, stats);
    const notes = elephantSource(name, note, 'memory');
    if (!chat && !notes) throw new Error('empty chat');
    const parts = [`Character: ${name}`, `The user's character: ${user}`];
    if (notes) {
        parts.push(`<memory_notes>\nNotes a long-term memory extension keeps about the whole story, including parts no longer shown as messages. `
            + `${name} witnessed only the events that list ${name}; a secret is known only by the people listed for it.\n${notes}\n</memory_notes>`);
    }
    const lore = await loreAbout(namesFor(name, note, elephantMemory()), avatar ? await loadCardData(avatar) : null);
    if (lore) {
        parts.push(`<lorebook>\nBackground entries for understanding names and places. They are not events ${name} remembers, and ${name} may not know what they say; use a fact from here only when the story shows ${name} knows it.\n${lore}\n</lorebook>`);
    }
    if (chat) parts.push(`<story>\n${chat}\n</story>`);
    const reply = await askModel(fill(MEMORY_SYSTEM, { focus: name, user }), parts.join('\n\n'), signal);
    if (!reply) throw new Error('empty reply');
    if (!signal?.aborted) noticeSkipped(stats);
    return reply;
}

async function makeRecap(scenes, signal) {
    const user = ctx().name1 || 'User';
    const texts = scenes.map(x => {
        const stats = {};
        return { focus: x.people.join(', '), chat: transcript(x.messages, Math.floor(MAX_SOURCE / scenes.length), stats), skipped: stats.skipped };
    }).filter(x => x.chat);
    if (!texts.length) return '';
    const apart = texts.length > 1;
    const system = fill(apart ? SCENES_RECAP_SYSTEM : RECAP_SYSTEM, { focus: texts[0].focus, user });
    const source = texts.map(x => `<scene>\n${apart ? `Present: ${x.focus}\n` : ''}${x.chat}\n</scene>`).join('\n\n');
    const reply = await askModel(system, source, signal);
    if (!reply) throw new Error('empty reply');
    if (!signal?.aborted) noticeSkipped({ skipped: texts.reduce((sum, x) => sum + x.skipped, 0) });
    return reply.slice(0, MAX_NOTE);
}

function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Other names of the character, read from the "Also called:" line of the notes. */
function aliasesFromNote(note) {
    const m = String(note ?? '').match(/^\s*[-*]?\s*\**(?:Also called|다른 호칭|別名|别名)\**\s*[:：]\s*(.+)$/im);
    if (!m) return [];
    return lineValue(m[1]).split(/[,，、/]/).map(x => x.replace(/\(.*?\)/g, '').trim()).filter(x => x && x.length <= 30);
}

/** Lines of the card's example dialogue spoken by the character ("Name: ..."), no AI call. */
function speechExamples(mesExample, names, max = 5) {
    const heads = names.filter(Boolean).map(escapeRegex);
    if (!heads.length) return [];
    const re = new RegExp(`^\\s*(?:${heads.join('|')})\\s*[:：]\\s*(.+)$`);
    const out = [];
    for (const line of String(mesExample ?? '').split('\n')) {
        const m = line.match(re);
        const text = m?.[1]?.trim();
        if (text && !out.includes(text)) out.push(text.slice(0, 200));
        if (out.length >= max) break;
    }
    return out;
}

function isAbort(err) {
    return err?.name === 'AbortError';
}

function reportAiError(err) {
    if (isAbort(err)) return canCancelAi() ? toastr.info(t('ai_cancelled')) : toastr.warning(t('ai_cancelled_late'), '', { timeOut: 10000 });
    console.warn(LOG, 'AI request failed', err);
    toastr.error(t('err_ai', { msg: String(err?.message ?? err).slice(0, 160) }));
}

/** Runs an AI task from a button; pressing the button again cancels it. Resolves to the result or null. */
async function runAiButton(btn, task) {
    if (btn._sswAbort) {
        btn._sswAbort.abort();
        return null;
    }
    const ctrl = new AbortController();
    btn._sswAbort = ctrl;
    const label = btn.querySelector('span');
    const before = label?.textContent ?? '';
    btn.classList.add('ssw-running');
    if (label) label.textContent = t('ai_running');
    try {
        return await abortable(task(ctrl.signal), ctrl.signal);
    } catch (err) {
        reportAiError(err);
        return null;
    } finally {
        btn._sswAbort = null;
        btn.classList.remove('ssw-running');
        if (label) label.textContent = before;
    }
}

/** Shows a small waiting popup with a cancel button while an AI task runs. Cancelling rejects with AbortError. */
async function withProgressPopup(message, task) {
    const c = ctx();
    const ctrl = new AbortController();
    const root = document.createElement('div');
    root.className = 'ssw ssw-progress';
    root.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>${esc(message)}</span>`;
    const popup = makePopup(root, c.POPUP_TYPE.TEXT, { okButton: false, cancelButton: t('btn_cancel') });
    let done = false;
    popup.show().then(() => { if (!done) ctrl.abort(); });
    try {
        return await abortable(task(ctrl.signal), ctrl.signal);
    } finally {
        done = true;
        try { await popup.completeCancelled?.(); } catch { /* already closed */ }
    }
}

// ---------- other cast members in a 1:1 reply (notice only, nothing is changed) ----------

function nameList(text) {
    return String(text ?? '').split(/[,，、\n]/).map(x => x.trim()).filter(Boolean);
}

function castNames(st) {
    const memory = elephantMemory();
    // Names the user took out of the list in the notes stay out.
    const skip = new Set([...ownNames(st), ...(Array.isArray(st?.castOff) ? st.castOff : [])].map(normKey));
    const listed = nameList(st?.cast);
    const key = st?.mode === 'card' ? resolveAvatar(st.originAvatar) : currentCharacter()?.avatar;
    const known = Array.isArray(getSettings().knownNames[key]) ? getSettings().knownNames[key] : [];
    // People the memory extension has met.
    const remembered = (Array.isArray(memory?.cast) ? memory.cast : []).flatMap(m => (memberNames(m).some(n => skip.has(normKey(n))) ? [] : memberNames(m)));
    const out = [];
    for (const n of [...listed, ...known, ...remembered]) {
        if (!n || n.length > 40 || skip.has(normKey(n)) || out.includes(n)) continue;
        out.push(n);
        if (out.length >= 60) break;
    }
    return out;
}

/** The 1:1 character's (and guest's) own names. */
function ownNames(st) {
    const memory = elephantMemory();
    const guest = String(st?.guest ?? '').trim();
    return [...namesFor(focusName(st), st?.note, memory), ...(guest ? namesFor(guest, '', memory) : []), String(ctx().name1 ?? '').trim()].filter(Boolean);
}

// Sentences that only mention someone: absent, remembered, described, or from another time.
const NOT_ACTING = /없|떠났|떠난|못했|생각|기억|떠올|아까|어제|예전|전에|지난|그날|(?:이다|였다|이었다|에 있(?:었)?다|아니(?:다|었다))[.!…*\s]*$|いな[いか]|だった|である|思い出|昨日|さっき|前に|不在|没有?在|曾|昨天|记得|想起|以前/;

/**
 * True when a sentence starts with the (escaped) name as its subject and tells what that person does.
 * Careful on purpose: a missed sentence costs nothing, a wrong notice is annoying.
 */
function actsInScene(narration, n, own) {
    const others = own.map(escapeRegex).join('|') || '\u0002';
    const lead = '^[\\s*_~"“”()-]*';
    const ko = new RegExp(`${lead}(?:그때|그러자|곧|이내|갑자기|잠시 후|그 순간)?[,\\s]*${n}(?:이|가|은|는|도)\\s+(.+)$`);
    const en = new RegExp(`${lead}(?:then|suddenly|meanwhile)?[,\\s]*${n}\\s+(?:[a-z]+ly\\s+)?(?!(?:is|was|has|does|always|perhaps|needed|used|seemed|seems)\\b)(?:[a-z]+ed|[a-z]{2,}s|came|ran|took|stood|sat|went|gave|held|put|left|threw|brought|shook|rose|drew|leaned)\\b(?!')`, 'i');
    const ja = new RegExp(`${lead}${n}(?:は|が)(.+(?:た|る|く|す|う))[。！!…*\\s]*$`);
    const zh = new RegExp(`${lead}${n}(?!的)([^，。]*(?:了|着|起|过来|进来).*)$`);
    return narration.split(/(?<=[.!?…。！？])\s*|\n/).some(line => {
        if (!line || NOT_ACTING.test(line)) return false;
        const k = ko.exec(line);
        if (k) {
            if (!/다[.!…*\s]*$/.test(k[1]) || new RegExp(`(?:${others})(?:이|가|은|는)`).test(k[1])) return false;
            // "세나가 만든 빵은 …": the verb describes a noun, the sentence is about something else.
            return !k[1].split(/\s+/).slice(0, 2).some(w => /[가-힣]$/.test(w) && !/은$/.test(w) && (w.charCodeAt(w.length - 1) - 0xAC00) % 28 === 4);
        }
        if (en.test(line)) return true;
        const cj = ja.exec(line) ?? zh.exec(line);
        return !!cj && !new RegExp(`(?:${others})(?:は|が)`).test(cj[1]);
    });
}

/** Name of another cast member who seems to speak or act in the text, or ''. */
function findIntruder(text, names, own = []) {
    const full = plainText(text);
    // "… said" inside someone's line is only talk about that person.
    const told = full.replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』/g, '""');
    for (const name of names) {
        const n = escapeRegex(name);
        // The name may be part of an own name.
        const longer = own.filter(o => o !== name && o.includes(name));
        const mask = (t) => longer.reduce((out, o) => out.split(o).join('\u0001'), t);
        const body = mask(full);
        const narration = mask(told);
        const edge = /^[가-힣]/.test(name) ? '(?<![\\p{L}\\p{N}])' : '';
        // A one-letter name also turns up inside ordinary words, so only the clearest forms count.
        const short = [...name].length < 2;
        const patterns = short ? [
            [body, new RegExp(`(?:^|\\n)[\\s*_>#"“「『【\\[(-]*${n}[\\s*_\\]】」』)]*[:：]`)],
            ...(edge ? [[narration, new RegExp(`${edge}${n}(?:이|가|은|는)\\s*(?:말했|말한다|대답했|대답한다|외쳤|소리쳤|속삭였|중얼거렸|물었|묻는다)(?!던|었)`, 'u')]] : []),
        ] : [
            [body, new RegExp(`(?:^|\\n)[\\s*_>#"“「『【\\[(-]*${n}[\\s*_\\]】」』)]*[:：]`)],
            [narration, new RegExp(`${edge}${n}(?:이|가|은|는)?\\s*(?:말했|말한다|대답했|대답한다|외쳤|소리쳤|속삭였|중얼거렸|물었|묻는다)(?!던|었)`, 'u')],
            [narration, new RegExp(`(?:^|[^\\p{L}])${n}\\s+(?:said|says|asked|asks|replied|replies|whispered|whispers|shouted|shouts|muttered|mutters)\\b`, 'iu')],
            [narration, new RegExp(`${n}(?:は|が)?(?:言った|答えた|叫んだ|囁いた|呟いた|尋ねた)`)],
            [narration, new RegExp(`${n}(?:说|道(?![歉理路具德])|问道|喊道|低声说)`)],
        ];
        if (patterns.some(([part, re]) => re.test(part))) return name;
        if (!short && actsInScene(narration, n, own)) return name;
    }
    return '';
}

function checkIntrusion(mesId) {
    const c = ctx();
    const st = getState();
    const before = intrusion;
    intrusion = null;
    if (st && getSettings().detectIntrusion && !SKIP_GEN_TYPES.has(currentGenType)) {
        const id = Number(mesId);
        const msg = c.chat[id];
        if (msg && !msg.is_user && !msg.is_system && id === c.chat.length - 1) {
            const name = findIntruder(msg.mes, castNames(st), ownNames(st));
            if (name) intrusion = { chatId: c.getCurrentChatId(), mesId: id, name };
        }
    }
    if (before || intrusion) renderChip();
}

/** The notice is about the last reply; look again when that reply was swiped, edited or deleted. */
function recheckIntrusion() {
    if (intrusion) checkIntrusion(ctx().chat.length - 1);
}

function clearIntrusion() {
    if (!intrusion) return;
    intrusion = null;
    renderChip();
}

/** Asks for another reply as a new swipe, so the current one is kept. */
function swipeLastReply() {
    const btn = document.querySelector('#chat .mes.last_mes .swipe_right');
    if (!btn) return toastr.info(t('intrusion_no_swipe'));
    clearIntrusion();
    btn.click();
}

// ---------- status chip ----------

function renderChip() {
    document.getElementById('solo_switch_chip')?.remove();
    document.getElementById('solo_switch_warn')?.remove();
    const st = getState();
    const sendForm = document.getElementById('send_form');
    if (!st || !sendForm?.parentElement) return;
    if (getSettings().showChip) renderStateChip(st, sendForm);
    renderIntrusion(sendForm);
}

function renderStateChip(st, sendForm) {
    const isCard = st.mode === 'card';
    const name = isCard ? st.soloName : st.name;
    const me = currentCharacter();
    const chip = document.createElement('div');
    chip.id = 'solo_switch_chip';
    chip.className = 'ssw-chip-bar';
    chip.innerHTML = `
        ${isCard ? avatarHtml(me?.avatar, name, 'ssw-chip-avatar') : '<span class="ssw-chip-avatar ssw-chip-icon"><i class="fa-solid fa-comment-dots"></i></span>'}
        <span class="ssw-chip-text"><b>1:1 · ${esc(name)}${st.guest ? ` <span class="ssw-chip-guest">+ ${esc(st.guest)}</span>` : ''}</b><small>${esc(t(isCard ? 'chip_card_hint' : 'chip_focus_hint'))}</small></span>
        <button type="button" class="ssw-chip-notes" title="${esc(t('notes_title'))}"><i class="fa-solid fa-sliders"></i><span>${esc(t('chip_notes'))}</span></button>
        <button type="button" class="ssw-chip-back" title="${esc(t('menu_back'))}"><i class="fa-solid fa-arrow-rotate-left"></i><span>${esc(t('chip_back'))}</span></button>`;
    chip.querySelector('.ssw-chip-notes').addEventListener('click', () => openNotesDialog());
    chip.querySelector('.ssw-chip-back').addEventListener('click', () => openBackDialog());

    sendForm.parentElement.insertBefore(chip, sendForm);
}

function renderIntrusion(sendForm) {
    const c = ctx();
    if (intrusion && intrusion.chatId === c.getCurrentChatId() && intrusion.mesId === c.chat.length - 1) {
        const warn = document.createElement('div');
        warn.id = 'solo_switch_warn';
        warn.className = 'ssw-chip-bar ssw-chip-warn';
        warn.setAttribute('role', 'status');
        warn.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i><span>${esc(t('intrusion_warn', { name: intrusion.name }))}</span>
            <button type="button" class="ssw-chip-swipe"><i class="fa-solid fa-chevron-right"></i><span>${esc(t('intrusion_swipe'))}</span></button>
            <button type="button" class="ssw-chip-dismiss" title="${esc(t('intrusion_dismiss'))}"><i class="fa-solid fa-xmark"></i></button>`;
        warn.querySelector('.ssw-chip-swipe').addEventListener('click', () => swipeLastReply());
        warn.querySelector('.ssw-chip-dismiss').addEventListener('click', () => clearIntrusion());
        sendForm.parentElement.insertBefore(warn, sendForm);
    }
}

function renderStatus() {
    const box = document.getElementById('solo_switch_status');
    if (!box) return;
    const st = getState();
    let icon = 'fa-users';
    let title = t('status_none');
    let hint = t('status_none_hint');
    if (st?.mode === 'card') {
        icon = 'fa-id-card';
        title = t('status_card', { name: st.soloName ?? '' });
        hint = t('status_card_hint', { origin: st.originName ?? '' });
    } else if (st?.mode === 'focus') {
        icon = 'fa-comment-dots';
        title = t('status_focus', { name: st.name });
        hint = t('status_focus_hint');
    } else if (getReentry() && getSettings().reentryNote) {
        const re = getReentry();
        hint = t('status_reentry', { name: re.name, n: re.left });
    }
    box.classList.toggle('ssw-status-active', !!st);
    box.innerHTML = `<i class="fa-solid ${icon}"></i><div><b>${esc(title)}</b><small>${esc(hint)}</small></div>`;
    const startBtn = document.getElementById('solo_switch_btn_start');
    const backBtn = document.getElementById('solo_switch_btn_back');
    const notesBtn = document.getElementById('solo_switch_btn_notes');
    if (startBtn) startBtn.hidden = !!st;
    if (backBtn) backBtn.hidden = !st;
    if (notesBtn) notesBtn.hidden = !st;
}

function renderMenu() {
    const label = document.querySelector('#solo_switch_menu_item span');
    if (label) label.textContent = getState() ? t('menu_back') : t('menu_start');
}

function refreshAll() {
    trackEarlierMessages();
    markPartsSoon();
    applyPrompt();
    try { renderChip(); } catch (err) { console.warn(LOG, err); }
    try { renderStatus(); } catch (err) { console.warn(LOG, err); }
    try { renderMenu(); } catch (err) { console.warn(LOG, err); }
    try { renderElephantState(); } catch (err) { console.warn(LOG, err); }
}

/** One line under the link setting: whether the memory extension is there, and whether the 1:1 instruction comes after its notes. */
function renderElephantState() {
    const box = document.getElementById('solo_switch_elephant_state');
    if (!box) return;
    const api = elephantApi();
    box.classList.remove('ssw-warn-text');
    if (!getSettings().elephantLink) {
        box.textContent = '';
        return;
    }
    if (!api) {
        box.textContent = t('elephant_none');
        return;
    }
    const clash = elephantDepthClash();
    box.textContent = clash === null
        ? t('elephant_ready', { v: String(api.version ?? '') })
        : t('elephant_depth', { n: clash, d: Math.max(0, clash - 1) });
    box.classList.toggle('ssw-warn-text', clash !== null);
}

// ---------- popups ----------

function makePopup(root, type, options) {
    const c = ctx();
    const popup = new c.Popup(root, type, '', { leftAlign: true, allowVerticalScrolling: true, ...options });
    popup.dlg?.classList.add('ssw-popup');
    return popup;
}

/** Card list with search. Returns { root, getSelected }. */
function buildCardPicker(candidates, { onPick } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'ssw-picker';
    wrap.innerHTML = `
        <div class="ssw-search"><i class="fa-solid fa-magnifying-glass"></i><input type="search" class="text_pole" placeholder="${esc(t('search'))}" autocomplete="off"></div>
        <div class="ssw-list" role="listbox"></div>`;
    const input = wrap.querySelector('input');
    const list = wrap.querySelector('.ssw-list');
    let selected = -1;
    let limit = MAX_LIST;

    const select = (idx) => {
        selected = idx;
        list.querySelectorAll('.ssw-row').forEach(row => {
            const on = Number(row.dataset.idx) === idx;
            row.classList.toggle('ssw-selected', on);
            row.setAttribute('aria-selected', String(on));
        });
    };

    const render = () => {
        const q = input.value.trim().toLowerCase();
        const matches = candidates.filter(({ ch }) => !q || String(ch.name).toLowerCase().includes(q));
        // A card the search hides must not stay picked.
        if (!matches.slice(0, limit).some(({ i }) => i === selected)) selected = -1;
        if (!candidates.length || !matches.length) {
            list.innerHTML = `<div class="ssw-empty">${esc(t(candidates.length ? 'no_match' : 'no_cards'))}</div>`;
            return;
        }
        const more = matches.length - limit;
        list.innerHTML = matches.slice(0, limit).map(({ ch, i }) => `
            <div class="ssw-row${i === selected ? ' ssw-selected' : ''}" role="option" tabindex="0" data-idx="${i}" aria-selected="${i === selected}" title="${esc(ch.avatar)}">
                ${avatarHtml(ch.avatar, ch.name)}
                <span class="ssw-row-name">${esc(ch.name)}</span>
                <i class="fa-solid fa-circle-check ssw-check"></i>
            </div>`).join('') + (more > 0 ? `<button type="button" class="ssw-more">${esc(t('list_more', { n: more }))}</button>` : '');
    };

    list.addEventListener('click', (e) => {
        if (e.target.closest('.ssw-more')) {
            const top = list.scrollTop;
            limit += MAX_LIST;
            render();
            list.scrollTop = top;
            return;
        }
        const row = e.target.closest('.ssw-row');
        if (row) select(Number(row.dataset.idx));
    });
    list.addEventListener('dblclick', (e) => {
        const row = e.target.closest('.ssw-row');
        if (row) { select(Number(row.dataset.idx)); onPick?.(); }
    });
    list.addEventListener('keydown', (e) => {
        const row = e.target.closest('.ssw-row');
        if (!row) return;
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            select(Number(row.dataset.idx));
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const next = e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
            next?.focus();
        }
    });
    input.addEventListener('input', () => {
        limit = MAX_LIST;
        render();
    });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') e.preventDefault();
        if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.ssw-row')?.focus(); }
    });
    render();
    return { root: wrap, getSelected: () => selected, focus: () => input.focus() };
}

function cardCandidates(excludeAvatar) {
    return ctx().characters
        .map((ch, i) => ({ ch, i }))
        .filter(({ ch }) => ch && ch.avatar && ch.avatar !== excludeAvatar)
        .sort((a, b) => String(a.ch.name).localeCompare(String(b.ch.name)));
}

// ---------- start ----------

function preflightStart() {
    const c = ctx();
    if (c.groupId) return t('err_group');
    if (!currentCharacter() || !c.getCurrentChatId()) return t('err_nochar');
    if (getState()) return t('err_already');
    return busyReason();
}

const COPY_STEPS = [20, 50, 100, 200, 500];

/** 1:1 chats that were started from this multi-character card, newest first. */
/** Chats of one card, as rows for buildChatList. */
async function listChats(card, index) {
    const chats = await postJson('/api/characters/chats', { avatar_url: card.avatar, metadata: true });
    return (Array.isArray(chats) ? chats : []).map(chat => {
        const file = String(chat?.file_name ?? '').replace(/\.jsonl$/i, '');
        const st = chat?.chat_metadata?.[MODULE_NAME];
        const time = Number(chat?.last_mes) || Date.parse(chat?.last_mes) || Number(st?.createdAt) || 0;
        // Most names start with the card's name; the rest tells them apart.
        const name = file.startsWith(`${card.name} - `) ? file.slice(card.name.length + 3) : file;
        return { index, avatar: card.avatar, file, name, st, count: Number(chat?.chat_items) || 0, time, preview: plainText(chat?.mes).slice(0, 80) };
    }).filter(x => x.file).sort((a, b) => b.time - a.time);
}

/**
 * 1:1 chats that were started from this multi-character card, newest first.
 * @param {string[]|null} only read just these cards (the ones that failed before)
 * @returns {Promise<{items: any[], failed: string[]}>}
 */
async function findPastSolo(me, only = null) {
    const c = ctx();
    const s = getSettings();
    const names = new Set(s.knownNames[me.avatar] ?? []);
    const cards = new Set((s.soloCards[me.avatar] ?? []).map(resolveAvatar));
    const current = c.getCurrentChatId();
    const jobs = c.characters.map((ch, index) => ({ ch, index }))
        .filter(({ ch }) => ch?.avatar && (only ? only.includes(ch.avatar) : ch.avatar === me.avatar || cards.has(ch.avatar) || names.has(ch.name)));
    const results = await Promise.allSettled(jobs.map(async ({ ch, index }) => (await listChats(ch, index)).flatMap(({ st, ...row }) => {
        const mine = st?.mode === 'card' ? resolveAvatar(st.originAvatar) === me.avatar : st?.mode === 'focus' && ch.avatar === me.avatar;
        if (!mine || (row.file === current && ch.avatar === me.avatar)) return [];
        return [{ ...row, name: focusName(st) || ch.name, hint: t(st.mode === 'card' ? 'chip_card_hint' : 'chip_focus_hint') }];
    })));
    const failed = [];
    results.forEach((r, i) => {
        if (r.status === 'fulfilled') return;
        console.warn(LOG, 'chats not read', jobs[i].ch.avatar, r.reason);
        failed.push(jobs[i].ch.avatar);
    });
    return { items: results.flatMap(r => r.value ?? []).sort((a, b) => b.time - a.time), failed };
}

/**
 * List of chats, read when it is first shown. Returns { root, load, getSelected }.
 * @param {(only?: string[]) => Promise<any[]|{items: any[], failed: string[]}>} read
 */
function buildChatList(read, { onPick, emptyKey }) {
    const root = document.createElement('div');
    root.className = 'ssw-list ssw-past';
    root.setAttribute('role', 'listbox');
    let items = null;
    let failed = [];
    let selected = null;
    const select = (row) => {
        selected = items[Number(row.dataset.idx)];
        root.querySelectorAll('.ssw-row').forEach(r => {
            r.classList.toggle('ssw-selected', r === row);
            r.setAttribute('aria-selected', String(r === row));
        });
    };
    root.addEventListener('click', (e) => {
        if (e.target.closest('.ssw-more')) return load(failed);
        const row = e.target.closest('.ssw-row');
        if (row) select(row);
    });
    root.addEventListener('dblclick', (e) => {
        if (e.target.closest('.ssw-row')) onPick?.();
    });
    root.addEventListener('keydown', (e) => {
        const row = e.target.closest('.ssw-row');
        if (!row) return;
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            select(row);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            (e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling)?.focus();
        }
    });
    const empty = (key) => { root.innerHTML = `<div class="ssw-empty">${esc(t(key))}</div>`; };
    const load = async (retry = null) => {
        if (items && !retry) return;
        const before = items ?? [];
        items = [];
        empty('past_loading');
        try {
            const got = await read(retry);
            failed = got.failed ?? [];
            items = [...before, ...(got.items ?? got)].sort((a, b) => b.time - a.time);
            if (!items.length && failed.length) throw new Error('no list could be read');
        } catch (err) {
            console.warn(LOG, 'chats not read', err);
            items = null; // showing the tab again retries
            return empty('past_error');
        }
        if (!items.length) return empty(emptyKey);
        root.innerHTML = items.map((x, i) => `
            <div class="ssw-row${x === selected ? ' ssw-selected' : ''}" role="option" tabindex="0" data-idx="${i}" aria-selected="${x === selected}" title="${esc(x.file)}">
                ${avatarHtml(x.avatar, x.name)}
                <span class="ssw-row-name">${esc(x.name)}<small>${esc([x.hint, t('past_count', { n: x.count }), x.time ? new Date(x.time).toLocaleString(lang(), { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''].filter(Boolean).join(' · '))}</small><small>${esc(x.preview)}</small></span>
                <i class="fa-solid fa-circle-check ssw-check"></i>
            </div>`).join('') + (failed.length ? `<button type="button" class="ssw-more">${esc(t('past_partial', { n: failed.length }))}</button>` : '');
    };
    return { root, load, getSelected: () => (items?.includes(selected) ? selected : null) };
}

async function openPastSolo(item) {
    await saveOpenChat();
    // The list of cards may have changed while the dialog was open.
    const index = ctx().characters.findIndex(ch => ch?.avatar === item.avatar);
    if (index < 0 || !await openChatOf(index, item.file)) return toastr.error(t('err_switch'));
    toastr.success(t('ok_past', { name: item.name }));
}

async function openStartDialog() {
    if (busy) return toastr.info(t('err_working'));
    const problem = preflightStart();
    if (problem) return toastr.warning(problem);

    const c = ctx();
    const s = getSettings();
    const me = currentCharacter();
    const names = Array.isArray(s.knownNames[me.avatar]) ? s.knownNames[me.avatar] : [];
    let tab = s.lastTab === 'focus' ? 'focus' : 'card';
    const total = c.chat.length;
    const chatId = c.getCurrentChatId();
    let popup = null;

    const root = document.createElement('div');
    root.className = 'ssw';
    root.innerHTML = `
        <div class="ssw-head">
            ${avatarHtml(me.avatar, me.name, 'ssw-head-avatar')}
            <div class="ssw-head-text">
                <div class="ssw-title">${esc(t('start_title'))}</div>
                <div class="ssw-sub">${esc(t('start_sub', { card: me.name, n: c.chat.length }))}</div>
            </div>
        </div>
        <div class="ssw-tabs" role="tablist">
            <button type="button" class="ssw-tab" role="tab" data-tab="card"><i class="fa-solid fa-id-card"></i><span>${esc(t('tab_card'))}</span></button>
            <button type="button" class="ssw-tab" role="tab" data-tab="focus"><i class="fa-solid fa-comment-dots"></i><span>${esc(t('tab_focus'))}</span></button>
            <button type="button" class="ssw-tab" role="tab" data-tab="past"><i class="fa-solid fa-clock-rotate-left"></i><span>${esc(t('tab_past'))}</span></button>
        </div>
        <div class="ssw-pane" data-pane="card">
            <p class="ssw-desc">${esc(t('tab_card_desc'))}</p>
            ${total > COPY_STEPS[0] ? `
            <div class="ssw-copy">
                <label class="ssw-label" for="ssw_copy">${esc(t('copy_label'))}</label>
                <select id="ssw_copy" class="text_pole">
                    <option value="0">${esc(t('copy_all', { n: total }))}</option>
                    ${COPY_STEPS.filter(n => n < total).map(n => `<option value="${n}">${esc(t('copy_last', { n }))}</option>`).join('')}
                </select>
                <small class="ssw-muted" hidden>${esc(t('copy_hint'))}</small>
            </div>` : ''}
        </div>
        <div class="ssw-pane" data-pane="past">
            <p class="ssw-desc">${esc(t('tab_past_desc'))}</p>
        </div>
        <div class="ssw-pane" data-pane="focus">
            <p class="ssw-desc">${esc(t('tab_focus_desc'))}</p>
            <label class="ssw-label" for="ssw_focus_name">${esc(t('focus_name'))}</label>
            <input id="ssw_focus_name" type="text" class="text_pole ssw-name" maxlength="80" autocomplete="off" placeholder="${esc(t('focus_name_ph'))}">
            ${names.length ? `<div class="ssw-chips"><span class="ssw-chips-label">${esc(t('recent_names'))}</span>${names.map(n => `<button type="button" class="ssw-namechip" data-name="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : ''}
            <div class="ssw-label-row">
                <label class="ssw-label" for="ssw_focus_note">${esc(t('focus_note'))} <span class="ssw-opt">${esc(t('focus_note_opt'))}</span></label>
                <button type="button" class="menu_button menu_button_icon ssw-mini ssw-extract" title="${esc(t('extract_hint'))}"><i class="fa-solid fa-wand-magic-sparkles"></i><span>${esc(t('btn_extract'))}</span></button>
            </div>
            <textarea id="ssw_focus_note" class="text_pole ssw-note" rows="3" maxlength="${MAX_NOTE}" placeholder="${esc(t('focus_note_ph'))}"></textarea>
            <small class="ssw-muted">${esc(t('extract_hint'))}</small>
        </div>`;

    const picker = buildCardPicker(cardCandidates(me.avatar), { onPick: () => popup?.completeAffirmative() });
    root.querySelector('[data-pane="card"]').appendChild(picker.root);
    const past = buildChatList(only => findPastSolo(me, only), { onPick: () => popup?.completeAffirmative(), emptyKey: 'past_none' });
    root.querySelector('[data-pane="past"]').appendChild(past.root);
    const copySelect = root.querySelector('#ssw_copy');
    copySelect?.addEventListener('change', () => { copySelect.parentElement.querySelector('small').hidden = copySelect.value === '0'; });
    const nameInput = root.querySelector('.ssw-name');
    const noteInput = root.querySelector('.ssw-note');

    const showTab = (next) => {
        tab = next;
        root.querySelectorAll('.ssw-tab').forEach(b => {
            const on = b.dataset.tab === tab;
            b.classList.toggle('ssw-tab-on', on);
            b.setAttribute('aria-selected', String(on));
        });
        root.querySelectorAll('.ssw-pane').forEach(p => { p.hidden = p.dataset.pane !== tab; });
        if (tab === 'past') past.load();
        const ok = popup?.okButton;
        if (ok) ok.textContent = t(tab === 'past' ? 'btn_open' : 'btn_switch');
    };
    root.querySelectorAll('.ssw-tab').forEach(b => b.addEventListener('click', () => {
        showTab(b.dataset.tab);
        if (tab === 'card') picker.focus();
        if (tab === 'focus') nameInput.focus();
    }));
    root.querySelectorAll('.ssw-namechip').forEach(b => b.addEventListener('click', () => {
        nameInput.value = b.dataset.name;
        nameInput.focus();
    }));
    let extractedCast = '';
    const extractBtn = root.querySelector('.ssw-extract');
    extractBtn.addEventListener('click', async () => {
        const name = nameInput.value.trim();
        if (!name) {
            toastr.warning(t('err_noname'));
            return nameInput.focus();
        }
        const result = await runAiButton(extractBtn, signal => extractProfile(name, me.avatar, signal, noteInput.value));
        if (!result) return;
        noteInput.value = result.note.slice(0, MAX_NOTE);
        extractedCast = result.cast;
        toastr.success(t('ok_extract', { name }));
    });
    showTab(tab);

    const validate = () => {
        if (tab === 'card') {
            const idx = picker.getSelected();
            return idx >= 0 && ctx().characters[idx] ? '' : t('err_nopick');
        }
        if (tab === 'past') return past.getSelected() ? '' : t('err_nopast');
        return nameInput.value.trim() ? '' : t('err_noname');
    };

    popup = makePopup(root, c.POPUP_TYPE.CONFIRM, {
        okButton: t('btn_switch'),
        cancelButton: t('btn_cancel'),
        onClosing: (p) => {
            if (p.result !== ctx().POPUP_RESULT.AFFIRMATIVE) return true;
            const err = validate();
            if (err) toastr.warning(err);
            return !err;
        },
    });
    const result = await popup.show();
    extractBtn._sswAbort?.abort();
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) return;

    if (tab !== 'past') {
        s.lastTab = tab;
        ctx().saveSettingsDebounced();
    }

    // The state may have changed while the dialog was open.
    const late = preflightStart();
    if (late) return toastr.warning(late);
    if (ctx().getCurrentChatId() !== chatId || currentCharacter()?.avatar !== me.avatar) return toastr.warning(t('err_changed'));

    if (tab === 'past') {
        await exclusive(() => openPastSolo(past.getSelected()));
    } else if (tab === 'card') {
        const wait = elephantWait();
        if (wait) return toastr.warning(wait);
        await exclusive(() => startCardMode(picker.getSelected(), Number(copySelect?.value) || 0));
    } else {
        await exclusive(() => startFocusMode(nameInput.value.trim(), noteInput.value, extractedCast));
    }
}

/** @param {number} last copy only this many of the latest messages; 0 copies all */
async function startCardMode(soloIndex, last = 0) {
    const c = ctx();
    const origin = currentCharacter();
    const solo = c.characters[soloIndex];
    const originFile = c.getCurrentChatId();
    if (!origin || !solo || !originFile) return toastr.warning(t('err_nochar'));

    ensureIds(c.chat);
    await saveOpenChat();
    const total = ctx().chat.length;
    const copies = stripBgMarkers(structuredClone(ctx().chat));
    copies.forEach((m, i) => { m[SRC_TAG] = { i, h: hashText(m.mes) }; });
    const partial = last > 0 && last < total;
    if (partial) copies.splice(0, total - last);
    const messages = withAvatar(getSettings().copyMetadata && !partial ? copies : showSummarized(copies), origin.avatar);
    const meta = copyMetadataFrom(ctx().chatMetadata);
    // That memory points at messages by number, which would be wrong in a shorter copy.
    if (partial) delete meta[ELEPHANT_META];
    meta[MODULE_NAME] = {
        mode: 'card',
        soloName: solo.name,
        soloAvatar: solo.avatar,
        originAvatar: origin.avatar,
        originName: origin.name,
        originFile,
        originId: ctx().chatMetadata.integrity,
        originDigest: digestOf(ctx().chat),
        originLength: total,
        baseLength: messages.length,
        createdAt: Date.now(),
        noteKeys: elephantNotes().map(hashText),
    };
    const fileName = newFileName(solo.name, `1on1 from ${origin.name}`);
    await ensureChatFolder(solo);
    await saveChatFile(solo, fileName, makeHeader(meta), messages);

    rememberSoloCard(origin.avatar, solo.avatar);
    rememberName(origin.avatar, solo.name);
    if (!await openChatOf(soloIndex, fileName)) return toastr.error(t('err_switch'));
    toastr.success(t('ok_card', { name: solo.name }));
}

async function startFocusMode(name, note, cast = '') {
    const c = ctx();
    const me = currentCharacter();
    if (!me) return;
    await saveState({
        mode: 'focus',
        name: String(name).trim().slice(0, 80),
        note: String(note ?? '').slice(0, MAX_NOTE),
        cast: String(cast ?? '').slice(0, MAX_CAST),
        startIndex: c.chat.length,
        createdAt: Date.now(),
    });
    rememberName(me.avatar, name);
    toastr.success(t('ok_focus', { name }));
}

// ---------- 1:1 notes (profile, memory, guest, switch) ----------

/**
 * Takes the notes and memory of a character who was in this 1:1 before out of the store, so changing back does not
 * lose them. "Alice" and "alice" are one character; different texts kept under both are joined, newest first.
 */
function takeNotes(saved, name) {
    const names = Object.keys(saved).filter(n => normKey(n) === normKey(name)).reverse();
    const join = (field) => [...new Set(names.map(n => String(saved[n]?.[field] ?? '').trim()).filter(Boolean))].join('\n\n');
    const found = { note: join('note'), memory: join('memory') };
    for (const n of names) delete saved[n];
    return found;
}

/** Changes the 1:1 character of the open one-card chat without going back first. */
async function switchFocus(next) {
    const st = getState();
    const wait = busyReason();
    if (wait) return toastr.warning(wait);
    const name = String(next).trim().slice(0, 80);
    const old = st.name;
    if (normKey(name) === normKey(old)) return toastr.info(t('switch_same', { name: old }));
    tagPart(st);
    const saved = { ...st.saved, [old]: { note: st.note ?? '', memory: st.memory ?? '' } };
    await saveState({
        ...st,
        ...takeNotes(saved, name),
        saved,
        name,
        cast: [...new Set([...nameList(st.cast), old])].filter(n => normKey(n) !== normKey(name)).join(', ').slice(0, MAX_CAST),
        castOff: (st.castOff ?? []).filter(n => normKey(n) !== normKey(old)),
        guest: normKey(st.guest) === normKey(name) ? '' : st.guest,
    });
    intrusion = null;
    const me = currentCharacter();
    if (me) rememberName(me.avatar, name);
    toastr.success(t('ok_focus', { name }));
}

/** Adds whole lines to a note while they fit; "- " lines get a heading. */
function appendLines(note, lines) {
    let text = note;
    let added = 0;
    let headed = false;
    for (const line of lines) {
        const quote = line.startsWith('- ');
        const next = text + (text ? (added ? '\n' : '\n\n') : '') + (quote && !headed ? 'Speech examples:\n' : '') + line;
        if (next.length > MAX_NOTE) continue;
        text = next;
        added++;
        headed ||= quote;
    }
    return { text, added };
}

async function openNotesDialog() {
    const c = ctx();
    const st = getState();
    if (!st) return toastr.info(t('err_notsolo'));
    const chatId = c.getCurrentChatId();
    const isFocus = st.mode === 'focus';
    let name = focusName(st);
    const avatar = sourceAvatar(st);

    const root = document.createElement('div');
    root.className = 'ssw ssw-notes';
    root.innerHTML = `
        <div class="ssw-head">
            <span class="ssw-head-avatar ssw-avatar-empty"><i class="fa-solid fa-sliders"></i></span>
            <div class="ssw-head-text">
                <div class="ssw-title">${esc(t('notes_title'))}</div>
                <div class="ssw-sub">${esc(t('notes_sub', { name }))}</div>
            </div>
        </div>
        ${isFocus ? `
        <label class="ssw-label" for="ssw_n_name">${esc(t('notes_switch'))}</label>
        <div class="ssw-inline">
            <input id="ssw_n_name" type="text" class="text_pole" maxlength="80" autocomplete="off">
            <button type="button" class="menu_button menu_button_icon ssw-mini ssw-n-switch"><i class="fa-solid fa-right-left"></i><span>${esc(t('btn_switch_focus'))}</span></button>
        </div>
        <small class="ssw-muted">${esc(t('notes_switch_hint'))}</small>` : ''}
        <label class="ssw-label" for="ssw_n_guest">${esc(t('notes_guest'))} <span class="ssw-opt">${esc(t('focus_note_opt'))}</span></label>
        <input id="ssw_n_guest" type="text" class="text_pole" maxlength="80" autocomplete="off" placeholder="${esc(t('notes_guest_ph'))}">
        <small class="ssw-muted">${esc(t('notes_guest_hint'))}</small>

        <div class="ssw-label-row">
            <label class="ssw-label" for="ssw_n_note">${esc(t('notes_note'))}</label>
            <span class="ssw-row-buttons">
                <button type="button" class="menu_button menu_button_icon ssw-mini ssw-n-extract" title="${esc(t('extract_hint'))}"><i class="fa-solid fa-wand-magic-sparkles"></i><span>${esc(t('btn_extract'))}</span></button>
                <button type="button" class="menu_button menu_button_icon ssw-mini ssw-n-speech" title="${esc(t('speech_hint'))}"><i class="fa-solid fa-quote-left"></i><span>${esc(t('btn_speech'))}</span></button>
            </span>
        </div>
        <textarea id="ssw_n_note" class="text_pole" rows="6" maxlength="${MAX_NOTE}" placeholder="${esc(t('focus_note_ph'))}"></textarea>

        <div class="ssw-label-row">
            <label class="ssw-label" for="ssw_n_memory">${esc(t('notes_memory', { name }))}</label>
            <button type="button" class="menu_button menu_button_icon ssw-mini ssw-n-memory" title="${esc(t('memory_hint'))}"><i class="fa-solid fa-wand-magic-sparkles"></i><span>${esc(t('btn_memory'))}</span></button>
        </div>
        <textarea id="ssw_n_memory" class="text_pole" rows="5" maxlength="${MAX_NOTE}" placeholder="${esc(t('notes_memory_ph', { name }))}"></textarea>

        <label class="ssw-label" for="ssw_n_cast">${esc(t('notes_cast'))}</label>
        <input id="ssw_n_cast" type="text" class="text_pole" maxlength="${MAX_CAST}" autocomplete="off" placeholder="${esc(t('notes_cast_ph'))}">
        <small class="ssw-muted">${esc(t('notes_ai_hint'))}</small>`;

    const $ = (sel) => root.querySelector(sel);
    const stopAi = () => root.querySelectorAll('.ssw-n-extract, .ssw-n-memory').forEach(b => b._sswAbort?.abort());
    const nameInput = $('#ssw_n_name');
    const guestInput = $('#ssw_n_guest');
    const noteInput = $('#ssw_n_note');
    const memoryInput = $('#ssw_n_memory');
    const castInput = $('#ssw_n_cast');
    if (nameInput) nameInput.value = name;
    guestInput.value = String(st.guest ?? '');
    noteInput.value = String(st.note ?? '');
    memoryInput.value = String(st.memory ?? '');
    const saved = { ...st.saved };
    const shownCast = castNames(st);
    castInput.value = shownCast.join(', ');

    $('.ssw-n-switch')?.addEventListener('click', () => {
        const next = nameInput.value.trim();
        if (!next) return toastr.warning(t('err_noname'));
        if (next === name) return;
        // Notes and memory belong to the previous character, and so does a request still running.
        stopAi();
        castInput.value = [...new Set([...nameList(castInput.value), name])].filter(n => normKey(n) !== normKey(next)).join(', ');
        saved[name] = { note: noteInput.value, memory: memoryInput.value };
        name = next;
        const back = takeNotes(saved, name);
        noteInput.value = back.note;
        memoryInput.value = back.memory;
        root.querySelector('.ssw-sub').textContent = t('notes_sub', { name });
        toastr.info(t('notes_switched', { name }));
    });
    const extractBtn = $('.ssw-n-extract');
    extractBtn.addEventListener('click', async () => {
        const result = await runAiButton(extractBtn, signal => extractProfile(name, avatar, signal, noteInput.value));
        if (!result) return;
        noteInput.value = result.note.slice(0, MAX_NOTE);
        if (result.cast) castInput.value = [...new Set([...nameList(castInput.value), ...nameList(result.cast)])].join(', ').slice(0, MAX_CAST);
        toastr.success(t('ok_extract', { name }));
    });
    $('.ssw-n-speech').addEventListener('click', async () => {
        try {
            const card = avatar ? await loadCardData(avatar) : null;
            const memory = elephantMemory();
            const names = namesFor(name, noteInput.value, memory);
            const lines = speechExamples(cardField(card, 'mes_example'), names);
            // Lines 코끼리를 생각하지마 saved from the chat itself, and how the character talks there.
            const member = elephantMember(memory, names);
            for (const line of speechFromMemory(member)) if (!lines.includes(line) && lines.length < 8) lines.push(line);
            const style = String(member?.speech ?? '').trim().slice(0, 300);
            const address = elephantAddress(member).replace('{{user}}', ctx().name1 || 'the user');
            if (!lines.length && !style && !address) return toastr.info(t('speech_none', { name }));
            const add = [style ? `Speech: ${style}` : '', address ? `${name} ${address}.` : '', ...lines.map(l => `- ${l}`)].filter(Boolean);
            const { text, added } = appendLines(noteInput.value.trim(), add);
            noteInput.value = text;
            if (added) toastr.success(t('ok_speech', { n: added }));
            if (added < add.length) toastr.warning(t('warn_speech_cut', { n: add.length - added, max: MAX_NOTE }), '', { timeOut: 10000 });
        } catch (err) {
            reportAiError(err);
        }
    });
    const memoryBtn = $('.ssw-n-memory');
    memoryBtn.addEventListener('click', async () => {
        const result = await runAiButton(memoryBtn, signal => makeMemory(name, signal, noteInput.value, avatar));
        if (!result) return;
        memoryInput.value = result.slice(0, MAX_NOTE);
        toastr.success(t('ok_memory', { name }));
    });

    const popup = makePopup(root, c.POPUP_TYPE.CONFIRM, {
        okButton: t('btn_save'),
        cancelButton: t('btn_cancel'),
        // A name that was typed but not switched to would be dropped without a word.
        onClosing: (p) => {
            if (p.result !== c.POPUP_RESULT.AFFIRMATIVE) return true;
            // Joined notes can be longer than a note may be; the user decides what goes.
            const long = [noteInput, memoryInput].find(x => x.value.length > MAX_NOTE);
            if (long) {
                toastr.warning(t('err_note_long', { n: long.value.length, max: MAX_NOTE }));
                long.focus();
                return false;
            }
            if (!nameInput) return true;
            const typed = nameInput.value.trim();
            if (typed === name) return true;
            toastr.warning(typed ? t('err_switch_first', { next: typed, name }) : t('err_noname'));
            nameInput.focus();
            return false;
        },
    });
    const result = await popup.show();
    stopAi();
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) return;

    // The chat may have changed while the popup was open.
    const now = getState();
    if (!now || ctx().getCurrentChatId() !== chatId || now.mode !== st.mode) return toastr.warning(t('err_changed'));
    // Messages so far belong to the character and guest who were there.
    tagPart(now);
    const guest = guestInput.value.trim().slice(0, 80);
    now.guest = guest && guest !== name ? guest : '';
    now.note = noteInput.value.slice(0, MAX_NOTE);
    now.memory = memoryInput.value.slice(0, MAX_NOTE);
    now.cast = castInput.value.slice(0, MAX_CAST);
    const kept = new Set(nameList(now.cast).map(normKey));
    now.castOff = [...new Set([...(Array.isArray(now.castOff) ? now.castOff : []), ...shownCast])].filter(n => !kept.has(normKey(n)) && normKey(n) !== normKey(name)).slice(0, 100);
    if (isFocus) now.saved = saved;
    if (isFocus && name !== now.name) {
        now.name = name.slice(0, 80);
        const me = currentCharacter();
        if (me) rememberName(me.avatar, now.name);
    }
    intrusion = null;
    refreshAll();
    try {
        await saveOpenChat();
        toastr.success(t('ok_notes'));
    } catch (err) {
        console.error(LOG, err);
        toastr.error(t('err_notes_save'), '', { timeOut: 15000 });
    }
}

// ---------- back ----------

async function openBackDialog() {
    if (busy) return toastr.info(t('err_working'));
    const c = ctx();
    const st = getState();
    if (!st) return toastr.info(t('err_notsolo'));
    const wait = busyReason();
    if (wait) return toastr.warning(wait);

    const isCard = st.mode === 'card';
    const name = isCard ? st.soloName : st.name;
    const start = startOf(st);
    const newCount = start < 0 ? 0 : c.chat.length - start;
    const samePlace = placeGuard(st);
    const A = c.POPUP_RESULT.CUSTOM1;
    const B = c.POPUP_RESULT.CUSTOM2;
    const RETURN = c.POPUP_RESULT.CUSTOM3;
    const archived = !isCard && !!st.archivedFrom;
    const edits = isCard ? editedEarlier(st).length : 0;
    const newNotes = isCard ? newElephantNotes(st) : [];

    const options = isCard
        ? [
            { result: A, icon: 'fa-link', title: t('opt_merge'), desc: t('opt_merge_desc', { n: newCount }), primary: true },
            { result: B, icon: 'fa-box-archive', title: t('opt_keep'), desc: t('opt_keep_desc', { name }) },
        ]
        : archived ? [
            { result: RETURN, icon: 'fa-arrow-rotate-left', title: t('opt_return'), desc: t('opt_return_desc'), primary: true },
            { result: A, icon: 'fa-check', title: t('opt_stay'), desc: t('opt_stay_desc') },
        ] : [
            { result: A, icon: 'fa-check', title: t('opt_stay'), desc: t('opt_stay_desc'), primary: true },
            { result: B, icon: 'fa-scissors', title: t('opt_split'), desc: t('opt_split_desc', { n: newCount }), warn: newCount > 0 },
        ];

    const me = currentCharacter();
    const root = document.createElement('div');
    root.className = 'ssw';
    root.innerHTML = `
        <div class="ssw-head">
            ${isCard ? avatarHtml(me?.avatar, name, 'ssw-head-avatar') : '<span class="ssw-head-avatar ssw-avatar-empty"><i class="fa-solid fa-comment-dots"></i></span>'}
            <div class="ssw-head-text">
                <div class="ssw-title">${esc(t('back_title'))}</div>
                <div class="ssw-sub">${esc(t(isCard ? 'back_sub_card' : 'back_sub_focus', { name, n: newCount }))}</div>
            </div>
        </div>
        <div class="ssw-options">
            ${options.map(o => `
            <button type="button" class="ssw-option${o.primary ? ' ssw-option-primary' : ''}${o.warn ? ' ssw-option-warn' : ''}" data-result="${o.result}">
                <span class="ssw-option-icon"><i class="fa-solid ${o.icon}"></i></span>
                <span class="ssw-option-text"><b>${esc(o.title)}</b><small>${esc(o.desc)}</small></span>
                <i class="fa-solid fa-chevron-right ssw-option-go"></i>
            </button>`).join('')}
        </div>
        ${edits ? `
        <label class="checkbox_label ssw-toggle ssw-recap" for="ssw_edits">
            <input id="ssw_edits" type="checkbox">
            <span>${esc(t('edits_label', { n: edits }))}<small>${esc(t('edits_hint'))}</small></span>
        </label>` : ''}
        ${newNotes.length ? `
        <label class="checkbox_label ssw-toggle ssw-recap" for="ssw_notes_move">
            <input id="ssw_notes_move" type="checkbox">
            <span>${esc(t('notes_move_label', { n: newNotes.length }))}<small>${esc(t('notes_move_hint'))}</small></span>
        </label>` : ''}
        ${getSettings().reentryNote && newCount > 0 ? `
        <label class="checkbox_label ssw-toggle ssw-recap" for="ssw_recap">
            <input id="ssw_recap" type="checkbox">
            <span>${esc(t('recap_label'))}<small>${esc(t('recap_hint'))}</small></span>
        </label>
        ${elephantRememberCommand() && !archived ? `
        <label class="checkbox_label ssw-toggle ssw-recap ssw-elephant" for="ssw_elephant">
            <input id="ssw_elephant" type="checkbox">
            <span>${esc(t('elephant_keep_label'))}<small>${esc(t(isCard ? 'elephant_keep_hint_card' : 'elephant_keep_hint_focus'))}</small></span>
        </label>` : ''}` : ''}`;
    // Keeping the summary in the memory needs the summary.
    root.querySelector('#ssw_elephant')?.addEventListener('change', (e) => {
        const recapBox = root.querySelector('#ssw_recap');
        if (e.target.checked && recapBox) recapBox.checked = true;
    });
    root.querySelector('#ssw_recap')?.addEventListener('change', (e) => {
        const keepBox = root.querySelector('#ssw_elephant');
        if (!e.target.checked && keepBox) keepBox.checked = false;
    });

    const popup = makePopup(root, c.POPUP_TYPE.TEXT, { okButton: false, cancelButton: t('btn_cancel'), defaultResult: c.POPUP_RESULT.CANCELLED });
    root.querySelectorAll('.ssw-option').forEach(btn => btn.addEventListener('click', () => popup.complete(Number(btn.dataset.result))));
    const result = await popup.show();
    if (result !== A && result !== B && result !== RETURN) return;
    // The chat may change while a dialog is open or the AI is writing the summary.
    const ready = () => {
        const why = samePlace() ? busyReason() : t('err_changed');
        if (why) toastr.warning(why);
        return !why;
    };
    if (!ready()) return;
    if (result === RETURN) return exclusive(() => returnFromArchive(getState()));
    const applyChanges = result === A && !!root.querySelector('#ssw_edits')?.checked;
    const moveNotes = root.querySelector('#ssw_notes_move')?.checked ? newNotes : [];
    const wantRecap = !!root.querySelector('#ssw_recap')?.checked;
    // Only when the 1:1 messages will not be in the multi-bot chat; there the memory summarizes them itself.
    const keepInElephant = wantRecap && result === B && !!root.querySelector('#ssw_elephant')?.checked;
    // Merging into or trimming a chat while 코끼리를 생각하지마 writes the same chat file could lose one side's change.
    const writesFiles = isCard ? result === A : result === B;
    if (writesFiles && start < 0) return toastr.error(t('err_no_start'), '', { timeOut: 10000 });
    const elephantFirst = () => {
        const why = writesFiles ? elephantWait() : '';
        if (why) toastr.warning(why);
        return !why;
    };
    if (!elephantFirst()) return;

    // Summary of the 1:1 part for the group (only when the user ticked it). Runs before the screen is locked.
    const getRecap = async () => {
        if (!wantRecap) return '';
        for (;;) {
            try {
                return await withProgressPopup(t('recap_working'), signal => makeRecap(scenesOf(st), signal));
            } catch (err) {
                reportAiError(err);
                if (isAbort(err)) return null; // cancelled: stay in the 1:1 chat
            }
            const choice = await askRecapFailed();
            if (choice !== 'retry') return choice;
            if (!ready()) return null;
        }
    };

    if (isCard) {
        // Ask about the multi-bot chat before the screen is locked for copying.
        let origin = null;
        try {
            origin = await findOrigin(st);
            if (!origin) {
                toastr.warning(t('err_origin_missing'));
                origin = await pickOrigin(st);
                if (!origin) return;
            }
        } catch (err) {
            console.error(LOG, err);
            return toastr.error(t('err_switch'));
        }
        if (result === A && newCount > 0 && originChanged(st, origin)) {
            const ok = await ctx().Popup.show.confirm(t('origin_changed_title'), t('origin_changed', { a: Number(st.originLength) || 0, b: origin.others.length }));
            if (!ok) return;
        }
        if (!ready()) return;
        const recap = await getRecap();
        if (recap === null || !ready() || !elephantFirst()) return;
        await exclusive(() => backFromCard(getState(), origin, { merge: result === A, recap, keepInElephant, applyChanges, moveNotes }));
    } else if (result === A) {
        const recap = await getRecap();
        if (recap === null || !ready()) return;
        await exclusive(() => backFromFocusStay(getState(), recap));
    } else {
        if (newCount > 0) {
            const ok = await ctx().Popup.show.confirm(t('opt_split'), t('confirm_split', { n: newCount }));
            if (!ok || !ready()) return;
        }
        const recap = await getRecap();
        if (recap === null || !ready() || !elephantFirst()) return;
        await exclusive(() => backFromFocusSplit(getState(), recap, keepInElephant));
    }
}

/** Whether the multi-bot chat is different from when this 1:1 was copied or last merged. */
function originChanged(st, origin) {
    return origin.others.length !== Number(st.originLength) || (!!st.originDigest && digestOf(origin.others) !== st.originDigest);
}

/** Lets the user show which card and chat this 1:1 came from. Returns the same as findOrigin. */
async function pickOrigin(st) {
    const index = await pickOriginCard(st);
    const card = ctx().characters[index];
    if (!card) return null;
    let popup = null;
    const list = buildChatList(() => listChats(card, index), { onPick: () => popup?.completeAffirmative(), emptyKey: 'pick_chat_none' });
    const root = document.createElement('div');
    root.className = 'ssw';
    root.innerHTML = `
        <div class="ssw-head">${avatarHtml(card.avatar, card.name, 'ssw-head-avatar')}
            <div class="ssw-head-text"><div class="ssw-title">${esc(t('pick_chat_title'))}</div><div class="ssw-sub">${esc(card.name)}</div></div></div>
        <p class="ssw-desc">${esc(t('pick_chat_desc', { file: st.originFile }))}</p>`;
    root.appendChild(list.root);
    list.load();
    const c = ctx();
    popup = makePopup(root, c.POPUP_TYPE.CONFIRM, {
        okButton: t('btn_pick_chat'),
        cancelButton: t('btn_cancel'),
        onClosing: (p) => p.result !== c.POPUP_RESULT.AFFIRMATIVE || !!list.getSelected(),
    });
    if (await popup.show() !== c.POPUP_RESULT.AFFIRMATIVE) return null;
    const { file } = list.getSelected();
    const now = ctx().characters.findIndex(ch => ch?.avatar === card.avatar);
    const data = now >= 0 ? await fetchChatFile(card, file) : null;
    if (!data) throw new Error('the picked chat could not be read');
    return originInfo(now, file, data);
}

/** After a failed summary: 'retry', '' to go back without one, or null to stay. */
async function askRecapFailed() {
    const c = ctx();
    const root = document.createElement('div');
    root.className = 'ssw';
    root.innerHTML = `<div class="ssw-title">${esc(t('recap_failed'))}</div><p class="ssw-desc">${esc(t('recap_failed_desc'))}</p>`;
    const result = await makePopup(root, c.POPUP_TYPE.TEXT, {
        okButton: t('btn_retry'),
        cancelButton: t('btn_cancel'),
        customButtons: [{ text: t('btn_no_recap'), result: c.POPUP_RESULT.CUSTOM1 }],
    }).show();
    if (result === c.POPUP_RESULT.AFFIRMATIVE) return 'retry';
    return result === c.POPUP_RESULT.CUSTOM1 ? '' : null;
}

/** Asks the user to pick the multi-bot card when it was renamed or cannot be matched. */
async function pickOriginCard(st) {
    const c = ctx();
    const me = currentCharacter();
    let popup = null;
    const picker = buildCardPicker(cardCandidates(me?.avatar), { onPick: () => popup?.completeAffirmative() });
    const root = document.createElement('div');
    root.className = 'ssw';
    root.innerHTML = `
        <div class="ssw-head"><span class="ssw-head-avatar ssw-avatar-empty"><i class="fa-solid fa-users"></i></span>
            <div class="ssw-head-text"><div class="ssw-title">${esc(t('pick_origin_title'))}</div><div class="ssw-sub">${esc(st.originName ?? '')}</div></div></div>
        <p class="ssw-desc">${esc(t('pick_origin_desc'))}</p>`;
    root.appendChild(picker.root);
    popup = makePopup(root, c.POPUP_TYPE.CONFIRM, {
        okButton: t('btn_pick'),
        cancelButton: t('btn_cancel'),
        onClosing: (p) => p.result !== ctx().POPUP_RESULT.AFFIRMATIVE || picker.getSelected() >= 0,
    });
    const result = await popup.show();
    return result === c.POPUP_RESULT.AFFIRMATIVE ? picker.getSelected() : -1;
}

/** Opens the chat an archived 1:1 part was taken from; the archive stays as it is. */
async function returnFromArchive(st) {
    const me = currentCharacter();
    await saveOpenChat();
    for (const file of chatFileCandidates([me.avatar], st.archivedFrom)) {
        const data = await fetchChatFile(me, file);
        if (!data || (st.archivedId && data.header?.chat_metadata?.integrity !== st.archivedId)) continue;
        if (!await openChatOf(Number(ctx().characterId), file)) return toastr.error(t('err_switch'));
        return toastr.success(t('ok_kept'));
    }
    toastr.error(t('err_origin_file'));
}

/** @param {{index: number, avatar: string, file: string, id?: string, digest: string}} origin from findOrigin */
async function backFromCard(st, origin, { merge = false, recap = '', keepInElephant = false, applyChanges = false, moveNotes = [] } = {}) {
    const samePlace = placeGuard(st);
    const start = startOf(st);
    if (merge && start < 0) return toastr.error(t('err_no_start'));
    if (merge) {
        ensureIds(ctx().chat, start);
        tagPart(st);
    }
    const scenes = scenesOf(st);
    // The ids have to be in the file before the merge, so a second try after a failure knows what is there already.
    await saveOpenChat();

    const card = ctx().characters[origin.index];
    const file = card?.avatar === origin.avatar ? await fetchChatFile(card, origin.file) : null;
    if (!file) return toastr.error(t('err_origin_file'));
    // The chat that was checked or picked may have changed since.
    if (file.header?.chat_metadata?.integrity !== origin.id || (merge && digestOf(file.messages) !== origin.digest) || !samePlace()) return toastr.warning(t('err_changed'));

    let merged = 0;
    let changed = [];
    if (merge) {
        const mine = ctx().chat.slice(start);
        const there = new Set(file.messages.map(m => m?.[MSG_ID]).filter(Boolean));
        const newMessages = withAvatar(showSummarized(stripBgMarkers(structuredClone(mine.filter(m => !there.has(m[MSG_ID]))))), st.soloAvatar ?? currentCharacter()?.avatar);
        for (const m of newMessages) delete m[SRC_TAG];
        if (applyChanges) {
            const edited = editedEarlier(st);
            changed = applyEdits(file.messages, edited);
            const skipped = edited.filter(m => !changed.some(x => x.m === m));
            if (skipped.length) {
                const list = skipped.slice(0, 3).map(m => `"${plainText(m.mes).slice(0, 60)}"`).join(', ');
                toastr.warning(t('warn_edits_skipped', { n: skipped.length, list }), '', { timeOut: 20000 });
            }
        }
        if (mine.length > 0 || changed.length > 0) {
            const all = [...file.messages, ...newMessages];
            if (newMessages.length > 0 || changed.length > 0) await saveChatFile(card, origin.file, file.header, all);
            merged = mine.length;
            for (const { m, i } of changed) m[SRC_TAG] = { i, h: hashText(m.mes) };
            const places = new Map(all.map((m, i) => [m?.[MSG_ID], i]));
            for (const m of mine) {
                const i = places.get(m[MSG_ID]);
                m[SRC_TAG] = { i, h: hashText(all[i].mes) };
            }
            // Remember what was merged so a second merge only adds newer messages.
            try {
                await saveState({
                    ...st,
                    originAvatar: card.avatar,
                    originName: card.name,
                    originFile: origin.file,
                    originId: origin.id,
                    originDigest: digestOf(all),
                    baseLength: ctx().chat.length,
                    originLength: all.length,
                    mergedAt: Date.now(),
                });
            } catch (err) {
                console.error(LOG, err);
                return toastr.error(t('err_checkpoint'), '', { timeOut: 15000 });
            }
        }
    }

    if (!await openChatOf(origin.index, origin.file)) return toastr.error(t('err_switch'));
    // The group only needs the re-entry note when it can see the 1:1 part (merged) or gets its summary.
    const reentry = (merged || recap) ? makeReentry(scenes, recap) : null;
    if (reentry && !getState()) {
        try {
            await saveState(reentry);
        } catch (err) {
            console.error(LOG, err);
            toastr.warning(t('warn_reentry'));
        }
        refreshAll();
    }
    if (!merge && keepInElephant && recap && await rememberInElephant(peopleIn(scenes), recap)) toastr.success(t('ok_elephant_note'));
    if (moveNotes.length) {
        let moved = 0;
        const here = new Set(elephantNotes().map(hashText));
        for (const note of moveNotes) {
            if (here.has(hashText(note)) || await addElephantNote(note)) moved++;
        }
        toastr[moved ? 'success' : 'warning'](moved ? t('ok_notes_moved', { n: moved }) : t('err_elephant_note'));
    }
    if (changed.length) toastr.success(t('ok_edits', { n: changed.length }));
    if (!merge) toastr.success(t('ok_kept'));
    else if (merged) toastr.success(t('ok_merged', { n: merged }));
    else if (!changed.length) toastr.success(t('ok_nothing'));
}

async function backFromFocusStay(st, recap = '') {
    tagPart(st);
    await saveState(makeReentry(scenesOf(st), recap));
    toastr.success(t('ok_stay'));
}

async function backFromFocusSplit(st, recap = '', keepInElephant = false) {
    const me = currentCharacter();
    if (!me) return;
    const start = startOf(st);
    if (start < 0) return toastr.error(t('err_no_start'));
    const samePlace = placeGuard(st);
    const scenes = scenesOf(st);
    tagPart(st);
    await saveOpenChat();

    const { chat, chatMetadata } = ctx();
    const chatId = ctx().getCurrentChatId();
    if (chat.length <= start) {
        await saveState(null);
        return toastr.success(t('ok_stay'));
    }

    // The archive keeps the full history so it can be continued later, still in 1:1 mode.
    const total = chat.length;
    const meta = copyMetadataFrom(chatMetadata, true);
    meta[MODULE_NAME] = { ...st, archivedFrom: chatId, archivedId: chatMetadata.integrity };
    const archiveName = newFileName(me.name, `1on1 ${st.name}`);
    await saveChatFile(me, archiveName, makeHeader(meta), stripBgMarkers(structuredClone(chat)));

    // The shorter chat is written to the file first; the open chat only changes when that worked.
    const reentry = recap ? makeReentry(scenes, recap) : null;
    const rest = structuredClone(chatMetadata);
    delete rest[MODULE_NAME];
    if (reentry) rest[MODULE_NAME] = reentry;
    try {
        if (!samePlace() || ctx().chat.length !== total) throw new Error('the chat changed');
        await saveChatFile(me, chatId, makeHeader(rest), structuredClone(chat.slice(0, start)));
    } catch (err) {
        console.error(LOG, err);
        return toastr.error(t('err_split_trim', { file: archiveName }), '', {
            timeOut: 30000,
            onclick: () => exclusive(() => openPastSolo({ avatar: me.avatar, file: archiveName, name: st.name })),
        });
    }
    chat.splice(start);
    putState(reentry);
    // Same signal ST sends after deleting messages, so memory/tracker extensions can catch up.
    await ctx().eventSource.emit(events().MESSAGE_DELETED, chat.length);
    await ctx().reloadCurrentChat();
    if (keepInElephant && recap && await rememberInElephant(peopleIn(scenes), recap)) toastr.success(t('ok_elephant_note'));
    toastr.success(t('ok_split', { file: archiveName }));
}

// ---------- settings panel, wand menu, commands ----------

function addMenuItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('solo_switch_menu_item')) return;
    const item = document.createElement('div');
    item.id = 'solo_switch_menu_item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.innerHTML = '<div class="fa-solid fa-user-group extensionsMenuExtensionButton"></div><span></span>';
    // SillyTavern turns Enter on .interactable elements into a click.
    item.addEventListener('click', () => (getState() ? openBackDialog() : openStartDialog()));
    menu.appendChild(item);
    renderMenu();
}

function buildSettingsPanel(open = false) {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) return;
    const old = document.getElementById('solo_switch_settings');
    const detailsOpen = !!old?.querySelector('.ssw-details')?.open;

    const s = getSettings();
    const langOptions = [`<option value="auto">${esc(t('set_lang_auto'))}</option>`]
        .concat(Object.entries(LANG_LABELS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`))
        .join('');
    const toggle = (id, label, hint = '') => `
        <label class="checkbox_label ssw-toggle" for="${id}">
            <input id="${id}" type="checkbox">
            <span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span>
        </label>`;

    const html = `
    <div id="solo_switch_settings" class="extension_settings ssw-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b><i class="fa-solid fa-user-group"></i> ${esc(t('title'))} <span class="ssw-muted">${esc(t('subtitle'))}</span></b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="ssw-section-title">${esc(t('sec_status'))}</div>
                <div id="solo_switch_status" class="ssw-status"></div>
                <div class="ssw-actions">
                    <div id="solo_switch_btn_start" class="menu_button menu_button_icon"><i class="fa-solid fa-arrow-right-arrow-left"></i><span>${esc(t('menu_start'))}</span></div>
                    <div id="solo_switch_btn_notes" class="menu_button menu_button_icon"><i class="fa-solid fa-sliders"></i><span>${esc(t('notes_title'))}</span></div>
                    <div id="solo_switch_btn_back" class="menu_button menu_button_icon"><i class="fa-solid fa-arrow-rotate-left"></i><span>${esc(t('menu_back'))}</span></div>
                </div>

                <div class="ssw-section-title">${esc(t('sec_behavior'))}</div>
                <div class="ssw-field">
                    <label for="solo_switch_language">${esc(t('set_language'))}</label>
                    <select id="solo_switch_language" class="text_pole">${langOptions}</select>
                </div>
                ${toggle('solo_switch_copy_meta', t('set_copy_meta'), t('set_copy_meta_hint'))}
                ${toggle('solo_switch_avatars', t('set_avatar'), t('set_avatar_hint'))}
                ${toggle('solo_switch_bridge', t('set_bridge'))}
                ${toggle('solo_switch_reentry', t('set_reentry'), t('set_reentry_hint'))}
                ${toggle('solo_switch_intrusion', t('set_intrusion'), t('set_intrusion_hint'))}
                ${toggle('solo_switch_elephant', t('set_elephant'), t('set_elephant_hint'))}
                <small id="solo_switch_elephant_state" class="ssw-muted ssw-elephant-state"></small>
                ${toggle('solo_switch_chip_toggle', t('set_chip'))}

                <details class="ssw-details">
                    <summary>${esc(t('sec_prompts'))}</summary>
                    <div class="ssw-field ssw-field-row">
                        <label for="solo_switch_depth">${esc(t('set_depth'))}<small>${esc(t('set_depth_hint'))}</small></label>
                        <input id="solo_switch_depth" class="text_pole" type="number" min="0" max="100" step="1">
                    </div>
                    <div class="ssw-field ssw-field-row">
                        <label for="solo_switch_profile_depth">${esc(t('set_profile_depth'))}<small>${esc(t('set_profile_depth_hint'))}</small></label>
                        <input id="solo_switch_profile_depth" class="text_pole" type="number" min="0" max="100" step="1">
                    </div>
                    <div class="ssw-field ssw-field-row">
                        <label for="solo_switch_reentry_count">${esc(t('set_reentry_count'))}<small>${esc(t('set_reentry_count_hint'))}</small></label>
                        <input id="solo_switch_reentry_count" class="text_pole" type="number" min="1" max="20" step="1">
                    </div>
                    <div class="ssw-field">
                        <label for="solo_switch_focus_prompt">${esc(t('set_focus_prompt'))}</label>
                        <textarea id="solo_switch_focus_prompt" class="text_pole" rows="6"></textarea>
                    </div>
                    <div class="ssw-field">
                        <label for="solo_switch_bridge_prompt">${esc(t('set_bridge_prompt'))}</label>
                        <textarea id="solo_switch_bridge_prompt" class="text_pole" rows="4"></textarea>
                    </div>
                    <div class="ssw-field">
                        <label for="solo_switch_reentry_prompt">${esc(t('set_reentry_prompt'))}</label>
                        <textarea id="solo_switch_reentry_prompt" class="text_pole" rows="4"></textarea>
                    </div>
                    <small class="ssw-muted">${esc(t('set_placeholders'))}</small>
                    <div class="ssw-actions"><div id="solo_switch_reset" class="menu_button menu_button_icon"><i class="fa-solid fa-rotate"></i><span>${esc(t('set_reset'))}</span></div></div>
                </details>
            </div>
        </div>
    </div>`;
    // Rebuilt in place (language change), so the panel does not jump to the end of the list.
    if (old) old.outerHTML = html;
    else container.insertAdjacentHTML('beforeend', html);

    const el = (id) => document.getElementById(id);
    const save = () => { ctx().saveSettingsDebounced(); applyPrompt(); };

    el('solo_switch_language').value = STRINGS[s.language] ? s.language : 'auto';
    el('solo_switch_copy_meta').checked = !!s.copyMetadata;
    el('solo_switch_avatars').checked = !!s.keepAvatars;
    el('solo_switch_bridge').checked = !!s.bridgeNote;
    el('solo_switch_reentry').checked = !!s.reentryNote;
    el('solo_switch_intrusion').checked = !!s.detectIntrusion;
    el('solo_switch_elephant').checked = !!s.elephantLink;
    el('solo_switch_chip_toggle').checked = !!s.showChip;
    el('solo_switch_depth').value = String(s.depth);
    el('solo_switch_profile_depth').value = String(s.profileDepth);
    el('solo_switch_reentry_count').value = String(s.reentryCount);
    el('solo_switch_focus_prompt').value = s.focusPrompt;
    el('solo_switch_bridge_prompt').value = s.bridgePrompt;
    el('solo_switch_reentry_prompt').value = s.reentryPrompt;

    el('solo_switch_btn_start').addEventListener('click', () => openStartDialog());
    el('solo_switch_btn_notes').addEventListener('click', () => openNotesDialog());
    el('solo_switch_btn_back').addEventListener('click', () => openBackDialog());
    el('solo_switch_language').addEventListener('change', (e) => {
        s.language = e.target.value;
        ctx().saveSettingsDebounced();
        buildSettingsPanel(true);
        refreshAll();
    });
    el('solo_switch_copy_meta').addEventListener('change', (e) => { s.copyMetadata = e.target.checked; save(); });
    el('solo_switch_avatars').addEventListener('change', (e) => { s.keepAvatars = e.target.checked; save(); });
    el('solo_switch_bridge').addEventListener('change', (e) => { s.bridgeNote = e.target.checked; save(); });
    el('solo_switch_reentry').addEventListener('change', (e) => { s.reentryNote = e.target.checked; save(); renderStatus(); });
    el('solo_switch_intrusion').addEventListener('change', (e) => {
        s.detectIntrusion = e.target.checked;
        if (!s.detectIntrusion) intrusion = null;
        save();
        renderChip();
    });
    el('solo_switch_elephant').addEventListener('change', (e) => {
        s.elephantLink = e.target.checked;
        save();
        applyPrompt();
        renderElephantState();
    });
    el('solo_switch_chip_toggle').addEventListener('change', (e) => { s.showChip = e.target.checked; save(); renderChip(); });
    el('solo_switch_depth').addEventListener('change', (e) => {
        s.depth = Math.min(100, Math.max(0, parseInt(e.target.value, 10) || 0));
        e.target.value = String(s.depth);
        save();
        renderElephantState();
    });
    el('solo_switch_profile_depth').addEventListener('change', (e) => {
        s.profileDepth = Math.min(100, Math.max(0, parseInt(e.target.value, 10) || 0));
        e.target.value = String(s.profileDepth);
        save();
    });
    el('solo_switch_reentry_count').addEventListener('change', (e) => {
        s.reentryCount = Math.min(20, Math.max(1, parseInt(e.target.value, 10) || 1));
        e.target.value = String(s.reentryCount);
        save();
    });
    el('solo_switch_focus_prompt').addEventListener('input', (e) => { s.focusPrompt = e.target.value; save(); });
    el('solo_switch_bridge_prompt').addEventListener('input', (e) => { s.bridgePrompt = e.target.value; save(); });
    el('solo_switch_reentry_prompt').addEventListener('input', (e) => { s.reentryPrompt = e.target.value; save(); });
    const promptDefaults = {
        depth: defaultSettings.depth,
        profileDepth: defaultSettings.profileDepth,
        reentryCount: defaultSettings.reentryCount,
        focusPrompt: DEFAULT_FOCUS_PROMPT,
        bridgePrompt: DEFAULT_BRIDGE_PROMPT,
        reentryPrompt: DEFAULT_REENTRY_PROMPT,
    };
    const setPrompts = (values) => {
        Object.assign(s, values);
        el('solo_switch_depth').value = String(s.depth);
        el('solo_switch_profile_depth').value = String(s.profileDepth);
        el('solo_switch_reentry_count').value = String(s.reentryCount);
        el('solo_switch_focus_prompt').value = s.focusPrompt;
        el('solo_switch_bridge_prompt').value = s.bridgePrompt;
        el('solo_switch_reentry_prompt').value = s.reentryPrompt;
        save();
        renderElephantState();
    };
    el('solo_switch_reset').addEventListener('click', async () => {
        const keys = Object.keys(promptDefaults);
        if (keys.every(k => s[k] === promptDefaults[k])) return toastr.info(t('reset_same'));
        if (!await ctx().Popup.show.confirm(t('set_reset'), t('confirm_reset'))) return;
        const before = Object.fromEntries(keys.map(k => [k, s[k]]));
        setPrompts(promptDefaults);
        toastr.success(t('ok_reset'), '', {
            timeOut: 15000,
            onclick: () => {
                setPrompts(before);
                toastr.info(t('ok_reset_undo'));
            },
        });
    });

    if (open) {
        const drawer = el('solo_switch_settings');
        drawer.querySelector('.ssw-details').open = detailsOpen;
        drawer.querySelector('.inline-drawer-content').style.display = 'block';
        drawer.querySelector('.inline-drawer-icon')?.classList.replace('down', 'up');
        drawer.querySelector('.inline-drawer-icon')?.classList.replace('fa-circle-chevron-down', 'fa-circle-chevron-up');
    }
    renderStatus();
}

function registerCommands() {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, SlashCommandEnumValue, ARGUMENT_TYPE } = ctx();
    if (!SlashCommandParser?.addCommandObject || !SlashCommand?.fromProps) return;
    const taken = (name) => Object.hasOwn(SlashCommandParser.commands ?? {}, name);

    if (!taken('solo')) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'solo',
            callback: async (_args, value) => {
                const name = String(value ?? '').trim();
                if (name && !busy && getState()?.mode === 'focus') {
                    await exclusive(() => switchFocus(name));
                } else if (name && !preflightStart()) {
                    await exclusive(() => startFocusMode(name, ''));
                } else {
                    await openStartDialog();
                }
                return '';
            },
            returns: 'nothing',
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: 'character name for one-character mode (optional; opens the dialog when empty)',
                    typeList: ARGUMENT_TYPE.STRING,
                    isRequired: false,
                    // Suggests the names used before with the open card; any other name still works.
                    enumProvider: typeof SlashCommandEnumValue === 'function' ? () => {
                        const me = currentCharacter();
                        const names = me ? getSettings().knownNames[me.avatar] : null;
                        return Array.isArray(names) ? names.map(n => new SlashCommandEnumValue(n)) : [];
                    } : undefined,
                    forceEnum: false,
                }),
            ],
            helpString: '<div>Solo Switch: switch to a 1:1 chat. <code>/solo</code> opens the dialog, <code>/solo Arin</code> starts one-character mode with Arin, or changes to Arin when that mode is already on.</div>',
        }));
    }

    if (!taken('solo-notes')) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'solo-notes',
            callback: async () => {
                await openNotesDialog();
                return '';
            },
            returns: 'nothing',
            helpString: '<div>Solo Switch: open the 1:1 notes (character notes, memory, a guest who joins for a while, switching to another character).</div>',
        }));
    }

    if (!taken('solo-back')) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'solo-back',
            callback: async () => {
                await openBackDialog();
                return '';
            },
            returns: 'nothing',
            helpString: '<div>Solo Switch: go back from a 1:1 chat to the multi-character bot (asks what to do with the 1:1 messages).</div>',
        }));
    }
}

// ---------- init ----------

function onCharacterRenamed(oldAvatar, newAvatar) {
    if (!oldAvatar || !newAvatar || oldAvatar === newAvatar) return;
    const s = getSettings();
    if (s.knownNames[oldAvatar]) {
        s.knownNames[newAvatar] = s.knownNames[oldAvatar];
        delete s.knownNames[oldAvatar];
    }
    if (s.soloCards[oldAvatar]) {
        s.soloCards[newAvatar] = s.soloCards[oldAvatar];
        delete s.soloCards[oldAvatar];
    }
    addAlias(s.avatarAliases, oldAvatar, newAvatar);
    // Renames of its chat files are noted under the card's file name.
    for (const [key, file] of Object.entries(s.chatAliases)) {
        if (!key.startsWith(`${oldAvatar}\n`)) continue;
        delete s.chatAliases[key];
        s.chatAliases[newAvatar + key.slice(oldAvatar.length)] = file;
    }
    trimAliases(s.avatarAliases);
    ctx().saveSettingsDebounced();
}

/** Notes a rename; older names then lead straight to the newest one. The prefix keeps chats of different cards apart. */
function addAlias(map, from, to, prefix = '') {
    for (const key of Object.keys(map)) if (map[key] === from && key.startsWith(prefix)) map[key] = to;
    delete map[prefix + from]; // noted again below, as the newest
    map[prefix + from] = to;
    delete map[prefix + to];
}

function trimAliases(map) {
    const keys = Object.keys(map);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ALIASES))) delete map[key];
}

/** Remembers renamed chat files, so going back still finds a renamed multi-bot chat (ST 1.18+). */
function onChatRenamed(data) {
    if (!data || data.groupId || !data.avatarId) return;
    const strip = (name) => String(name ?? '').replace(/\.jsonl$/i, '');
    const oldFile = strip(data.oldFileName);
    const newFile = strip(data.newFileName).trim();
    if (!oldFile || !newFile || oldFile === newFile) return;
    const s = getSettings();
    addAlias(s.chatAliases, oldFile, newFile, chatAliasKey(data.avatarId, ''));
    trimAliases(s.chatAliases);
    ctx().saveSettingsDebounced();
}

/** ST rewrites the renamed card's past chats; keep our references to that card correct. */
function onRenamedInPastChat(chatData, oldAvatar, newAvatar) {
    if (!Array.isArray(chatData)) return;
    // ST just renamed every AI message here; give moved messages their own author back.
    for (const m of chatData) {
        const original = m?.extra?.[NAME_TAG];
        if (typeof original === 'string' && original && !m.is_user && !m.is_system) m.name = original;
    }
    const meta = chatData[0]?.chat_metadata?.[MODULE_NAME];
    if (!meta || meta.mode !== 'card') return;
    const renamed = ctx().characters.find(ch => ch?.avatar === newAvatar);
    if (meta.soloAvatar === oldAvatar) {
        meta.soloAvatar = newAvatar;
        if (renamed) meta.soloName = renamed.name;
    }
}

(function init() {
    if (globalThis[LOADED_FLAG]) return;
    globalThis[LOADED_FLAG] = true;

    const { eventSource } = ctx();
    const ev = events();
    getSettings();

    const on = (name, fn) => {
        if (!name) return;
        eventSource.on(name, (...args) => {
            try { return fn(...args); } catch (err) { console.warn(LOG, err); }
        });
    };

    on(ev.APP_READY, () => {
        addMenuItem();
        buildSettingsPanel();
        registerCommands();
        refreshAll();
    });
    on(ev.CHAT_CHANGED, () => {
        intrusion = null;
        countingReply = false;
        refreshAll();
        fixStaleAvatars();
    });
    // The prompt is rebuilt for every generation, before SillyTavern assembles it.
    const onGeneration = (type, _options, dryRun) => {
        currentGenType = type || 'normal';
        // A quiet request another extension makes in the middle of a reply must not cancel the count.
        if (!dryRun && REPLY_GEN_TYPES.has(currentGenType)) countingReply = true;
        applyPrompt();
    };
    const onGenerationDone = () => {
        if (currentGenType !== 'quiet') countingReply = false;
        currentGenType = null;
        applyPrompt();
    };
    // A reply that actually arrived (not an error or a stop) uses up one re-entry turn.
    const onMessageReceived = (mesId) => {
        if (countingReply) {
            countingReply = false;
            consumeReentry();
        }
        checkIntrusion(mesId);
    };
    on(ev.GENERATION_STARTED, onGeneration);
    on(ev.GENERATION_AFTER_COMMANDS, onGeneration);
    on(ev.GENERATION_ENDED, onGenerationDone);
    on(ev.GENERATION_STOPPED, onGenerationDone);
    on(ev.MESSAGE_RECEIVED, onMessageReceived);
    on(ev.MESSAGE_SENT, clearIntrusion);
    on(ev.MESSAGE_SWIPED, recheckIntrusion);
    on(ev.MESSAGE_UPDATED, recheckIntrusion);
    for (const name of [ev.USER_MESSAGE_RENDERED, ev.CHARACTER_MESSAGE_RENDERED, ev.MORE_MESSAGES_LOADED, ev.MESSAGE_DELETED]) on(name, markPartsSoon);
    on(ev.MESSAGE_DELETED, () => {
        onMessagesDeleted();
        recheckIntrusion();
    });
    on(ev.CHAT_RENAMED, onChatRenamed);
    on(ev.CHARACTER_RENAMED, onCharacterRenamed);
    on(ev.CHARACTER_RENAMED_IN_PAST_CHAT, onRenamedInPastChat);
    // 코끼리를 생각하지마 says when its memory changed (v2.7.9+); the lines built from it follow.
    on(ELEPHANT_CHANGED, () => {
        applyPrompt();
        renderElephantState();
    });
    console.log(LOG, 'loaded');
})();
