// SDOC — entries in a PDF's document information dictionary.
//
// Chrome writes a PDF's /Title, /Creator, /Producer and dates and offers no
// way to add anything else, so the build adds its provenance afterwards, as
// an incremental update (ISO 32000-1, 7.5.6): the original bytes are kept as
// they are, and a new version of the information dictionary, a cross-reference
// section for it alone and a trailer pointing back at the original are
// appended. Every reader applies the update; nothing in the original moves.
//
// Only a classic cross-reference table is handled, which is what Chrome
// (Skia) writes. A PDF that uses a cross-reference stream or is encrypted is
// refused with a message rather than altered.

// One literal string, as a PDF reader reads it back: escapes and octal codes
// undone. Returns { value, end } with `end` just past the closing parenthesis.
function readLiteral(text, start) {
  let depth = 0;
  let value = "";
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      const n = text[i + 1];
      const map = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
      if (n in map) { value += map[n]; i++; continue; }
      if (/[0-7]/.test(n)) {
        const oct = /^[0-7]{1,3}/.exec(text.slice(i + 1, i + 4))[0];
        value += String.fromCharCode(parseInt(oct, 8));
        i += oct.length;
        continue;
      }
      if (n === "\r" || n === "\n") { i++; if (n === "\r" && text[i + 1] === "\n") i++; continue; }
      i++;
      value += n;
      continue;
    }
    if (c === "(") { if (depth++ > 0) value += c; continue; }
    if (c === ")") { if (--depth === 0) return { value, end: i + 1 }; value += c; continue; }
    value += c;
  }
  throw new Error("unterminated string in the PDF's information dictionary");
}

// The raw text of one value starting at `i` (after whitespace), and where it
// ends. Enough of PDF's syntax for an information dictionary: strings, hex
// strings, names, numbers, references, arrays and dictionaries.
function scanValue(text, i) {
  while (/\s/.test(text[i])) i++;
  const start = i;
  if (text[i] === "(") return { start, end: readLiteral(text, i).end };
  if (text.startsWith("<<", i)) {
    i += 2;
    for (;;) {
      while (/\s/.test(text[i])) i++;
      if (text.startsWith(">>", i)) return { start, end: i + 2 };
      if (i >= text.length) throw new Error("unterminated dictionary in the PDF");
      i = scanValue(text, i).end;
    }
  }
  if (text[i] === "<") return { start, end: text.indexOf(">", i) + 1 };
  if (text[i] === "[") {
    i++;
    for (;;) {
      while (/\s/.test(text[i])) i++;
      if (text[i] === "]") return { start, end: i + 1 };
      if (i >= text.length) throw new Error("unterminated array in the PDF");
      i = scanValue(text, i).end;
    }
  }
  if (text[i] === "/") {
    i++;
    while (i < text.length && !/[\s/<>\[\]()%{}]/.test(text[i])) i++;
    return { start, end: i };
  }
  // A number, or a reference: two integers and R.
  const ref = /^\d+\s+\d+\s+R\b/.exec(text.slice(i, i + 40));
  if (ref) return { start, end: i + ref[0].length };
  while (i < text.length && !/[\s/<>\[\]()%{}]/.test(text[i])) i++;
  if (i === start) throw new Error(`unexpected character in the PDF at ${start}`);
  return { start, end: i };
}

// A dictionary's entries as [key, raw value text] pairs, in order.
function dictEntries(text) {
  const open = text.indexOf("<<");
  if (open < 0) throw new Error("no dictionary where the PDF's information dictionary should be");
  const entries = [];
  let i = open + 2;
  for (;;) {
    while (/\s/.test(text[i])) i++;
    if (text.startsWith(">>", i)) return entries;
    if (text[i] !== "/") throw new Error("malformed information dictionary in the PDF");
    const key = scanValue(text, i);
    const value = scanValue(text, key.end);
    entries.push([text.slice(key.start + 1, key.end), text.slice(value.start, value.end).trim()]);
    i = value.end;
  }
}

// The last trailer and where its cross-reference table starts.
function readTrailer(text, doing = "update") {
  const sx = text.lastIndexOf("startxref");
  if (sx < 0) throw new Error("no startxref: not a PDF this can update");
  const xrefAt = parseInt(text.slice(sx + 9).trim(), 10);
  if (!Number.isFinite(xrefAt)) throw new Error("unreadable startxref in the PDF");
  if (!text.startsWith("xref", xrefAt)) {
    throw new Error(`the PDF uses a cross-reference stream, which this cannot ${doing}`);
  }
  const tr = text.indexOf("trailer", xrefAt);
  if (tr < 0 || tr > sx) throw new Error("no trailer after the PDF's cross-reference table");
  const entries = dictEntries(text.slice(tr + 7, sx));
  const get = (k) => (entries.find(([key]) => key === k) || [])[1];
  if (get("Encrypt")) throw new Error("the PDF is encrypted, so its information cannot be added to");
  return { xrefAt, xrefText: text.slice(xrefAt + 4, tr), entries, get };
}

// The byte offset of object `num` in the table that starts the given text.
function objectOffset(xrefText, num) {
  const t = xrefText.trim().split(/\s+/);
  let k = 0;
  while (k < t.length) {
    const first = parseInt(t[k], 10);
    const count = parseInt(t[k + 1], 10);
    if (!Number.isFinite(first) || !Number.isFinite(count)) break;
    k += 2;
    if (num >= first && num < first + count) {
      const at = k + (num - first) * 3;
      return t[at + 2] === "n" ? parseInt(t[at], 10) : null;
    }
    k += count * 3;
  }
  return null;
}

// The information dictionary's entries in `buffer`: [{ num, gen, entries }],
// following the trailer, or null when the PDF has none.
function readInfo(buffer, doing) {
  // latin1 keeps one character per byte, so string offsets are byte offsets.
  const text = buffer.toString("latin1");
  const trailer = readTrailer(text, doing);
  const infoRef = trailer.get("Info");
  if (!infoRef) return { trailer, info: null };
  const [num, gen] = infoRef.split(/\s+/).map((n) => parseInt(n, 10));
  // The newest version of the object: an update's own table first, then the
  // tables it points back to.
  let xrefAt = trailer.xrefAt;
  let offset = null;
  const seen = new Set();
  while (offset === null && Number.isFinite(xrefAt) && !seen.has(xrefAt)) {
    seen.add(xrefAt);
    const tr = text.indexOf("trailer", xrefAt);
    offset = objectOffset(text.slice(xrefAt + 4, tr), num);
    if (offset === null) {
      const prev = /\/Prev\s+(\d+)/.exec(text.slice(tr, text.indexOf("startxref", tr)));
      xrefAt = prev ? parseInt(prev[1], 10) : NaN;
    }
  }
  if (offset === null) throw new Error(`the PDF's information dictionary (object ${num}) is not in its tables`);
  // The dictionary is scanned to its own end: cutting at the next "endobj"
  // would cut a title that has the word in it.
  return { trailer, info: { num, gen, entries: dictEntries(text.slice(offset)) } };
}

// A PDF literal string for `value`. Plain ASCII is written as it is, with the
// three characters a string must escape escaped, so the record stays
// readable with `strings` or a text editor. Anything else is written as
// UTF-16BE with a byte-order mark, which is how PDF spells Unicode text.
function pdfString(value) {
  if (/^[\x20-\x7e]*$/.test(value)) return "(" + value.replace(/[\\()]/g, (c) => "\\" + c) + ")";
  let hex = "FEFF";
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    const units = cp > 0xffff
      ? [0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff)]
      : [cp];
    for (const u of units) hex += u.toString(16).toUpperCase().padStart(4, "0");
  }
  return `<${hex}>`;
}

// A PDF text string as text: a literal or hex string, UTF-16BE when it starts
// with a byte-order mark, PDFDocEncoding (taken here as Latin-1) otherwise.
function decodePdfString(raw) {
  let bytes;
  if (raw.startsWith("(")) bytes = readLiteral(raw, 0).value;
  else if (raw.startsWith("<")) {
    const hex = raw.slice(1, -1).replace(/\s+/g, "");
    bytes = Buffer.from(hex.length % 2 ? hex + "0" : hex, "hex").toString("latin1");
  } else return raw;
  if (bytes.charCodeAt(0) === 0xfe && bytes.charCodeAt(1) === 0xff) {
    const buf = Buffer.from(bytes.slice(2), "latin1");
    let out = "";
    for (let i = 0; i + 1 < buf.length; i += 2) out += String.fromCharCode(buf.readUInt16BE(i));
    return out;
  }
  return bytes;
}

// `buffer` with `values` ({ Key: "text" }) set in its information dictionary,
// as an incremental update. An existing entry of the same name is replaced;
// the rest are kept.
function addPdfInfo(buffer, values) {
  const { trailer, info } = readInfo(buffer);
  const size = parseInt(trailer.get("Size"), 10);
  if (!Number.isFinite(size)) throw new Error("the PDF's trailer has no /Size");
  const num = info ? info.num : size;
  const gen = info ? info.gen : 0;
  const kept = (info ? info.entries : []).filter(([k]) => !(k in values));
  const body = kept.map(([k, v]) => `/${k} ${v}`)
    .concat(Object.entries(values).map(([k, v]) => `/${k} ${pdfString(v)}`))
    .join("\n");

  const lead = buffer[buffer.length - 1] === 0x0a ? "" : "\n";
  const objAt = buffer.length + lead.length;
  const obj = `${num} ${gen} obj\n<<${body}>>\nendobj\n`;
  const xrefAt = objAt + Buffer.byteLength(obj, "latin1");
  const keep = ["Root", "ID"].map((k) => (trailer.get(k) ? `/${k} ${trailer.get(k)}` : "")).filter(Boolean);
  const tail =
    `xref\n${num} 1\n${String(objAt).padStart(10, "0")} ${String(gen).padStart(5, "0")} n \n` +
    `trailer\n<</Size ${Math.max(size, num + 1)}\n${keep.join("\n")}\n/Info ${num} ${gen} R\n/Prev ${trailer.xrefAt}>>\n` +
    `startxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.concat([buffer, Buffer.from(lead + obj + tail, "latin1")]);
}

// The information dictionary as { Key: "text" }, or {} when there is none.
function readPdfInfo(buffer) {
  const { info } = readInfo(buffer, "read");
  const out = {};
  if (info) for (const [k, v] of info.entries) out[k] = decodePdfString(v);
  return out;
}

module.exports = { addPdfInfo, readPdfInfo, pdfString, decodePdfString };
