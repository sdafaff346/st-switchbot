// i18n.js is an ES module without a package.json, so it is loaded as text.
import fs from 'node:fs';

const code = fs.readFileSync(new URL('../i18n.js', import.meta.url), 'utf8');
export const { STRINGS } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
