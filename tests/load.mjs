// Loads index.js without SillyTavern: stubs the few globals it touches on start and exports its inner functions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export const context = {
    extensionSettings: {},
    chatMetadata: {},
    chat: [],
    characters: [],
    groups: [],
    name1: 'User',
    eventTypes: {},
    eventSource: { on() {}, emit() {} },
    getCurrentLocale: () => 'ko-kr',
    getThumbnailUrl: (type, file) => `/thumbnail?type=${type}&file=${encodeURIComponent(file)}`,
    getCurrentChatId: () => 'chat',
    saveSettingsDebounced() {},
};

export async function load(names) {
    globalThis.SillyTavern = { getContext: () => context };
    globalThis.document ??= { addEventListener() {}, querySelectorAll: () => [], getElementById: () => null, querySelector: () => null };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-switch-'));
    try {
        fs.copyFileSync(path.join(root, 'i18n.js'), path.join(dir, 'i18n.mjs'));
        const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8').replace('./i18n.js', './i18n.mjs');
        const file = path.join(dir, 'index.mjs');
        fs.writeFileSync(file, `${source}\nexport { ${names.join(', ')} };\n`);
        return await import(pathToFileURL(file).href);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
