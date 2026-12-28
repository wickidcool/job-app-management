// Cloudflare Workers lacks canvas DOM APIs that pdfjs-dist references at module level.
// These stubs satisfy module initialization; they are never invoked during text-only
// PDF extraction (which uses no canvas rendering).
/* eslint-disable @typescript-eslint/no-explicit-any */
const _g = globalThis as any;
if (typeof _g.DOMMatrix === 'undefined') {
  _g.DOMMatrix = class DOMMatrix {
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
    scaleSelf() {
      return this;
    }
    translateSelf() {
      return this;
    }
  };
}
if (typeof _g.ImageData === 'undefined') {
  _g.ImageData = class ImageData {};
}
if (typeof _g.Path2D === 'undefined') {
  _g.Path2D = class Path2D {
    constructor(_path?: unknown) {}
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { eq, and } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { resumes, resumeExports, companyCatalog } from '../db/schema.js';
import { getConfig } from '../config.js';
import {
  AppError,
  NotFoundError,
  ResumeDTO,
  ResumeExportDTO,
  UploadResumeResult,
  ParseDebugInfo,
} from '../types/index.js';
import {
  isR2Configured,
  isStorageAvailable,
  uploadObject,
  deleteObject,
  buildObjectKey,
} from './storage.service.js';
import { enqueueChange, flush } from './change-queue.service.js';
import {
  parseResumeWithAI,
  generateAIProjectMarkdown,
  isAIParserAvailable,
  type AIParseResult,
} from './ai-parser.service.js';
import { getOrCreateProjectBySlug, projectFileKey, localProjectsDir } from './project.service.js';
import { track } from './analytics.service.js';

type ErrorStage = 'upload' | 'extraction' | 'parsing' | 'export_generation';

// ADR-010 D2 (WIC-2076) — `userId` narrowed to `string`. `company_catalog.user_id`
// is `.notNull()`, so this is a runtime no-op; it removes the *representable*
// absent owner from the signature. Both call sites (`:696`, `:745`) already sit
// behind their own `if (!userId) throw AppError(...)`, so no caller changed.
export async function addCompanyToCatalog(companyName: string, userId: string): Promise<void> {
  // The `!userId` half is retained deliberately, against the card's suggestion to
  // drop it. Belt and braces with the required type: this is reachable from JS
  // callers and from a JWT whose `sub` claim is absent, where `userId` is `null`
  // at runtime however the signature reads (`project.service.ts:752`). Dropping
  // it would send `eq(companyCatalog.userId, undefined)` into the read below —
  // an unscoped match — and would fail the tenant-isolation test at
  // `test/resume.service.test.ts` ("skips insert when userId is not provided"),
  // which asserts the select and the insert are both never reached.
  if (!companyName || !userId) return;
  const db = getDb();
  const normalized =
    companyName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'unspecified';
  const [existing] = await db
    .select()
    .from(companyCatalog)
    .where(and(eq(companyCatalog.normalizedName, normalized), eq(companyCatalog.userId, userId)));
  if (!existing) {
    await db
      .insert(companyCatalog)
      .values({
        id: ulid(),
        userId,
        name: companyName,
        normalizedName: normalized,
        firstSeenAt: new Date(),
        applicationCount: 0,
        latestStatus: null,
        latestAppId: null,
      })
      .onConflictDoNothing();
  }
}

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

function computeContentHash(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export interface ParsedSection {
  heading: string;
  bullets: string[];
}

export interface ParsedResume {
  rawText: string;
  sections: ParsedSection[];
}

export async function extractText(buffer: Buffer, mimeType: string): Promise<string> {
  if (mimeType === 'application/pdf') {
    // Pre-register the pdfjs worker inline so it doesn't try to spawn a Web Worker.
    // pdfjs checks globalThis.pdfjsWorker?.WorkerMessageHandler before attempting
    // to load a worker URL, so this enables its fake-worker (inline) mode.
    // Use the legacy build — the standard build emits a Node.js environment warning
    // and fails to extract text in Cloudflare Workers (nodejs_compat mode).
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore — no type declaration for the build artifact
    const pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).pdfjsWorker = pdfjsWorker;

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore — no type declaration for the build artifact
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const loadingTask = getDocument({
      data,
      useWorkerFetch: false,
      isEvalSupported: false,
      verbosity: 0,
    });

    type PdfjsTextItem = { str: string; transform: number[] };
    const pdf = await loadingTask.promise;
    const pages: string[] = [];

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      // Group text items by y-coordinate to reconstruct visual lines.
      // pdfjs returns individual text runs; joining them all with spaces loses
      // newlines, which breaks section-heading detection in parseResumeText.
      const byLine = new Map<number, string[]>();
      const yOrder: number[] = [];
      for (const item of textContent.items) {
        if (!('str' in item)) continue;
        const raw = item as PdfjsTextItem;
        const str = raw.str;
        if (!str) continue;
        const y = Math.round(raw.transform[5]);
        if (!byLine.has(y)) {
          byLine.set(y, []);
          yOrder.push(y);
        }
        byLine.get(y)!.push(str);
      }
      // PDF y-axis increases bottom-up, so sort descending for top-to-bottom order.
      yOrder.sort((a, b) => b - a);
      const pageText = yOrder
        .map((y) => byLine.get(y)!.join(' ').trim())
        .filter((line) => line.length > 0)
        .join('\n');
      pages.push(pageText);
      page.cleanup();
    }

    await pdf.destroy();
    return pages.join('\n');
  }

  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const mammoth = await import('mammoth');
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }

  throw new Error(`Unsupported mime type: ${mimeType}`);
}

export function parseResumeText(rawText: string): ParsedResume {
  const lines = rawText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const sections: ParsedSection[] = [];
  let currentSection: ParsedSection | null = null;

  const SECTION_HEADINGS =
    /^(experience|work\s+experience|professional\s+experience|employment\s+history|work\s+history|career\s+history|education|skills|summary|objective|projects|certifications|awards|publications|references)/i;

  for (const line of lines) {
    // Normalize internal whitespace before testing — PDFs often produce "PROFESSIONAL  EXPERIENCE"
    const normalizedLine = line.replace(/\s+/g, ' ');
    if (SECTION_HEADINGS.test(normalizedLine) && normalizedLine.length < 60) {
      if (currentSection) sections.push(currentSection);
      currentSection = { heading: normalizedLine, bullets: [] };
    } else if (currentSection) {
      currentSection.bullets.push(line);
    } else {
      if (!currentSection) {
        currentSection = { heading: 'Header', bullets: [] };
      }
      currentSection.bullets.push(line);
    }
  }

  if (currentSection) sections.push(currentSection);

  return { rawText, sections };
}

export function generateStarMarkdown(parsed: ParsedResume, fileName: string): string {
  const lines: string[] = [];
  lines.push(`# Resume Export: ${fileName}`);
  lines.push('');
  lines.push('> Generated STAR-format export. Review and expand each entry with specific details.');
  lines.push('');

  for (const section of parsed.sections) {
    lines.push(`## ${section.heading}`);
    lines.push('');

    const isExperience = /experience|employment|work/i.test(section.heading);

    if (isExperience && section.bullets.length > 0) {
      let i = 0;
      while (i < section.bullets.length) {
        const bullet = section.bullets[i];
        // Heuristic: lines that look like a job title/company entry (no leading bullet glyph).
        // Uses the shared glyph set so the export agrees with extractExperienceEntries about
        // what a bullet is — the two used to disagree on everything but `-`, `•` and `*`.
        const isEntry = !isBulletLine(bullet);
        if (isEntry) {
          lines.push(`### ${bullet}`);
          lines.push('');
          lines.push('**Situation:** _[Describe the context, team size, or company challenge]_');
          lines.push('');
          lines.push('**Task:** _[Describe your responsibility or ownership in this role]_');
          lines.push('');

          // Collect sub-bullets as action items
          const actionBullets: string[] = [];
          i++;
          while (i < section.bullets.length && isBulletLine(section.bullets[i])) {
            actionBullets.push(stripBulletGlyph(section.bullets[i]));
            i++;
          }

          if (actionBullets.length > 0) {
            lines.push('**Action:**');
            lines.push('');
            for (const ab of actionBullets) {
              lines.push(`- ${ab}`);
            }
          } else {
            lines.push('**Action:** _[Describe the specific steps you took]_');
          }
          lines.push('');
          lines.push('**Result:** _[Quantify the outcome: metrics, impact, improvements]_');
          lines.push('');
        } else {
          lines.push(`- ${stripBulletGlyph(bullet)}`);
          i++;
        }
      }
    } else {
      for (const bullet of section.bullets) {
        lines.push(`- ${stripBulletGlyph(bullet)}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

export interface ExperienceEntry {
  company: string;
  role: string;
  period: string;
  bullets: string[];
}

/**
 * Bullet glyphs seen in real PDF/DOCX resumes (WIC-3559).
 *
 * The original check was `startsWith('-' | '•' | '*' | '·')`. Word's default list glyphs come
 * through pdfjs as Symbol-font private-use code points (U+F0B7, U+F0A7, U+F076) and template
 * resumes routinely use `▪ ▫ ◦ ● ○ ‣ ⁃ ▸ ➢ →`. Any glyph outside the old four made every bullet
 * line fail the bullet test, which `extractExperienceEntries` read as "this is a new job header" —
 * so the bullets were lost and each one became a bogus company. Keep this set and the strip
 * pattern in sync; they are the same classification used by `generateStarMarkdown`.
 */
const BULLET_GLYPHS =
  '\\-\\u2013\\u2014\\u2022\\u00B7\\u2219\\u25AA\\u25AB\\u25CF\\u25CB\\u25E6\\u2023\\u2043' +
  '\\*\\u25B8\\u25B9\\u25BA\\u25BB\\u27A2\\u27A3\\u27A4\\u2192\\u00BB' +
  '\\uF0B7\\uF0A7\\uF076\\uF0D8\\uF0FC';
/**
 * A bullet is a glyph run followed by either whitespace, or — the glued form, WIC-3563 item 2 —
 * a letter directly.
 *
 * The whitespace was originally mandatory, so `•Led team` failed the test. In
 * `extractExperienceEntries` that was harmless (the fallthrough still attaches the line as a
 * bullet), but in `generateStarMarkdown` it flipped the line into a `###` STAR header — the
 * opposite of the `startsWith('•')` behaviour it replaced.
 *
 * The glued branch requires a *letter*, not any non-space, so a leading signed number keeps its
 * sign: `-40% p95 latency` is prose, not a bullet whose glyph should be stripped. `\p{L}` (hence
 * the `u` flag) rather than `[A-Za-z]`, so a non-ASCII first word is covered too.
 */
const BULLET_LINE_RE = new RegExp(`^[${BULLET_GLYPHS}]+(?:[\\s\\u00A0]+\\S|\\p{L})`, 'u');
const BULLET_STRIP_RE = new RegExp(`^[${BULLET_GLYPHS}\\s\\u00A0]+`);

export function isBulletLine(line: string): boolean {
  return BULLET_LINE_RE.test(line.trim());
}

export function stripBulletGlyph(line: string): string {
  return line.trim().replace(BULLET_STRIP_RE, '').trim();
}

// Date vocabulary used to recognise the "when" half of a job header.
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s*'?\\d{2,4}";
const YEAR = '(?:19|20)\\d{2}';
const NUMERIC_DATE = `\\d{1,2}[/.-]${YEAR}`;
const DATE_POINT = `(?:${MONTH}|${NUMERIC_DATE}|${YEAR})`;
const RANGE_SEP = '\\s*(?:-|–|—|to|through|until)\\s*';
const OPEN_ENDED = '(?:present|current|now|ongoing|today)';
const DATE_RANGE_RE = new RegExp(`${DATE_POINT}${RANGE_SEP}(?:${DATE_POINT}|${OPEN_ENDED})`, 'i');
const SINGLE_DATE_RE = new RegExp(`(?:${MONTH}|${NUMERIC_DATE}|${YEAR})`, 'i');

function hasDatePattern(line: string): boolean {
  return DATE_RANGE_RE.test(line) || SINGLE_DATE_RE.test(line);
}

// Lowercase words that carry no capitalisation signal, so they are excluded from the
// title-case ratio rather than counted against it ("Bank of America" stays a header).
const FUNCTION_WORDS = new Set([
  'a',
  'an',
  'the',
  'of',
  'and',
  'for',
  'at',
  'in',
  'on',
  'to',
  'by',
  'with',
  'from',
  'via',
  'de',
  'del',
  'la',
  'le',
]);

/**
 * Does this line read like a company/role header rather than resume prose?
 *
 * Two signals, both cheap and both needed. Title case: headers are overwhelmingly
 * capitalised ("Acme Corporation", "Senior Software Engineer"), achievement prose is not
 * ("Led migration of the monolith"). Shape: a header is short, has no sentence-ending
 * punctuation, and normally carries a separator or a date.
 */
function isHeaderishLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.length > 120) return false;
  if (isBulletLine(trimmed)) return false;
  if (/[.!?;:]$/.test(trimmed)) return false;

  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length > 12) return false;

  const alpha = words
    .map((w) => w.replace(/[^A-Za-z]/g, ''))
    .filter((w) => w.length > 0 && !FUNCTION_WORDS.has(w.toLowerCase()));
  if (alpha.length === 0) return true; // a bare date line ("Jan 2020 – Present")

  const capitalised = alpha.filter((w) => /^[A-Z]/.test(w));
  return capitalised.length / alpha.length >= 0.6;
}

/**
 * A header must also look structurally like one: very short, or carrying a separator
 * between company/role/dates, or carrying an explicit date range. Without this gate a
 * capitalised prose line such as "Promoted to Senior Engineer in 2021" would open a new entry.
 */
function looksLikeEntryHeader(line: string): boolean {
  if (!isHeaderishLine(line)) return false;
  const words = line.trim().split(/\s+/).filter(Boolean);
  if (words.length <= 4) return true;
  if (/[|•·–—\t,]|\s-\s|\sat\s|@/i.test(line)) return true;
  return DATE_RANGE_RE.test(line);
}

const SEGMENT_SEP = /\s*[|•·\t]\s*|\s+[-–—]\s+/;
const EDGE_PUNCT = /^[\s,|•·\-–—]+|[\s,|•·\-–—]+$/g;

function splitSegments(line: string): string[] {
  return line
    .split(SEGMENT_SEP)
    .map((s) => s.replace(EDGE_PUNCT, '').trim())
    .filter((s) => s.length > 0);
}

/**
 * A place, not a company or a role — "New York, NY", "Remote".
 *
 * Only needed because a four-line header block (WIC-3563 item 4) routinely puts the location on
 * line 2, where it would otherwise win the `role` slot. Deliberately narrow: an explicit remote
 * marker, or `<place>, <region code>` where the code is a real US state / territory or Canadian
 * province.
 *
 * **The code must be on the list.** Accepting any two uppercase letters read a company's legal
 * suffix as a state — `Globex, SA`, and likewise `SL`, `SE`, `BV`, `AG`, `OY` — so the company was
 * dropped and its role promoted into the `company` slot, which then filed a *role* as a phantom
 * company in the catalog. That is the exact bug class WIC-3559 and item 5 set out to kill, so the
 * wide pattern was a regression, not a trade-off (found in QA review of WIC-3563, fixed under
 * WIC-3564). `[A-Z]{2}` admits 676 codes; the list admits 69.
 *
 * Three codes are genuinely both — `AB` (Alberta / Swedish *aktiebolag*), `NV` (Nevada / Dutch
 * *naamloze vennootschap*) and `AS` (American Samoa / Norwegian *aksjeselskap*) — and no amount of
 * pattern work separates "Calgary, AB" from "Volvo, AB" on the string alone. They stay on the list
 * and `buildExperienceEntry` protects the company slot by *position* instead: the first segment is
 * never dropped, so the location reading can only ever cost a `role`, never an employer's name.
 *
 * The place half is `\p{L}` rather than `[A-Za-z]` so that "Montréal, QC" is filtered like
 * "Toronto, ON"; under the ASCII class an accent silently exempted the line.
 *
 * The two are separate patterns because only the first wants case-insensitivity. Folding them into
 * one `/…/i` would also let the region code match in lower case, and the uppercase requirement is
 * most of what makes `, NY` a state code rather than the second half of a name.
 */
const REMOTE_SEGMENT_RE = /^(?:remote|hybrid|on-?site)$/i;
const CITY_REGION_SEGMENT_RE = /^(\p{L}[\p{L}.'’ -]*),\s*([A-Z]{2})$/u;

/**
 * The 50 US states (rows 1–5), the federal district and the US territories (row 6), then the
 * Canadian provinces and territories (row 7).
 *
 * Written as whitespace-separated text rather than an array of string literals purely for legibility:
 * Prettier puts 69 short string literals on 69 separate lines, which buries the one property that
 * matters here — that this is a closed list and you can see all of it at once.
 */
const REGION_CODES = new Set(
  `AL AK AZ AR CA CO CT DE FL GA
   HI ID IL IN IA KS KY LA ME MD
   MA MI MN MS MO MT NE NV NH NJ
   NM NY NC ND OH OK OR PA RI SC
   SD TN TX UT VT VA WA WV WI WY
   DC PR VI GU AS MP
   AB BC MB NB NL NS NT NU ON PE QC SK YT`.split(/\s+/)
);

function isLocationSegment(segment: string): boolean {
  if (REMOTE_SEGMENT_RE.test(segment)) return true;
  const match = segment.match(CITY_REGION_SEGMENT_RE);
  return match !== null && REGION_CODES.has(match[2]);
}

/**
 * Is this line nothing but a period — "2021", "Jan 2020 – Present"?
 *
 * Two callers. `headerBlockAt` uses it to gate the fourth line of a header block, and
 * `extractExperienceEntries` to recognise the block that would otherwise name a company after
 * its own dates (WIC-3563 item 5).
 */
function isBarePeriodLine(line: string): boolean {
  const match = line.match(DATE_RANGE_RE) ?? line.match(SINGLE_DATE_RE);
  if (!match) return false;
  return splitSegments(line.replace(match[0], ' ')).length === 0;
}

/**
 * Fold 1–4 consecutive header lines into one entry. The period is lifted out first — it is
 * the only field with an unambiguous pattern — and the remaining text is then split on
 * separators, so `company` is never polluted by the role or the dates.
 *
 * `company` is empty when the block carried nothing but its dates. That is a real outcome, not a
 * failure: callers must decide what a dateline-only block means in context rather than letting it
 * name a company after itself, which is how a bare `2021` became an employer (WIC-3563 item 5).
 */
function buildExperienceEntry(block: string[]): ExperienceEntry {
  let period = '';
  const remainder: string[] = [];

  for (const line of block) {
    if (period) {
      remainder.push(line);
      continue;
    }
    const match = line.match(DATE_RANGE_RE) ?? line.match(SINGLE_DATE_RE);
    if (match) {
      period = match[0].trim();
      remainder.push(line.replace(match[0], ' '));
    } else {
      remainder.push(line);
    }
  }

  const segments = remainder.flatMap(splitSegments);
  // Drop locations so they cannot take the role slot — but never the *first* segment, which is the
  // company. A code like `AB` or `NV` is both a province and a legal suffix, so for a leading
  // segment the employer reading always wins: dropping it would promote the role into `company` and
  // file a role as a phantom company (WIC-3564). Dropping a later one costs at most a `role`, and
  // `ExperienceEntry` has no location field to put it in anyway. Keeping segment 0 unconditionally
  // also subsumes the old "never drop the last segment" fallback — a header whose only content
  // reads as a place still names something, because that place *is* segment 0.
  const fields = segments.filter((s, i) => i === 0 || !isLocationSegment(s));

  return {
    company: fields[0] ?? '',
    role: fields[1] ?? '',
    period,
    bullets: [],
  };
}

/**
 * The header block starting at `lines[i]`, or null if no header starts there.
 *
 * A header is only accepted once a date has been found, either on the line itself or on one of
 * the next two header-shaped lines. That lookahead is what makes the two-line layout work —
 *
 *     Acme Corporation
 *     Senior Software Engineer | Jan 2020 – Present
 *
 * which is the single most common shape in real resumes and which the previous parser read as
 * two separate companies, discarding the role, the dates and every bullet underneath (WIC-3559).
 *
 * The lookahead reaches a fourth line (WIC-3563 item 4) to cover
 *
 *     Acme Corporation
 *     New York, NY
 *     Senior Software Engineer
 *     Jan 2020 – Present
 *
 * but only when that fourth line is a bare period. Accepting any dated line there would fold two
 * adjacent dateless employers plus the second one's role into a single entry — strictly worse than
 * the mis-slotting it set out to fix. A bare dateline cannot be an employer, so it is safe to
 * reach for; a line like `Software Engineer | 2020 – 2022` might be one, so it is not.
 */
const MAX_HEADER_BLOCK = 4;

function headerBlockAt(lines: string[], i: number): string[] | null {
  if (!looksLikeEntryHeader(lines[i])) return null;
  if (hasDatePattern(lines[i])) return [lines[i]];

  const block = [lines[i]];
  for (let k = i + 1; k < Math.min(i + MAX_HEADER_BLOCK, lines.length); k++) {
    const next = lines[k];
    if (isBulletLine(next) || !looksLikeEntryHeader(next)) break;
    if (block.length === MAX_HEADER_BLOCK - 1 && !isBarePeriodLine(next)) break;
    block.push(next);
    if (hasDatePattern(next)) return block;
  }
  return null;
}

export function extractExperienceEntries(parsed: ParsedResume): ExperienceEntry[] {
  const entries: ExperienceEntry[] = [];

  for (const section of parsed.sections) {
    if (!/experience|employment|work/i.test(section.heading)) continue;

    const lines = section.bullets;
    let currentEntry: ExperienceEntry | null = null;
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (isBulletLine(line)) {
        if (currentEntry) currentEntry.bullets.push(stripBulletGlyph(line));
        i++;
        continue;
      }

      const block = headerBlockAt(lines, i);
      if (block) {
        const entry = buildExperienceEntry(block);
        if (!entry.company) {
          // A dateline with no employer on it — a `2021` or `Jan 2020 – Present` stranded under
          // the bullets of the job it belongs to. It used to open an entry named after its own
          // dates, which then reached `addCompanyToCatalog` and filed a date as a company
          // (WIC-3563 item 5). Give the period to the entry above it if that entry has none;
          // keep the text as a bullet if it does, so nothing is dropped.
          if (currentEntry && !currentEntry.period) {
            currentEntry.period = entry.period;
          } else if (currentEntry) {
            currentEntry.bullets.push(stripBulletGlyph(line));
          }
          i += block.length;
          continue;
        }
        if (currentEntry) entries.push(currentEntry);
        currentEntry = entry;
        i += block.length;
        continue;
      }

      if (!currentEntry) {
        // First line of the section with no date anywhere near it: still a header, since a
        // section cannot open with an achievement. Preserves the bare "Acme Corp" shape.
        const first = buildExperienceEntry([line]);
        if (first.company) currentEntry = first;
        i++;
        continue;
      }

      // Unglyphed achievement line, or the wrapped tail of the previous bullet. Either way it
      // is content — attaching it here is what stops it becoming a phantom company.
      currentEntry.bullets.push(stripBulletGlyph(line));
      i++;
    }

    if (currentEntry) entries.push(currentEntry);
  }

  return entries;
}

export function toProjectSlug(company: string): string {
  return company
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function generateProjectMarkdown(entry: ExperienceEntry): string {
  const lines: string[] = [];

  lines.push('---');
  lines.push(`company: ${entry.company}`);
  if (entry.role) lines.push(`role: ${entry.role}`);
  if (entry.period) lines.push(`period: ${entry.period}`);
  lines.push('industry: _[Industry / sector]_');
  lines.push('tech: []');
  lines.push('job_fit: []');
  lines.push('tags: [star, resume, interview, prep]');
  lines.push('---');
  lines.push('');

  const title = entry.role ? `${entry.company} — ${entry.role}` : entry.company;
  lines.push(`# ${title}`);
  if (entry.role && entry.period) {
    lines.push(
      `**Role:** ${entry.role} | **Period:** ${entry.period} | **Industry:** _[Industry / sector]_`
    );
  }
  lines.push('');

  if (entry.bullets.length > 0) {
    lines.push('---');
    lines.push('');
    entry.bullets.forEach((b) => {
      lines.push(`## ⭐ ${b}`);
      lines.push('**Tech:** _[List relevant technologies]_');
      lines.push('');
      lines.push('| | |');
      lines.push('|---|---|');
      lines.push('| **Situation** | _[Describe the context and company challenge]_ |');
      lines.push('| **Task** | _[Describe your responsibility]_ |');
      lines.push(`| **Action** | ${b} |`);
      lines.push('| **Result** | _[Quantify the outcome: metrics, impact, improvements]_ |');
      lines.push('');
    });
  } else {
    lines.push('---');
    lines.push('');
    lines.push('## ⭐ Key Accomplishments');
    lines.push('');
    lines.push('| | |');
    lines.push('|---|---|');
    lines.push('| **Situation** | _[Describe the context and company challenge]_ |');
    lines.push('| **Task** | _[Describe your responsibility]_ |');
    lines.push('| **Action** | _[Describe the specific steps you took]_ |');
    lines.push('| **Result** | _[Quantify the outcome: metrics, impact, improvements]_ |');
  }

  return lines.join('\n');
}

function toDTO(r: typeof resumes.$inferSelect): ResumeDTO {
  return {
    id: r.id,
    fileName: r.fileName,
    fileSize: r.fileSize,
    mimeType: r.mimeType,
    uploadedAt: r.uploadedAt.toISOString(),
    version: r.version,
  };
}

function exportToDTO(e: typeof resumeExports.$inferSelect): ResumeExportDTO {
  return {
    id: e.id,
    resumeId: e.resumeId,
    exportType: e.exportType,
    filePath: e.filePath,
    generatedAt: e.generatedAt.toISOString(),
    metadata: e.metadata as Record<string, unknown> | null,
  };
}

/**
 * WIC-1433 — the key builders live in `project.service`, not here. This
 * function used to interpolate `projects/${slug}/${fileName}` itself, one file
 * away from the namespaced builder it was supposed to match, and drifted out of
 * agreement with it. Import, do not re-derive.
 *
 * The `config` parameter went with the inlined path — `localProjectsDir` reads
 * `dataDir` off `getConfig()` itself.
 *
 * ADR-010 D2 (WIC-2070) — `userId` narrowed to `string`, a forced consequence of
 * `projectFileKey`/`localProjectsDir` requiring an owner. No caller changed:
 * both call sites in `uploadResume` sit after the explicit `if (!userId) throw`
 * that precedes `getOrCreateProjectBySlug`, so `userId` is already narrowed to
 * `string` there. The rest of this file's owner signatures are still optional
 * and belong to a later D2 slice under WIC-2068.
 */
async function writeProjectFile(
  userId: string,
  slug: string,
  fileName: string,
  content: string
): Promise<void> {
  if (isStorageAvailable()) {
    await uploadObject(projectFileKey(userId, slug, fileName), content, 'text/markdown');
  } else {
    const { promises: fs } = await import('node:fs');
    const path = await import('node:path');
    const projectDir = path.join(localProjectsDir(userId), slug);
    await fs.mkdir(projectDir, { recursive: true });
    const filePath = path.join(projectDir, fileName);
    if (!filePath.startsWith(projectDir)) {
      throw new Error('Invalid filename: path traversal detected');
    }
    await fs.writeFile(filePath, content, 'utf-8');
  }
}

export async function uploadResume(
  fileBuffer: Buffer,
  fileName: string,
  mimeType: string,
  userId?: string,
  sessionId?: string | null
): Promise<UploadResumeResult> {
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported file type: ${mimeType}. Only PDF and DOCX are accepted.`);
  }

  // Analytics: server-side event taxonomy (WIC-814, metrics-baseline.md §3.1).
  // `processing_time_ms` is measured from buffer receipt to export write completion.
  const startTime = Date.now();
  // Correlates the three upload legs: `submitted` -> `completed` | `failed`. Declared
  // before the `try` so the `catch` can emit it too. `session_id` is one-to-many over
  // uploads, and `resume_id`/`export_id` are produced *by* the work that may fail, so
  // this is the only id that can appear on all three legs — which is what makes the
  // gap-derived failure KPI (dashboard-spec.md §6) joinable per upload rather than
  // only in aggregate. See WIC-1487.
  const uploadId = ulid();
  const fileType: 'pdf' | 'docx' = mimeType === 'application/pdf' ? 'pdf' : 'docx';
  // `errorStage` tracks pipeline progress so `resume_upload_failed` can report where
  // a failure occurred; it advances as each stage begins.
  let errorStage: ErrorStage = 'upload';

  await track(
    'resume_upload_submitted',
    {
      session_id: sessionId ?? null,
      upload_id: uploadId,
      file_type: fileType,
      file_size_bytes: fileBuffer.length,
    },
    sessionId,
    userId
  );

  try {
    const db = getDb();
    const contentHash = computeContentHash(fileBuffer);

    if (userId) {
      const [existing] = await db
        .select()
        .from(resumes)
        .where(and(eq(resumes.userId, userId), eq(resumes.contentHash, contentHash)))
        .limit(1);

      if (existing) {
        console.log(
          `[resume] Duplicate detected: file="${fileName}" matches existing resumeId="${existing.id}" for user="${userId}"`
        );
        const exports = await db
          .select()
          .from(resumeExports)
          .where(eq(resumeExports.resumeId, existing.id));
        const exportDto = exports.length > 0 ? exportToDTO(exports[0]) : null;

        // The upload funnel still "completes" for a duplicate — emit so funnel/completion
        // KPIs are not undercounted. Section/char metrics are read from stored export metadata.
        const dupMeta = (exportDto?.metadata ?? {}) as {
          sections?: Array<{ bulletCount?: number }>;
          charCount?: number;
        };
        const dupSections = dupMeta.sections ?? [];
        await track(
          'resume_upload_completed',
          {
            session_id: sessionId ?? null,
            upload_id: uploadId,
            resume_id: existing.id,
            export_id: exportDto?.id ?? '',
            file_type: fileType,
            file_size_bytes: fileBuffer.length,
            processing_time_ms: Date.now() - startTime,
            sections_detected: dupSections.length,
            bullets_total: dupSections.reduce((sum, s) => sum + (s.bulletCount ?? 0), 0),
            extracted_char_count: dupMeta.charCount ?? 0,
            is_duplicate: true,
          },
          sessionId,
          userId
        );

        return {
          resume: toDTO(existing),
          export: exportDto!,
          experiences: [],
          education: [],
          skills: [],
          parseDebug: {
            aiAvailable: false,
            usedAI: false,
            sectionCount: 0,
            sectionHeadings: [],
            experienceEntryCount: 0,
            companiesAddedToCatalog: [],
            isDuplicate: true,
          },
        };
      }
    }

    const config = getConfig();
    const resumeId = ulid();
    const ext = mimeType === 'application/pdf' ? '.pdf' : '.docx';
    const storedFileName = `${resumeId}${ext}`;

    let filePath: string;
    if (isStorageAvailable()) {
      filePath = buildObjectKey(userId ?? null, 'resumes', storedFileName);
      await uploadObject(filePath, fileBuffer, mimeType);
    } else {
      const { promises: fs } = await import('node:fs');
      const path = await import('node:path');
      const resumeDir = path.join(config.dataDir, 'resumes');
      await fs.mkdir(resumeDir, { recursive: true });
      filePath = path.join(resumeDir, storedFileName);
      await fs.writeFile(filePath, fileBuffer);
    }

    const [resume] = await db
      .insert(resumes)
      .values({
        id: resumeId,
        userId: userId ?? null,
        fileName,
        fileSize: fileBuffer.length,
        mimeType,
        filePath,
        contentHash,
      })
      .returning();

    // Parse and generate STAR export
    errorStage = 'extraction';
    const rawText = await extractText(fileBuffer, mimeType);
    errorStage = 'parsing';
    const parsed = parseResumeText(rawText);
    errorStage = 'export_generation';
    const starMarkdown = generateStarMarkdown(parsed, fileName);

    const exportId = ulid();
    const exportFileName = `${exportId}_star.md`;

    let exportPath: string;
    if (isStorageAvailable()) {
      exportPath = buildObjectKey(userId ?? null, 'resume-exports', exportFileName);
      await uploadObject(exportPath, Buffer.from(starMarkdown, 'utf-8'), 'text/markdown');
    } else {
      const { promises: fs } = await import('node:fs');
      const path = await import('node:path');
      const resumeDir = path.join(config.dataDir, 'resumes');
      exportPath = path.join(resumeDir, exportFileName);
      await fs.writeFile(exportPath, starMarkdown, 'utf-8');
    }

    const sectionSummary = parsed.sections.map((s) => ({
      heading: s.heading,
      bulletCount: s.bullets.length,
    }));

    const [resumeExport] = await db
      .insert(resumeExports)
      .values({
        id: exportId,
        userId: userId ?? null,
        resumeId,
        exportType: 'star_markdown',
        filePath: exportPath,
        metadata: { sections: sectionSummary, charCount: rawText.length },
      })
      .returning();

    // Analytics: upload + parse + export all succeeded. Emitted here so
    // `processing_time_ms` reflects the receipt→export-write window (baseline §5).
    // The downstream AI/project generation is best-effort and excluded from this timing.
    await track(
      'resume_upload_completed',
      {
        session_id: sessionId ?? null,
        upload_id: uploadId,
        resume_id: resumeId,
        export_id: exportId,
        file_type: fileType,
        file_size_bytes: fileBuffer.length,
        processing_time_ms: Date.now() - startTime,
        sections_detected: parsed.sections.length,
        bullets_total: sectionSummary.reduce((sum, s) => sum + s.bulletCount, 0),
        extracted_char_count: rawText.length,
        is_duplicate: false,
      },
      sessionId,
      userId
    );

    // Generate per-company/project markdown files under projects/{userId}/{slug}/
    // Projects are created as independent entities in the database
    // Try AI parsing first, fall back to heuristic parsing
    let usedAI = false;
    const aiAvailable = isAIParserAvailable();
    const companiesAddedToCatalog: string[] = [];
    let aiError: string | undefined;
    // Hoisted out of the AI branch so the response can return what the AI actually
    // extracted. It used to be branch-local, so a successful AI parse was written to the
    // project files and then thrown away for the reply — the client got the heuristic
    // output regardless (WIC-3559).
    let aiResult: AIParseResult | null = null;

    const sectionHeadings = parsed.sections.map((s) => s.heading);
    const rawLineCount = rawText.split('\n').filter((l) => l.trim().length > 0).length;
    console.log(
      `[resume] Upload: file="${fileName}" sections=${parsed.sections.length} headings=[${sectionHeadings.join(', ')}] rawTextLen=${rawText.length} lineCount=${rawLineCount} aiAvailable=${aiAvailable}`
    );

    if (aiAvailable) {
      try {
        aiResult = await parseResumeWithAI(rawText);
        console.log(`[resume] AI result: projects=${aiResult?.projects.length ?? 0}`);
      } catch (err) {
        aiError = err instanceof Error ? err.message : String(err);
        console.error('[resume] AI parse API call failed:', aiError);
      }

      if (aiResult && aiResult.projects.length > 0) {
        const safeBase = fileName
          .split(/[/\\]/)
          .pop()!
          .replace(/\.[^.]+$/, '')
          .replace(/[^a-zA-Z0-9._-]/g, '_');

        for (const aiProject of aiResult.projects) {
          // Catalog write is always attempted — project file write is best-effort.
          // Separating them so an R2 write failure doesn't prevent catalog updates.
          try {
            // WIC-1434 — a resume-derived project is filed under its owner. With
            // no `sub` claim there is no owner, and the slug lookup used to
            // resolve globally: this user's STAR content was filed into whichever
            // user already held the company slug. Throwing here reproduces what
            // `createProject` already did on the create branch — the catch below
            // logs it and the upload still succeeds, project write skipped.
            if (!userId) {
              throw new AppError(
                'BAD_REQUEST',
                'userId is required to file a resume-derived project',
                undefined,
                400
              );
            }
            const slug = toProjectSlug(aiProject.company) || resumeId;
            const project = await getOrCreateProjectBySlug(slug, aiProject.company, userId);
            await addCompanyToCatalog(aiProject.company, userId);
            companiesAddedToCatalog.push(aiProject.company);
            console.log(
              `[resume] AI: catalog updated company="${aiProject.company}" slug="${project.slug}"`
            );
            const projectMarkdown = generateAIProjectMarkdown(aiProject);
            await writeProjectFile(userId, project.slug, `${safeBase}.md`, projectMarkdown);
          } catch (err) {
            console.error(
              `[resume] AI: failed to process company="${aiProject.company}":`,
              err instanceof Error ? err.message : err
            );
          }
        }
        usedAI = companiesAddedToCatalog.length > 0;
      } else if (!aiError) {
        console.log('[resume] AI returned 0 projects, falling back to heuristic');
      }
    } else {
      console.log(
        '[resume] AI parser not available — ANTHROPIC_API_KEY not set as Cloudflare Workers secret'
      );
    }

    const experienceEntries = extractExperienceEntries(parsed);
    console.log(
      `[resume] Heuristic experience entries: ${experienceEntries.length} — companies: [${experienceEntries.map((e) => e.company).join(', ')}]`
    );

    if (!usedAI) {
      if (experienceEntries.length === 0) {
        console.warn(
          '[resume] No experience entries extracted by heuristic parser. Check resume section headings match: experience|work experience|employment'
        );
      }
      for (const entry of experienceEntries) {
        const slug = toProjectSlug(entry.company) || resumeId;
        console.log(`[resume] Heuristic: processing company="${entry.company}" slug="${slug}"`);
        try {
          // WIC-1434 — see the AI path above; same owner requirement.
          if (!userId) {
            throw new AppError(
              'BAD_REQUEST',
              'userId is required to file a resume-derived project',
              undefined,
              400
            );
          }
          const project = await getOrCreateProjectBySlug(slug, entry.company, userId);
          await addCompanyToCatalog(entry.company, userId);
          companiesAddedToCatalog.push(entry.company);
          console.log(
            `[resume] Heuristic: catalog updated for company="${entry.company}" projectId="${project.id}"`
          );
          const projectMarkdown = generateProjectMarkdown(entry);
          const safeBase = fileName
            .split(/[/\\]/)
            .pop()!
            .replace(/\.[^.]+$/, '')
            .replace(/[^a-zA-Z0-9._-]/g, '_');
          await writeProjectFile(userId, project.slug, `${safeBase}.md`, projectMarkdown);
        } catch (err) {
          console.error(
            `[resume] Heuristic: failed to process company="${entry.company}":`,
            err instanceof Error ? err.message : err
          );
        }
      }
    }

    console.log(
      `[resume] Upload complete: usedAI=${usedAI} companiesAdded=${companiesAddedToCatalog.length} [${companiesAddedToCatalog.join(', ')}]`
    );

    // Pass rawText and userId so extraction.service has full context without re-reading R2.
    enqueueChange('resume', resumeId, 'created', { rawText, userId: userId ?? null });
    // Flush immediately to process catalog changes before response.
    // The debounced timer won't survive in serverless environments.
    await flush();

    const education: string[] = [];
    const skills: string[] = [];
    for (const section of parsed.sections) {
      if (/education/i.test(section.heading)) {
        education.push(...section.bullets);
      } else if (/skills/i.test(section.heading)) {
        skills.push(...section.bullets);
      }
    }

    // Report the richer of the two parses. When the AI path ran, its projects carry the role,
    // period and per-bullet STAR detail that the heuristic can only approximate, and they are
    // the same records written to the project files — so the reply now agrees with what was
    // actually filed instead of contradicting it.
    const aiExperiences =
      usedAI && aiResult
        ? aiResult.projects.map((p) => ({
            company: p.company,
            role: p.role ?? '',
            period: p.period ?? '',
            bullets: (p.accomplishments ?? [])
              .map((a) => (a.title || a.action || '').trim())
              .filter((b) => b.length > 0),
          }))
        : null;

    const aiSkills = usedAI && aiResult ? (aiResult.skills ?? []).filter((s) => s.trim()) : [];
    // Reported separately from `experienceSource`: skills fall back to the heuristic on their own,
    // so an AI parse that returned no skills ships AI experiences next to heuristic skills.
    const usedAiSkills = aiSkills.length > 0;

    const parseDebug: ParseDebugInfo = {
      aiAvailable,
      usedAI,
      sectionCount: parsed.sections.length,
      sectionHeadings,
      experienceEntryCount: experienceEntries.length,
      companiesAddedToCatalog,
      experienceSource: aiExperiences ? 'ai' : 'heuristic',
      skillsSource: usedAiSkills ? 'ai' : 'heuristic',
      ...(aiError ? { aiError } : {}),
    };

    return {
      resume: toDTO(resume),
      export: exportToDTO(resumeExport),
      experiences:
        aiExperiences ??
        experienceEntries.map((e) => ({
          company: e.company,
          role: e.role,
          period: e.period,
          bullets: e.bullets,
        })),
      education,
      skills: usedAiSkills ? aiSkills : skills,
      parseDebug,
    };
  } catch (err) {
    // Analytics: emit failure with the stage reached, then re-raise so callers
    // and the route error handler behave exactly as before instrumentation.
    const errorCode = err instanceof Error ? err.message : String(err);
    await track(
      'resume_upload_failed',
      {
        session_id: sessionId ?? null,
        upload_id: uploadId,
        file_type: fileType,
        error_code: errorCode,
        error_stage: errorStage,
      },
      sessionId,
      userId
    );
    throw err;
  }
}

/**
 * List the caller's resumes.
 *
 * `userId` is `string`, not `string | undefined` (ADR-010 D2, WIC-2071). The where clause used to
 * be `userId ? eq(resumes.userId, userId) : undefined`, and drizzle reads `undefined` as *no*
 * predicate rather than a narrow one — so an absent owner listed **every tenant's** resumes.
 * That is the fail-**open** shape. Requiring the owner deletes the branch instead of repairing
 * it, per ADR-010's fail-closed posture, leaving nothing to reintroduce.
 *
 * Deliberately *not* repaired to `isNull(resumes.userId)`. `resumes.user_id` is nullable
 * (`schema.ts:77`) and the `userId ?? null` insert paths at `:574`/`:615` are live, so an
 * `isNull()` fallback would be a real reading — of somebody else's anonymous rows. Anonymous
 * resumes are not this endpoint's business; absence is an error, not a narrower query.
 */
export async function listResumes(userId: string): Promise<ResumeDTO[]> {
  // Belt and braces with the required type, per `getOrCreateProjectBySlug` (WIC-2070). The type
  // is not the mechanism: `tsc` accepts a reintroduced `userId ?? undefined` at the call site,
  // and the value arrives from a JWT `sub` claim that can be absent at runtime.
  if (!userId) {
    throw new AppError('BAD_REQUEST', 'userId is required to list resumes', undefined, 400);
  }

  const db = getDb();
  const allResumes = await db
    .select()
    .from(resumes)
    .where(eq(resumes.userId, userId))
    .orderBy(resumes.uploadedAt);
  return allResumes.map(toDTO);
}

/**
 * List one resume's exports, after proving the resume belongs to the caller.
 *
 * `userId` is `string`, not `string | undefined` (ADR-010 D2, WIC-2071). The ownership probe used
 * to be `userId ? and(eq(resumes.id, resumeId), eq(resumes.userId, userId)) : eq(resumes.id,
 * resumeId)` — the `userId ? and(idTerm, ownerTerm) : idTerm` idiom that
 * `resume-variant.service.ts:55` names as the WIC-1482 / WIC-1500 defect. Note the fallback still
 * *looks* scoped, because the id term survives; what it drops is the owner term, so an absent
 * owner turns a caller-supplied `resumeId` into an IDOR read of any tenant's exports. A
 * `: undefined` grep does not find this shape — match on the fallback, not the literal.
 *
 * The exports read below is keyed on `resumeId` alone and is safe only because this probe threw
 * first. That is the whole tenancy guarantee of this function, which is why the owner term is not
 * optional.
 */
export async function listResumeExports(
  resumeId: string,
  userId: string
): Promise<ResumeExportDTO[]> {
  if (!userId) {
    throw new AppError('BAD_REQUEST', 'userId is required to list resume exports', undefined, 400);
  }

  const db = getDb();

  const resumeWhere = and(eq(resumes.id, resumeId), eq(resumes.userId, userId));
  const resume = await db.select().from(resumes).where(resumeWhere).limit(1);
  if (resume.length === 0) {
    throw new NotFoundError('Resume');
  }

  const exports = await db.select().from(resumeExports).where(eq(resumeExports.resumeId, resumeId));

  return exports.map(exportToDTO);
}

/**
 * Read one export of one resume, after proving the resume belongs to the caller.
 *
 * `userId` is `string`, not `string | undefined` (ADR-010 D2, WIC-2072). The sibling of
 * `listResumeExports`, which slice 2 (WIC-2071) closed for the same reason: the deleted `:
 * eq(resumes.id, resumeId)` fallback dropped the owner term, and the export read below is keyed on
 * `exportId` alone, so this probe is the entire tenancy guarantee of the function. Not repaired to
 * `isNull()` — `resumes.user_id` is nullable (`schema.ts:77`) with live `userId ?? null` insert
 * paths, so that reading would disclose somebody else's anonymous resumes.
 */
export async function getResumeExport(
  resumeId: string,
  exportId: string,
  userId: string
): Promise<ResumeExportDTO> {
  // Belt and braces with the required type, per `getOrCreateProjectBySlug` (WIC-2070).
  if (!userId) {
    throw new AppError('BAD_REQUEST', 'userId is required to read a resume export', undefined, 400);
  }

  const db = getDb();

  const resumeWhere = and(eq(resumes.id, resumeId), eq(resumes.userId, userId));
  const resume = await db.select().from(resumes).where(resumeWhere).limit(1);
  if (resume.length === 0) {
    throw new NotFoundError('Resume');
  }

  const [exp] = await db
    .select()
    .from(resumeExports)
    .where(eq(resumeExports.id, exportId))
    .limit(1);

  if (!exp || exp.resumeId !== resumeId) {
    throw new NotFoundError('Resume export');
  }

  return exportToDTO(exp);
}

/**
 * Delete one resume, along with its stored file.
 *
 * `userId` is `string`, not `string | undefined` (ADR-010 D2, WIC-2072). The deleted `:
 * eq(resumes.id, resumeId)` fallback dropped the owner term from the read that authorises this
 * DELETE — and the blast radius is wider than the row: `resume.filePath` from that read is handed
 * to `deleteObject`/`fs.unlink` below, so an absent owner destroyed another tenant's **file in
 * object storage** as well, which no database rollback recovers. Absence is an error here.
 */
export async function deleteResume(resumeId: string, userId: string): Promise<void> {
  // Belt and braces with the required type, per `getOrCreateProjectBySlug` (WIC-2070).
  if (!userId) {
    throw new AppError('BAD_REQUEST', 'userId is required to delete a resume', undefined, 400);
  }

  const db = getDb();
  const whereClause = and(eq(resumes.id, resumeId), eq(resumes.userId, userId));
  const [resume] = await db.select().from(resumes).where(whereClause).limit(1);
  if (!resume) throw new NotFoundError('Resume');

  if (isStorageAvailable()) {
    await deleteObject(resume.filePath).catch(() => null);
  } else {
    const { promises: fs } = await import('node:fs');
    await fs.unlink(resume.filePath).catch(() => null);
  }

  const exports = await db.select().from(resumeExports).where(eq(resumeExports.resumeId, resumeId));
  for (const exp of exports) {
    if (isStorageAvailable()) {
      await deleteObject(exp.filePath).catch(() => null);
    } else {
      const { promises: fs } = await import('node:fs');
      await fs.unlink(exp.filePath).catch(() => null);
    }
  }

  await db.delete(resumes).where(eq(resumes.id, resumeId));
}

/**
 * Mint a time-limited signed URL for one resume's stored file.
 *
 * `userId` is `string`, not `string | undefined` (ADR-010 D2, WIC-2072). The deleted `:
 * eq(resumes.id, resumeId)` fallback dropped the owner term, and this read is the only check
 * standing between a caller-supplied `resumeId` and a signed URL for the underlying object. That
 * makes the fail-open branch worse than an ordinary IDOR read: it minted a **bearer credential**,
 * valid for an hour and usable without any further authentication, over another tenant's file.
 */
export async function getResumeDownloadUrl(
  resumeId: string,
  userId: string
): Promise<{ url: string; expiresAt: string }> {
  // Belt and braces with the required type, per `getOrCreateProjectBySlug` (WIC-2070).
  if (!userId) {
    throw new AppError(
      'BAD_REQUEST',
      'userId is required to get a resume download URL',
      undefined,
      400
    );
  }

  const db = getDb();
  const whereClause = and(eq(resumes.id, resumeId), eq(resumes.userId, userId));
  const [resume] = await db.select().from(resumes).where(whereClause).limit(1);
  if (!resume) throw new NotFoundError('Resume');

  const { getSignedUrl } = await import('./storage.service.js');
  const expiresInSeconds = 3600;
  const url = await getSignedUrl(resume.filePath, expiresInSeconds);
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
  return { url, expiresAt };
}
