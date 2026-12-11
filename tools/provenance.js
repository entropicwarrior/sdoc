#!/usr/bin/env node
// SDOC Slides — read a built deck's provenance.
//
// Usage:
//   node tools/provenance.js <built file> [--json]
//
// Prints what a deck was built with, as build-slides.js printed it when it
// built the file: from an HTML deck's <meta name="sdoc-provenance">, a PDF's
// /SdocProvenance, a .pptx's SdocProvenance custom property, or a Claude
// Slides export's sdoc-artifact.json (the folder or the file). --json prints
// the whole record, every hash in full. Exits 1 when the file carries none.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { readHtmlProvenance, decodeProvenance, formatProvenance } = require("../src/provenance");
const { readPdfInfo } = require("../src/pdf-info");

// One file's text out of a .pptx (a zip), found through the central directory.
function readZipEntry(buffer, name) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const count = buffer.readUInt16LE(eocd + 10);
  let at = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 20);
    const nameLen = buffer.readUInt16LE(at + 28);
    const extraLen = buffer.readUInt16LE(at + 30);
    const commentLen = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const entry = buffer.toString("utf-8", at + 46, at + 46 + nameLen);
    if (entry === name) {
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + size);
      return (method === 8 ? zlib.inflateRawSync(data) : data).toString("utf-8");
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function readProvenance(file) {
  let target = file;
  if (fs.statSync(target).isDirectory()) target = path.join(target, "sdoc-artifact.json");
  const ext = path.extname(target).toLowerCase();
  if (ext === ".json") {
    return JSON.parse(fs.readFileSync(target, "utf-8")).provenance || null;
  }
  if (ext === ".pdf") {
    const value = readPdfInfo(fs.readFileSync(target)).SdocProvenance;
    return value ? decodeProvenance(value) : null;
  }
  if (ext === ".pptx") {
    const xml = readZipEntry(fs.readFileSync(target), "docProps/custom.xml");
    // Tolerant of how a program that re-saves the file lays the XML out.
    const m = xml && /name="SdocProvenance"[^>]*>\s*<vt:lpwstr>([^<]*)<\/vt:lpwstr>/.exec(xml);
    if (!m) return null;
    return decodeProvenance(m[1]);
  }
  return readHtmlProvenance(fs.readFileSync(target, "utf-8"));
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const file = args.find((a) => a !== "--json");
  if (!file || args.includes("-h") || args.includes("--help")) {
    console.error("Usage: provenance <built .html | .pdf | .pptx | .artifact folder> [--json]");
    process.exit(1);
  }
  let record;
  try {
    record = readProvenance(path.resolve(file));
  } catch (err) {
    console.error(`${file}: ${err.message}`);
    process.exit(1);
  }
  if (!record) {
    console.error(`${file} carries no build provenance (built before sdoc recorded it, or not by sdoc).`);
    process.exit(1);
  }
  console.log(json ? JSON.stringify(record, null, 2) : formatProvenance(record).replace(/^Provenance \(recorded in the output\):/, `Provenance of ${file}:`));
}

if (require.main === module) main();

module.exports = { readProvenance, readZipEntry };
