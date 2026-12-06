import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
function allJS(folder) {
  let paths = [];
  for (const e of readdirSync(folder, { withFileTypes: true })) {
    const p = `${folder}/${e.name}`;
    if (e.isDirectory()) paths.push(...allJS(p));
    else if (p.endsWith('.js')) paths.push(p);
  }
  return paths;
}
test('every relative JavaScript source import resolves to a real file', () => {
  const paths = [...allJS('src'), ...allJS('scripts')];
  for (const p of paths) {
    const src = readFileSync(p, 'utf8');
    for (const m of src.matchAll(/(?:from\s*|import\s*)['"](\.\.?\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(p), m[1]);
      assert.ok(existsSync(target), `Broken import ${m[1]} from ${p}`);
    }
  }
});
