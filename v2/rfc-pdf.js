/**
 * Reads a Change Order Request / RFC form that a PM filled out as a PDF and suggests values for
 * the app's "New Change Order Request" form. Nothing is saved here — the user reviews and
 * corrects the suggestions before anything is created.
 *
 * Two sources are combined (read with pdf.js):
 *   1. Fillable-form fields (AcroForm) — keyed by the field's name.
 *   2. The page text — "Label: value" lines, plus a label followed by its value on the next
 *      line(s), which is how most exported/printed forms come out.
 * Labels are matched loosely (see LABELS) so a slightly different template still works.
 */
let _pdfjs = null;
const pdfjs = () => _pdfjs || (_pdfjs = require('pdfjs-dist/legacy/build/pdf.js'));

const LABELS = {
  requested_by:[/^(pm|project\s*manager|project\s*mgr|requested\s*by|submitted\s*by|prepared\s*by|originator)\b/i],
  job_number:  [/^job\s*(#|no\b\.?|num(ber)?\b)/i, /^project\s*(#|no\b\.?|num(ber)?\b)/i, /^job\s*id\b/i],
  project:     [/^(project|job)\s*name\b/i, /^project\b/i, /^job\b/i],
  co_number:   [/^(rfc|cor|co|pco|cco|change\s*order(\s*request)?)\s*(#|no\b\.?|num(ber)?\b)/i, /^(rfc|cor)\b/i],
  description: [/^(description(\s*of\s*(work|change))?|scope(\s*of\s*(work|change))?|work\s*description|subject|re)\b/i, /^reason(\s*for\s*change)?\b/i],
  due_date:    [/^(due(\s*date)?|needed\s*by|required\s*by|response\s*(needed|due|date)|pricing\s*due|quote\s*due)\b/i],
  request_date:[/^(date(\s*(of\s*request|submitted|requested))?)\b/i],
  amount:      [/^(estimated?\s*(cost|amount|value|price)|amount|total|budget|not[-\s]*to[-\s]*exceed|nte)\b/i],
  customer:    [/^(customer|client|gc|general\s*contractor|owner)\b/i],
  notes:       [/^(notes?|comments?|additional\s*(info|information|notes)|remarks?)\b/i],
};

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function labelFor(label) {
  // field names often come through as Job_Number / jobNumber — read those as words
  const l = norm(String(label).replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')).replace(/[:*]+$/, '').trim();
  for (const [key, res] of Object.entries(LABELS)) if (res.some(re => re.test(l))) return key;
  return null;
}

const LABEL_LINE = /^([A-Za-z#.\/() &-]{2,45}?)\s*:/;

// "Label: value" and "Label" / value-on-next-line pairs out of the page text.
function pairsFromText(text) {
  const lines = String(text || '').split(/\r?\n/).map(norm).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^([A-Za-z#.\/() &-]{2,45}?)\s*:\s*(.*)$/);
    if (m && labelFor(m[1])) {
      let value = m[2];
      const key = labelFor(m[1]);
      // a label with nothing after it, or a free-text answer, continues on the following lines
      if (!value || key === 'description' || key === 'notes') {
        let j = i + 1;
        while (j < lines.length && !LABEL_LINE.test(lines[j]) && !labelFor(lines[j]) && value.length < 600) { value = (value + ' ' + lines[j]).trim(); j++; }
      }
      out.push([m[1], norm(value)]);
    } else if (labelFor(line) && line.length < 45 && lines[i + 1] && !labelFor(lines[i + 1])) {
      out.push([line, lines[i + 1]]);
    }
  }
  return out;
}

// Page text (grouped into lines by position) and fillable-form field values, from pdf.js.
async function readPdf(buffer) {
  const doc = await pdfjs().getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, disableFontFace: true, verbosity: 0 }).promise;
  const lines = [], fields = [];
  const pages = Math.min(doc.numPages, 10);
  for (let p = 1; p <= pages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const rows = [];
    for (const it of content.items) {
      if (!it.str || !it.str.trim()) continue;
      const y = it.transform[5], x = it.transform[4];
      const row = rows.find(r => Math.abs(r.y - y) < 3);
      if (row) row.items.push({ x, str: it.str }); else rows.push({ y, items: [{ x, str: it.str }] });
    }
    rows.sort((a, c) => c.y - a.y).forEach(r => lines.push(r.items.sort((a, c) => a.x - c.x).map(i => i.str).join(' ')));
    try {
      for (const an of await page.getAnnotations()) {
        if (an.subtype === 'Widget' && an.fieldName) {
          const v = Array.isArray(an.fieldValue) ? an.fieldValue.join(', ') : an.fieldValue;
          if (v && v !== 'Off') fields.push([an.fieldName, norm(v)]);
        }
      }
    } catch { /* annotations unreadable — the page text is still used */ }
  }
  return { text: lines.join('\n'), fields, numpages: doc.numPages };
}

function parseDate(s) {
  s = norm(s);
  let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  m = s.match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]); return `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`; }
  const d = new Date(s.replace(/(st|nd|rd|th),/g, ','));
  return Number.isNaN(d.getTime()) || !/[a-z]{3}/i.test(s) ? null : d.toISOString().slice(0, 10);
}

async function readRfcPdf(buffer) {
  if (!buffer || buffer.slice(0, 4).toString() !== '%PDF') throw new Error('That file is not a PDF');
  let parsed;
  try { parsed = await readPdf(buffer); } catch (e) { throw new Error('Could not read that PDF (' + e.message + ')'); }
  const text = parsed.text || '';
  // Form fields win over page text when both found something for the same label.
  const found = {};
  for (const [label, value] of [...parsed.fields, ...pairsFromText(text)]) {
    const key = labelFor(label);
    if (key && value && !found[key]) found[key] = value;
  }
  // Fallbacks from the raw text for the things with a recognizable shape.
  if (!found.co_number) { const m = text.match(/\b(RFC|COR|PCO|CCO|CO)[-\s#]*\d+[A-Za-z0-9-]*/i); if (m) found.co_number = norm(m[0]); }
  if (!found.job_number) { const m = text.match(/\bjob\b[^\n\d]{0,20}(\d{3}-?\d{3}(?:-?[A-Za-z]\d)?|\d{5,6})/i); if (m) found.job_number = m[1]; }

  const jobDigits = found.job_number ? String(found.job_number).replace(/[^\d]/g, '').replace(/^0+/, '') : null;
  const notes = [];
  if (found.requested_by) notes.push(`Requested by: ${found.requested_by}`);
  if (found.customer) notes.push(`Customer: ${found.customer}`);
  if (found.amount) notes.push(`Estimated amount on request: ${found.amount}`);
  if (found.request_date) notes.push(`Request date: ${found.request_date}`);
  if (found.notes) notes.push(found.notes);

  return {
    suggested: {
      job_number: jobDigits || null,
      project_name: found.project || null,
      co_number: found.co_number || null,
      name: found.description ? found.description.slice(0, 200) : null,
      due_date: found.due_date ? parseDate(found.due_date) : null,
      notes: notes.join('\n') || null,
    },
    found_fields: Object.keys(found),
    text_preview: norm(text).slice(0, 1200),
    pages: parsed.numpages || null,
    has_text: text.trim().length > 20,
  };
}

module.exports = { readRfcPdf, parseDate, labelFor };
