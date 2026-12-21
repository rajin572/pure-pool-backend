import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPdf, printAmount } from '../src/utils/pdf.js';
import { serviceTermsPage } from '../src/services/shared/service-terms.js';

const pagesOf = (file) => Number(/\/Count (\d+)/.exec(file.toString('latin1'))[1]);

test('PDF offsets are exact and every page carries the logo', () => {
  const file = buildPdf([{ type: 'title', text: 'Presupuesto QT-1' }, { text: 'a' }], {
    title: 'Presupuesto',
    reference: 'QT-1',
  });
  const raw = file.toString('latin1');
  const start = Number(/startxref\n(\d+)/.exec(raw)[1]);
  assert.equal(raw.slice(start, start + 4), 'xref');
  const offsets = [...raw.slice(start).matchAll(/^(\d{10}) 00000 n /gm)].map((m) => Number(m[1]));
  offsets.forEach((offset, i) =>
    assert.equal(raw.slice(offset, offset + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`),
  );
  assert.match(raw, /\/Logo Do/);
});

test('bullets, accents, ticks and the euro sign are printable', () => {
  const raw = buildPdf([{ text: '• Señal ✓ 5 €' }]).toString('latin1');
  assert.ok(raw.includes('(\x95 Se\xf1al \x95 5 \x80) Tj'));
  assert.equal(printAmount(2725.22), '2725,22 €');
});

test('long tables continue on new pages and the terms take one page', () => {
  const columns = [{ label: 'Concepto', width: 515 }];
  const rows = Array.from({ length: 120 }, (_, i) => [`Linea ${i}`]);
  assert.ok(pagesOf(buildPdf([{ type: 'table', columns, rows }])) >= 3);
  const quote = [
    { type: 'title', text: 'Presupuesto' },
    ...serviceTermsPage({ name: 'Pro', visitsPerYear: 52 }),
  ];
  assert.equal(pagesOf(buildPdf(quote)), 2);
});
