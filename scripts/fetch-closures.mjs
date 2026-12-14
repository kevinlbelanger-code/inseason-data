#!/usr/bin/env node
/**
 * Builds closures.json: bivalve shellfish closure status for the DFO areas around Vancouver Island,
 * read from DFO's per-area "Bivalve shellfish contamination information" pages.
 *
 *   node scripts/fetch-closures.mjs                          # fetch from DFO, write closures.json
 *   node scripts/fetch-closures.mjs --from-dir <dir>         # parse saved a-s-<N>-eng.html files instead
 *   node scripts/fetch-closures.mjs --out <file>             # choose the output path
 *   node scripts/fetch-closures.mjs --save-failed <dir>      # keep the HTML of pages that fail to parse
 *
 * Runs on a schedule in GitHub Actions (.github/workflows/update-closures.yml), because DFO's Pacific site
 * refuses some networks.
 *
 * Safety: the parser is strict. If a page doesn't look exactly as expected, that page is recorded
 * as an error and the app falls back to linking the official page. It never guesses a status.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_URL = (n) => `https://www.pac.dfo-mpo.gc.ca/fm-gp/shellfish-mollusques/contamination/a-s-${n}-eng.html`;
/** DFO pages for areas around the Island. Offshore areas (121-127) appear on their inshore area's page. */
const PAGES = Array.from({ length: 18 }, (_, i) => 12 + i);
const REQUEST_GAP_MS = 2000;
const USER_AGENT = 'InSeason/0.1 (shellfish closure summary; https://github.com/kevinlbelanger-code/inseason-data)';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ndash: '–', mdash: '—', eacute: 'é' };
function decode(text) {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}
const stripTags = (html) => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** "Closed to All Bivalve Species" or "Clam - Butter;Clam - Manila;..." */
function parseStatus(text) {
  const t = text.trim();
  if (/^closed to all bivalve species\.?$/i.test(t)) return { closedAll: true, openSpecies: [] };
  const species = t.split(';').map((s) => s.trim()).filter(Boolean);
  if (species.length === 0) return null;
  // Every entry should look like a species name; anything sentence-like means the format changed.
  if (species.some((s) => s.length > 60 || /closed|open|see |until|except/i.test(s))) return null;
  return { closedAll: false, openSpecies: species };
}

function parseBiotoxinCell(cellHtml, subarea) {
  const items = [...cellHtml.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
  if (items.length === 0) {
    const status = parseStatus(stripTags(cellHtml));
    return status ? [{ id: subarea, ...status }] : null;
  }
  const parts = [];
  for (const item of items) {
    // <a href="#BIOCLOSE_17-6.b_...">17-6.B</a>: Clam - Littleneck;...
    const m = stripTags(item).match(/^(\d{1,3}-\d+\.[A-Z])\s*:\s*(.+)$/i);
    if (!m) return null;
    const status = parseStatus(m[2]);
    if (!status) return null;
    parts.push({ id: m[1].toUpperCase(), ...status });
  }
  return parts;
}

function parseSanitaryCell(cellHtml) {
  return [...cellHtml.matchAll(/<a[^>]*>([\s\S]*?)<\/a>/g)].map((m) => {
    const text = stripTags(m[1]);
    // "17.8 Montague Harbour, Galiano Island" or "23.31 - Head of Uchucklesit Inlet"
    const numbered = text.match(/^(\d{1,3}\.[\w]+)\s*(?:-\s*)?(.*)$/);
    return numbered ? { id: numbered[1], name: numbered[2] || numbered[1] } : { id: null, name: text };
  });
}

/** Parses one page. Throws with a clear message when the layout isn't what we expect. */
function parsePage(html) {
  const heading = html.search(/<h2[^>]*>\s*Bivalve shellfish contamination status\s*<\/h2>/i);
  if (heading === -1) throw new Error('status heading not found');
  const tableStart = html.indexOf('<table', heading);
  const tableEnd = html.indexOf('</table>', tableStart);
  if (tableStart === -1 || tableEnd === -1) throw new Error('status table not found');
  const table = html.slice(tableStart, tableEnd);

  const headers = [...table.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => stripTags(m[1]));
  const expected = [/^subarea$/i, /^marine biotoxin/i, /^sanitary contamination/i];
  if (headers.length !== 3 || !expected.every((re, i) => re.test(headers[i]))) {
    throw new Error(`unexpected table headers: ${JSON.stringify(headers)}`);
  }

  const subareas = [];
  for (const row of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (cells.length === 0) continue; // header row
    if (cells.length !== 3) throw new Error(`row with ${cells.length} cells`);
    const id = stripTags(cells[0]);
    if (!/^\d{1,3}-\d+$/.test(id)) throw new Error(`unexpected subarea "${id}"`);
    const biotoxin = parseBiotoxinCell(cells[1], id);
    if (!biotoxin) throw new Error(`couldn't read biotoxin status for ${id}: "${stripTags(cells[1]).slice(0, 80)}"`);
    subareas.push({ id, biotoxin, sanitary: parseSanitaryCell(cells[2]) });
  }
  if (subareas.length === 0) throw new Error('no subareas found');

  const updated = html.match(/Last updated:\s*(\d{4}-\d{2}-\d{2})/);
  return { lastUpdated: updated ? updated[1] : null, subareas };
}

async function loadPage(n, fromDir) {
  if (fromDir) return readFile(join(fromDir, `a-s-${n}-eng.html`), 'utf8');
  const res = await fetch(PAGE_URL(n), { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function main() {
  const fromDir = arg('--from-dir');
  const out = arg('--out') ?? join(ROOT, 'closures.json');
  const saveFailed = arg('--save-failed');

  /** Keyed by area number as subareas name it, so offshore 123-x rows land under "123". */
  const areas = {};
  const errors = {};
  for (const [i, n] of PAGES.entries()) {
    if (!fromDir && i > 0) await new Promise((r) => setTimeout(r, REQUEST_GAP_MS));
    let html;
    try {
      html = await loadPage(n, fromDir);
    } catch (err) {
      if (fromDir && err.code === 'ENOENT') continue; // not saved locally
      errors[n] = `couldn't load page: ${err.message}`;
      console.error(`Area ${n}: ${errors[n]}`);
      continue;
    }
    try {
      const page = parsePage(html);
      for (const sub of page.subareas) {
        const area = sub.id.split('-')[0];
        areas[area] ??= { pageUrl: PAGE_URL(n), lastUpdated: page.lastUpdated, subareas: [] };
        areas[area].subareas.push(sub);
      }
      const closed = page.subareas.filter((s) => s.biotoxin.every((p) => p.closedAll)).length;
      console.log(`Area ${n}: ${page.subareas.length} subareas, ${closed} closed to all bivalves, updated ${page.lastUpdated ?? '?'}`);
    } catch (err) {
      errors[n] = `page layout not recognized: ${err.message}`;
      console.error(`Area ${n}: ${errors[n]}`);
      if (saveFailed) {
        await mkdir(saveFailed, { recursive: true });
        await writeFile(join(saveFailed, `a-s-${n}-eng.html`), html);
      }
    }
  }

  const output = {
    generatedAt: new Date().toISOString(),
    source: 'Fisheries and Oceans Canada, bivalve shellfish contamination pages (www.pac.dfo-mpo.gc.ca)',
    areas,
    errors,
  };
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(output, null, 2) + '\n');
  console.log(`\nWrote ${Object.keys(areas).length} areas (${Object.keys(errors).length} errors) to ${out}`);

  // Fail the run only if nothing worked: partial results are still useful, and each error is recorded.
  if (Object.keys(areas).length === 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
