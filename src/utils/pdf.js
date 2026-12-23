// Dependency-free PDF writer for quotes, invoices, contracts and service reports (A4, Helvetica,
// WinAnsi). Every page carries the company letterhead: logo, document number and website.
import { readFileSync } from 'node:fs';
import { REGULAR, BOLD } from './pdf-metrics.js';

const LOGO = readFileSync(new URL('../assets/logo.jpg', import.meta.url));
const LOGO_PX = { width: 480, height: 379 };

const LEFT = 40;
const RIGHT = 555;
const TOP = 724; // first line under the letterhead
const BOTTOM = 60;
const NAVY = '0.043 0.184 0.341';
const BLUE = '0.043 0.353 0.588';
const BAND = '0.902 0.957 1';

// WinAnsi (cp1252) codes 0x80 to 0x9f; everything else up to 0xff matches Unicode.
const WIN_ANSI = Object.fromEntries(
  [...'€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ'].map((ch, i) => [ch, 0x80 + i]),
);
delete WIN_ANSI['\0'];
const SUBSTITUTES = { '✓': '•', '✔': '•', '→': '->', '≥': '>=', '≤': '<=', '−': '-' };

const toBytes = (text) => {
  const codes = [];
  for (const raw of String(text ?? '').normalize('NFC'))
    for (const ch of SUBSTITUTES[raw] ?? raw) {
      const code = WIN_ANSI[ch] ?? ch.codePointAt(0);
      codes.push(code < 32 ? 32 : code <= 0xff ? code : 0x3f); // '?'
    }
  return codes;
};
const encode = (text) =>
  toBytes(text)
    .map((code) => String.fromCharCode(code))
    .join('')
    .replace(/[\\()]/g, '\\$&');
const widthOf = (text, size, bold) =>
  (toBytes(text).reduce((sum, code) => sum + ((bold ? BOLD : REGULAR)[code - 32] || 0), 0) * size) /
  1000;

const wrap = (text, size, max, bold = false) => {
  const lines = [];
  for (const paragraph of String(text ?? '').split('\n')) {
    let line = '';
    for (let word of paragraph.split(/\s+/)) {
      if (line && widthOf(`${line} ${word}`, size, bold) > max) {
        lines.push(line);
        line = '';
      }
      // A single word wider than the column (long email, reference) is cut to fit.
      while (widthOf(word, size, bold) > max && word.length > 1) {
        let n = word.length - 1;
        while (n > 1 && widthOf(word.slice(0, n), size, bold) > max) n--;
        lines.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = line ? `${line} ${word}` : word;
    }
    lines.push(line);
  }
  return lines;
};

/*
 * Blocks:
 *   { type: 'title' | 'subtitle' | 'heading', text }     { text, bold? }     { type: 'spacer', height? }
 *   { type: 'row', left, right, bold? }                  label and value on one line
 *   { type: 'parties', left: { title, lines }, right }   issuer and customer side by side
 *   { type: 'table', columns: [{ label, width, align? }], rows: [[cell]] }
 *   { type: 'totals', rows: [{ label, value, bold? }] }  right aligned
 *   { type: 'columns', left: [block], right: [block] }   two text columns, on one page
 *   { type: 'boxes', labels: [string] }                  empty boxes to sign
 *   { type: 'page' }                                     start a new page
 */
export function buildPdf(blocks, { title = 'Document', reference = '', website = '' } = {}) {
  const pages = [];
  let ops;
  let y;
  const at = (x, baseline, size, value, { bold = false, color = NAVY, align = 'left' } = {}) => {
    const from = align === 'right' ? x - widthOf(value, size, bold) : x;
    ops.push(
      `BT ${color} rg /${bold ? 'F2' : 'F1'} ${size} Tf ${from.toFixed(2)} ${baseline.toFixed(2)} Td (${encode(value)}) Tj ET`,
    );
  };
  const band = (height) =>
    ops.push(`${BAND} rg ${LEFT} ${(y - height + 11).toFixed(2)} ${RIGHT - LEFT} ${height} re f`);
  const newPage = () => {
    ops = [`q 62 0 0 49 ${LEFT} 752 cm /Logo Do Q`];
    pages.push(ops);
    y = TOP;
    if (reference) at(RIGHT, 782, 11, reference, { bold: true, color: BLUE, align: 'right' });
  };
  const ensure = (height) => {
    if (y - height < BOTTOM) newPage();
  };
  const paragraph = (x, width, size, leading, value, options = {}) => {
    for (const line of wrap(value, size, width, options.bold)) {
      at(x, y, size, line, options);
      y -= leading;
    }
  };

  const draw = {
    title: ({ text }) => {
      ensure(40);
      for (const line of wrap(text, 21, RIGHT - LEFT, true)) {
        at(LEFT, y - 8, 21, line, { bold: true });
        y -= 25;
      }
      y -= 2;
    },
    subtitle: ({ text }) => {
      ensure(16);
      paragraph(LEFT, RIGHT - LEFT, 10, 14, text);
      y -= 5;
    },
    heading: ({ text }) => {
      ensure(40);
      y -= 8;
      at(LEFT, y, 11, text, { bold: true });
      y -= 17;
    },
    row: ({ left, right, bold }) => {
      const lines = wrap(left, 9.5, 330, bold);
      const values = wrap(right ?? '', 9.5, 170, bold);
      const count = Math.max(lines.length, values.length);
      ensure(count * 13 + 2);
      for (let i = 0; i < count; i++) {
        if (lines[i]) at(LEFT + 5, y, 9.5, lines[i], { bold });
        if (values[i]) at(RIGHT - 5, y, 9.5, values[i], { bold, align: 'right' });
        y -= 13;
      }
      y -= 2;
    },
    spacer: ({ height }) => {
      y -= height || 10;
    },
    page: newPage,
    parties: ({ left, right }) => {
      const half = 245;
      const sides = [left, right].map((side) =>
        side.lines.filter(Boolean).flatMap((line) => wrap(line, 9.5, half)),
      );
      const count = Math.max(sides[0].length, sides[1].length);
      ensure(22 + count * 16);
      band(16);
      at(LEFT + 5, y, 9.5, left.title, { bold: true });
      at(LEFT + 262, y, 9.5, right.title, { bold: true });
      y -= 18;
      for (let i = 0; i < count; i++) {
        if (sides[0][i]) at(LEFT + 5, y, 9.5, sides[0][i]);
        if (sides[1][i]) at(LEFT + 262, y, 9.5, sides[1][i]);
        y -= 16;
      }
      y -= 8;
    },
    table: ({ columns, rows }) => {
      let x = LEFT;
      const cols = columns.map((c) => {
        const col = { ...c, x, inner: c.width - 10 };
        x += c.width;
        return col;
      });
      const cell = (col, value, options) =>
        at(col.align === 'right' ? col.x + col.width - 5 : col.x + 5, y, 9.5, value, {
          ...options,
          align: col.align,
        });
      const head = () => {
        band(16);
        for (const col of cols) cell(col, col.label, { bold: true });
        y -= 18;
      };
      ensure(40);
      head();
      for (const row of rows) {
        const cells = row.map((value, i) => wrap(value, 9.5, cols[i].inner));
        const count = Math.max(...cells.map((c) => c.length));
        if (y - count * 12 < BOTTOM) {
          newPage();
          head();
        }
        for (let i = 0; i < count; i++) {
          cells.forEach((lines, c) => lines[i] && cell(cols[c], lines[i]));
          y -= 12;
        }
        y -= 5;
      }
      y -= 4;
    },
    totals: ({ rows }) => {
      ensure(rows.length * 17 + 4);
      y -= 4;
      for (const { label, value, bold } of rows) {
        at(RIGHT, y, 11, `${label}: ${value}`, { bold, align: 'right' });
        y -= 17;
      }
    },
    columns: ({ left, right }) => {
      const top = y;
      let lowest = y;
      [left, right].forEach((side, i) => {
        y = top;
        const x = LEFT + i * 266;
        for (const block of side) {
          if (block.type === 'heading') {
            y -= 3;
            at(x, y, 10, block.text, { bold: true, color: BLUE });
            y -= 14;
          } else if (block.type === 'spacer') y -= block.height || 10;
          else {
            paragraph(x, 249, 9, 11.5, block.text, { bold: block.bold });
            if (!block.tight) y -= 3;
          }
        }
        lowest = Math.min(lowest, y);
      });
      y = lowest;
    },
    boxes: ({ labels }) => {
      const gap = 8;
      const width = (RIGHT - LEFT - gap * (labels.length - 1)) / labels.length;
      ensure(48);
      y -= 34;
      labels.forEach((label, i) => {
        const x = LEFT + i * (width + gap);
        ops.push(`${BLUE} RG 0.7 w ${x.toFixed(2)} ${y.toFixed(2)} ${width.toFixed(2)} 34 re S`);
        at(x + 5, y + 21, 9, label);
      });
      y -= 14;
    },
  };

  newPage();
  for (const block of blocks) {
    if (block.type) draw[block.type](block);
    else
      for (const line of wrap(block.text, 9.5, RIGHT - LEFT - 5, block.bold)) {
        ensure(14);
        at(LEFT + 5, y, 9.5, line, { bold: block.bold });
        y -= 14;
      }
  }
  pages.forEach((page, i) => {
    ops = page;
    if (website) at(RIGHT, 32, 9, website, { color: BLUE, align: 'right' });
    if (pages.length > 1) at(LEFT, 32, 9, `${i + 1} / ${pages.length}`, { color: BLUE });
  });

  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objects[5] =
    `<< /Type /XObject /Subtype /Image /Width ${LOGO_PX.width} /Height ${LOGO_PX.height} ` +
    `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${LOGO.length} >>\n` +
    `stream\n${LOGO.toString('latin1')}\nendstream`;
  const kids = [];
  pages.forEach((page, index) => {
    const content = page.join('\n');
    const pageId = 6 + index * 2;
    const contentId = pageId + 1;
    kids.push(`${pageId} 0 R`);
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Logo 5 0 R >> >> ` +
      `/Contents ${contentId} 0 R >>`;
    objects[contentId] =
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });
  objects[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  const infoId = objects.length;
  objects[infoId] = `<< /Title (${encode(title)}) /Producer (Pure Pool) >>`;

  let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = body.length; // every character is one latin1 byte
    body += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++)
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

export const eur = (value, currency = 'EUR') =>
  `${currency === 'EUR' ? '€' : currency + ' '}${Number(value || 0).toFixed(2)}`;
// Amount as printed on the documents: 2725,22 €
export const printAmount = (value, currency = 'EUR') =>
  `${Number(value || 0)
    .toFixed(2)
    .replace('.', ',')} ${currency === 'EUR' ? '€' : currency}`;
export const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : '—');
