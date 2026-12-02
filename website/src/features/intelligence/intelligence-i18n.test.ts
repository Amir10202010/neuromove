// Every English key used by the movement-intelligence screens has a Russian translation; child-facing feedback is
// complete in all three languages.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CODE_EN, FEEDBACK } from './common';
import { RU } from './i18n';

const dir = join(__dirname);

function usedKeys(): Set<string> {
  const keys = new Set<string>();
  for (const f of readdirSync(dir).filter((x) => /\.tsx?$/.test(x) && !x.includes('.test.'))) {
    const s = readFileSync(join(dir, f), 'utf8');
    for (const m of s.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) keys.add((m[1] as string).replace(/\\'/g, "'"));
    for (const m of s.matchAll(/\bcode\(\s*'((?:[^'\\]|\\.)*)'/g)) if (!(m[1] as string).includes('.')) keys.add(m[1] as string);
  }
  for (const v of Object.values(CODE_EN)) keys.add(v);
  return keys;
}

describe('intelligence i18n', () => {
  it('Russian covers every key', () => {
    const missing = [...usedKeys()].filter((k) => !(k in RU));
    expect(missing).toEqual([]);
  });
  it('child feedback is complete in kk / ru / en', () => {
    for (const v of Object.values(FEEDBACK)) for (const l of ['kk', 'ru', 'en'] as const) expect(v[l].length).toBeGreaterThan(2);
  });
});
