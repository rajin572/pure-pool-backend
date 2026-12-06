// Dependency-free PDF writer for invoices, quotes and contracts (A4, Helvetica, WinAnsi).
// Supports headings, plain lines and two-column rows; long documents continue on new pages.

const WIN_ANSI = { '€': 0x80, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '–': 0x96, '—': 0x97 };

function encode(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const code = WIN_ANSI[ch] ?? ch.charCodeAt(0);
    const byte = code <= 0xff ? code : 0x3f; // '?'
    const c = String.fromCharCode(byte);
    out += c === '(' || c === ')' || c === '\\' ? '\\' + c : c;
  }
  return out;
}

const wrap = (text, max) => {
  const words = String(text ?? '').split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    if ((line + ' ' + word).trim().length > max) {
      if (line) lines.push(line);
      line = word;
    } else line = (line + ' ' + word).trim();
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
};

export function buildPdf(blocks, { title = 'Document' } = {}) {
  const pages = [];
  let ops = [];
  let y = 800;
  const newPage = () => {
    if (ops.length) pages.push(ops.join('\n'));
    ops = [];
    y = 800;
  };
  const text = (x, size, value, bold = false) =>
    ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y} Td (${encode(value)}) Tj ET`);
  const ensure = (h) => {
    if (y - h < 50) newPage();
  };
  for (const block of blocks) {
    if (block.type === 'title') {
      ensure(30);
      text(50, 20, block.text, true);
      y -= 30;
    } else if (block.type === 'heading') {
      ensure(24);
      y -= 6;
      text(50, 12, block.text, true);
      y -= 18;
    } else if (block.type === 'row') {
      ensure(16);
      text(50, 10, block.left, block.bold);
      text(380, 10, block.right ?? '', block.bold);
      y -= 15;
    } else if (block.type === 'spacer') {
      y -= block.height || 10;
    } else {
      for (const line of wrap(block.text, 95)) {
        ensure(15);
        text(50, 10, line, block.bold);
        y -= 14;
      }
    }
  }
  newPage();

  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  const kids = [];
  pages.forEach((content, index) => {
    const pageId = 5 + index * 2;
    const contentId = pageId + 1;
    kids.push(`${pageId} 0 R`);
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] =
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });
  objects[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  const infoId = objects.length;
  objects[infoId] = `<< /Title (${encode(title)}) /Producer (Pure Pool) >>`;

  let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(body, 'latin1');
    body += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++)
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

export const eur = (value, currency = 'EUR') =>
  `${currency === 'EUR' ? '€' : currency + ' '}${Number(value || 0).toFixed(2)}`;
export const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : '—');
