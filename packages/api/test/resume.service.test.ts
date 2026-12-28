import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseResumeText,
  generateStarMarkdown,
  extractExperienceEntries,
  generateProjectMarkdown,
  toProjectSlug,
  addCompanyToCatalog,
  isBulletLine,
} from '../src/services/resume.service.js';

vi.mock('../src/db/client.js', () => ({
  getDb: vi.fn(),
}));

import { getDb } from '../src/db/client.js';

describe('parseResumeText', () => {
  it('splits text into sections by heading keywords', () => {
    const text = `John Doe
Software Engineer

Experience
Acme Corp - Senior Dev 2022-2024
- Built microservices
- Led team of 5

Education
MIT - BS Computer Science 2018

Skills
TypeScript, Node.js, PostgreSQL`;

    const result = parseResumeText(text);
    expect(result.sections.length).toBeGreaterThanOrEqual(3);

    const expSection = result.sections.find((s) => /experience/i.test(s.heading));
    expect(expSection).toBeDefined();
    expect(expSection!.bullets.length).toBeGreaterThan(0);

    const eduSection = result.sections.find((s) => /education/i.test(s.heading));
    expect(eduSection).toBeDefined();
  });

  it('handles text with no recognized section headings', () => {
    const text = `Just some random text\nWithout any sections\nHere`;
    const result = parseResumeText(text);
    expect(result.sections.length).toBeGreaterThanOrEqual(1);
    expect(result.rawText).toBe(text);
  });

  it('filters empty lines', () => {
    const text = `Experience\n\n\nSome job\n\n- Did stuff\n`;
    const result = parseResumeText(text);
    const section = result.sections.find((s) => /experience/i.test(s.heading));
    expect(section).toBeDefined();
    expect(section!.bullets.every((b) => b.length > 0)).toBe(true);
  });

  it('normalizes internal whitespace before heading match — double-space in "PROFESSIONAL  EXPERIENCE"', () => {
    const text = `PROFESSIONAL  EXPERIENCE\nAcme Corp - Dev 2022-2024\n- Built things`;
    const result = parseResumeText(text);
    const section = result.sections.find((s) => /professional\s+experience/i.test(s.heading));
    expect(section).toBeDefined();
    expect(section!.bullets).toHaveLength(2);
  });

  it.each([
    ['professional experience', 'PROFESSIONAL EXPERIENCE'],
    ['work history', 'Work History'],
    ['career history', 'Career History'],
    ['employment history', 'Employment History'],
  ])('recognizes "%s" heading keyword', (_keyword, heading) => {
    const text = `${heading}\nAcme Corp\n- Did stuff`;
    const result = parseResumeText(text);
    const section = result.sections.find((s) => s.heading.toLowerCase() === heading.toLowerCase());
    expect(section).toBeDefined();
    expect(section!.bullets.length).toBeGreaterThan(0);
  });
});

describe('generateStarMarkdown', () => {
  it('includes STAR headers for experience sections', () => {
    const parsed = {
      rawText: '',
      sections: [
        {
          heading: 'Work Experience',
          bullets: [
            'Acme Corp - Senior Engineer 2022-2024',
            '- Built microservices architecture',
            '- Reduced latency by 40%',
          ],
        },
      ],
    };

    const markdown = generateStarMarkdown(parsed, 'resume.pdf');
    expect(markdown).toContain('**Situation:**');
    expect(markdown).toContain('**Task:**');
    expect(markdown).toContain('**Action:**');
    expect(markdown).toContain('**Result:**');
    expect(markdown).toContain('Built microservices architecture');
    expect(markdown).toContain('Reduced latency by 40%');
  });

  it('outputs plain bullets for non-experience sections', () => {
    const parsed = {
      rawText: '',
      sections: [
        {
          heading: 'Skills',
          bullets: ['TypeScript', 'Node.js'],
        },
      ],
    };

    const markdown = generateStarMarkdown(parsed, 'resume.pdf');
    expect(markdown).toContain('## Skills');
    expect(markdown).not.toContain('**Situation:**');
    expect(markdown).toContain('- TypeScript');
  });

  it('includes file name in heading', () => {
    const parsed = { rawText: '', sections: [] };
    const markdown = generateStarMarkdown(parsed, 'my-resume.pdf');
    expect(markdown).toContain('my-resume.pdf');
  });

  // WIC-3559 — the export recognised only `-`, `•` and `*`, so a resume using any other list
  // glyph rendered every bullet as its own `###` job header with placeholder STAR rows under it.
  it('renders non-ASCII list glyphs as action bullets, not as job headers', () => {
    const parsed = {
      rawText: '',
      sections: [
        {
          heading: 'Work Experience',
          bullets: [
            'Acme Corp | Senior Engineer | Jan 2020 - Present',
            '▪ Built microservices architecture',
            '\uF0B7 Reduced latency by 40%',
          ],
        },
      ],
    };

    const markdown = generateStarMarkdown(parsed, 'resume.pdf');
    expect(markdown).toContain('### Acme Corp | Senior Engineer | Jan 2020 - Present');
    expect(markdown).not.toContain('### ▪ Built microservices architecture');
    expect(markdown).toContain('- Built microservices architecture');
    expect(markdown).toContain('- Reduced latency by 40%');
  });
});

describe('extractExperienceEntries', () => {
  it('parses entries with pipe-delimited company, role, and period', () => {
    const parsed = parseResumeText(
      `Experience\nAcme Corp | Senior Engineer | 2021-2023\n- Built APIs\n- Led migrations`
    );
    const entries = extractExperienceEntries(parsed);
    expect(entries).toHaveLength(1);
    expect(entries[0].company).toBe('Acme Corp');
    expect(entries[0].role).toBe('Senior Engineer');
    expect(entries[0].period).toBe('2021-2023');
    expect(entries[0].bullets).toEqual(['Built APIs', 'Led migrations']);
  });

  it('handles entry with no delimiter — company name only', () => {
    const parsed = parseResumeText(`Experience\nAcme Corp\n- Did something`);
    const entries = extractExperienceEntries(parsed);
    expect(entries).toHaveLength(1);
    expect(entries[0].company).toBe('Acme Corp');
    expect(entries[0].role).toBe('');
    expect(entries[0].period).toBe('');
  });

  it('handles entry with 0 bullets', () => {
    const parsed = parseResumeText(`Experience\nAcme Corp | Dev | 2020`);
    const entries = extractExperienceEntries(parsed);
    expect(entries).toHaveLength(1);
    expect(entries[0].bullets).toHaveLength(0);
  });

  it('returns empty array when no experience section exists', () => {
    const parsed = parseResumeText(`Skills\nTypeScript\nNode.js`);
    const entries = extractExperienceEntries(parsed);
    expect(entries).toHaveLength(0);
  });

  it('parses multiple entries within one section', () => {
    const parsed = parseResumeText(
      `Experience\nAcme Corp | Dev | 2022\n- Shipped features\nBeta Inc | Lead | 2020\n- Managed team`
    );
    const entries = extractExperienceEntries(parsed);
    expect(entries).toHaveLength(2);
    expect(entries[0].company).toBe('Acme Corp');
    expect(entries[1].company).toBe('Beta Inc');
  });
});

/**
 * WIC-3559 — a PDF resume yielded nothing but company names.
 *
 * The parser recognised exactly one layout: company, role and dates pipe-delimited on a single
 * line, with every bullet prefixed by `-`, `•`, `*` or `·`. Every other real-world shape
 * degraded the same way: the role, the period and all of the bullets were dropped, and each
 * orphaned bullet line was promoted to a company of its own. These pin the shapes that failed.
 */
describe('extractExperienceEntries — real-world resume layouts (WIC-3559)', () => {
  it('folds a two-line company / role+dates header into one entry', () => {
    const parsed = parseResumeText(
      `PROFESSIONAL EXPERIENCE
Acme Corporation
Senior Software Engineer | Jan 2020 - Present
• Led migration of the monolith to microservices
• Mentored 5 engineers`
    );
    const entries = extractExperienceEntries(parsed);

    expect(entries).toHaveLength(1);
    expect(entries[0].company).toBe('Acme Corporation');
    expect(entries[0].role).toBe('Senior Software Engineer');
    expect(entries[0].period).toBe('Jan 2020 - Present');
    expect(entries[0].bullets).toEqual([
      'Led migration of the monolith to microservices',
      'Mentored 5 engineers',
    ]);
  });

  it('does not emit a phantom company per role line across multiple jobs', () => {
    const parsed = parseResumeText(
      `PROFESSIONAL EXPERIENCE
Acme Corporation
Senior Software Engineer | Jan 2020 - Present
• Led migration of the monolith to microservices
Globex Inc
Software Engineer, Jun 2017 - Dec 2019
• Built a billing pipeline`
    );
    const entries = extractExperienceEntries(parsed);

    expect(entries.map((e) => e.company)).toEqual(['Acme Corporation', 'Globex Inc']);
    expect(entries[1].role).toBe('Software Engineer');
    expect(entries[1].period).toBe('Jun 2017 - Dec 2019');
    expect(entries[1].bullets).toEqual(['Built a billing pipeline']);
  });

  it.each([
    ['▪ square', '▪'],
    ['◦ hollow', '◦'],
    ['● filled', '●'],
    ['‣ triangular', '‣'],
    ['→ arrow', '→'],
    ['– en dash', '–'],
    ['U+F0B7 Word symbol-font bullet', '\uF0B7'],
  ])('attaches bullets introduced by %s', (_label, glyph) => {
    const parsed = parseResumeText(
      `EXPERIENCE
Acme Corporation | Senior Software Engineer | Jan 2020 - Present
${glyph} Led migration of the monolith to microservices
${glyph} Mentored 5 engineers`
    );
    const entries = extractExperienceEntries(parsed);

    expect(entries).toHaveLength(1);
    expect(entries[0].bullets).toEqual([
      'Led migration of the monolith to microservices',
      'Mentored 5 engineers',
    ]);
  });

  it('treats unglyphed achievement lines as bullets, not as new companies', () => {
    const parsed = parseResumeText(
      `EXPERIENCE
Acme Corporation | Senior Software Engineer | Jan 2020 - Present
Led migration of the monolith to microservices
Mentored 5 engineers on the platform team`
    );
    const entries = extractExperienceEntries(parsed);

    expect(entries).toHaveLength(1);
    expect(entries[0].company).toBe('Acme Corporation');
    expect(entries[0].bullets).toEqual([
      'Led migration of the monolith to microservices',
      'Mentored 5 engineers on the platform team',
    ]);
  });

  it('does not open a new entry on capitalised prose that merely mentions a year', () => {
    const parsed = parseResumeText(
      `EXPERIENCE
Acme Corporation | Senior Software Engineer | Jan 2020 - Present
• Shipped the v2 API
Promoted to Staff Engineer in 2021`
    );
    const entries = extractExperienceEntries(parsed);

    expect(entries).toHaveLength(1);
    expect(entries[0].bullets).toContain('Promoted to Staff Engineer in 2021');
  });

  /**
   * Known remaining gap, pinned rather than fixed — re-deferred under WIC-3563 (item 1).
   *
   * `extractText` joins same-line pdfjs text runs with a single space, so a right-aligned
   * column layout flattens to "Company   Dates" / "Role   City, ST" with nothing marking the
   * column boundary. Company, period and every bullet come out right; the role line carries no
   * date, so the date-carrier lookahead cannot reach it and it lands as the first bullet.
   *
   * Nothing is lost — it is mis-slotted, not dropped — and the two candidate fixes were both
   * rejected as unvalidatable here: absorbing the line as a role risks eating an unglyphed
   * first bullet, and recovering the boundary properly means emitting a separator from the
   * x-gap in `extractText`, which changes text extraction for every PDF and cannot be
   * exercised without a PDF writer in the toolchain. This test states the current contract so
   * a future fix has a target.
   *
   * WIC-3563 re-examined it alongside the four edge cases it did close and reached the same
   * conclusion for the same reason: the fix is in `extractText`, not in the entry heuristic, so
   * it changes text extraction for *every* PDF — and `devDependencies` still has no PDF writer
   * to build a fixture corpus with, only `pdfjs-dist` for reading. Shipping an x-gap threshold
   * tuned against hand-written strings rather than real PDF output would be an unvalidated guess
   * at the one layer every other parse depends on. The prerequisite is the fixture corpus; the
   * fix is gated on it, not on the heuristic work.
   */
  it('column layout: company, period and bullets are right; the role lands as a bullet', () => {
    const parsed = parseResumeText(
      `PROFESSIONAL EXPERIENCE
Acme Corporation Jan 2020 - Present
Senior Software Engineer New York, NY
• Led migration of the monolith to microservices
Globex Inc Jun 2017 - Dec 2019
Software Engineer Boston, MA
• Built a billing pipeline`
    );
    const entries = extractExperienceEntries(parsed);

    // Two companies, not four — the role lines no longer become phantom employers.
    expect(entries.map((e) => e.company)).toEqual(['Acme Corporation', 'Globex Inc']);
    expect(entries[0].period).toBe('Jan 2020 - Present');
    expect(entries[1].period).toBe('Jun 2017 - Dec 2019');
    // The gap: the role is preserved, but as a bullet rather than in `role`.
    expect(entries[0].role).toBe('');
    expect(entries[0].bullets).toEqual([
      'Senior Software Engineer New York, NY',
      'Led migration of the monolith to microservices',
    ]);
  });

  it('keeps the period out of the company and role fields', () => {
    const parsed = parseResumeText(
      `EXPERIENCE\nAcme Corporation - Senior Software Engineer 2022-2024\n• Shipped the v2 API`
    );
    const entries = extractExperienceEntries(parsed);

    expect(entries[0].company).toBe('Acme Corporation');
    expect(entries[0].role).toBe('Senior Software Engineer');
    expect(entries[0].period).toBe('2022-2024');
  });
});

/**
 * WIC-3563 — the four heuristic edge cases WIC-3559's QA and Code Review gates found, judged
 * non-blocking and deliberately deferred. None of them dropped data; each was a mis-slotting or a
 * phantom row. The fifth (right-aligned column layout, item 1) stays deferred and keeps its own
 * pinned test above — the fix is in `extractText`, not here.
 *
 * Each block states the decision it pins, so a later reader can tell a fixed case from one that
 * is deliberately still this way.
 */
describe('heuristic parser — deferred edge cases (WIC-3563)', () => {
  describe('item 2 — a bullet glyph glued to its text', () => {
    it('classifies a glued glyph as a bullet', () => {
      expect(isBulletLine('•Led team')).toBe(true);
      expect(isBulletLine('Shipped v2')).toBe(true);
      expect(isBulletLine('▪Mentored 5 engineers')).toBe(true);
      // The spaced form keeps working.
      expect(isBulletLine('• Led team')).toBe(true);
    });

    /**
     * The glued branch requires a *letter* after the glyph, so a leading signed number stays
     * prose. Were it `\S`, "-40% p95 latency" would be read as a bullet and the strip would eat
     * the minus sign, turning a reduction into an increase.
     */
    it('does not classify a leading signed number as a bullet', () => {
      expect(isBulletLine('-40% p95 latency')).toBe(false);
      expect(isBulletLine('-2.5x throughput')).toBe(false);
    });

    it('does not classify a bare glyph line or a plain header as a bullet', () => {
      expect(isBulletLine('•')).toBe(false);
      expect(isBulletLine('Senior Software Engineer')).toBe(false);
      expect(isBulletLine('Acme Corporation | Dev | 2020')).toBe(false);
    });

    /**
     * The symptom that made this worth fixing. `generateStarMarkdown` reads the same bullet
     * classification, so while the glued form failed it the line became a `###` STAR header with
     * placeholder Situation/Task/Result rows under it — the opposite of the `startsWith('•')`
     * behaviour it replaced.
     */
    it('renders a glued bullet as an action bullet, not a STAR header', () => {
      const parsed = {
        rawText: '',
        sections: [
          {
            heading: 'Work Experience',
            bullets: ['Acme Corp | Dev | 2020', '•Led team', 'Shipped v2'],
          },
        ],
      };

      const markdown = generateStarMarkdown(parsed, 'resume.pdf');
      expect(markdown).toContain('### Acme Corp | Dev | 2020');
      expect(markdown).not.toContain('### •Led team');
      expect(markdown).not.toContain('### Shipped v2');
      expect(markdown).toContain('- Led team');
      expect(markdown).toContain('- Shipped v2');
    });

    it('attaches glued bullets to the entry above them', () => {
      const parsed = parseResumeText(
        `EXPERIENCE
Acme Corporation | Senior Engineer | Jan 2020 - Present
•Led migration of the monolith to microservices
•Mentored 5 engineers`
      );
      const entries = extractExperienceEntries(parsed);

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].bullets).toEqual([
        'Led migration of the monolith to microservices',
        'Mentored 5 engineers',
      ]);
    });

    /**
     * The one behaviour change outside the export: a glued bullet standing before any employer
     * used to be promoted to a company of its own. It is now treated exactly as the spaced form
     * already was — a bullet with no entry to attach to. Asserted as a *pair* so the two forms
     * cannot drift apart again.
     */
    it('treats a glued leading orphan bullet exactly as a spaced one', () => {
      const body = `Acme Corporation | Senior Engineer | Jan 2020 - Present`;
      const glued = extractExperienceEntries(parseResumeText(`EXPERIENCE\n•Led team\n${body}`));
      const spaced = extractExperienceEntries(parseResumeText(`EXPERIENCE\n• Led team\n${body}`));

      expect(glued).toEqual(spaced);
      expect(glued.map((e) => e.company)).toEqual(['Acme Corporation']);
    });
  });

  describe('item 4 — a four-line header block', () => {
    it('folds company / location / role / dates into one entry', () => {
      const parsed = parseResumeText(
        `PROFESSIONAL EXPERIENCE
Acme Corporation
New York, NY
Senior Software Engineer
Jan 2020 - Present
• Led migration of the monolith to microservices`
      );
      const entries = extractExperienceEntries(parsed);

      // Was two entries: a dateless "Acme Corporation", then a phantom "New York, NY" carrying
      // the role, the period and every bullet.
      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].role).toBe('Senior Software Engineer');
      expect(entries[0].period).toBe('Jan 2020 - Present');
      expect(entries[0].bullets).toEqual(['Led migration of the monolith to microservices']);
    });

    it('folds a four-line header whose extra line is not a location', () => {
      const parsed = parseResumeText(
        `PROFESSIONAL EXPERIENCE
Acme Corporation
Senior Software Engineer
Platform Engineering Team
Jan 2020 - Present
• Led migration of the monolith to microservices`
      );
      const entries = extractExperienceEntries(parsed);

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].role).toBe('Senior Software Engineer');
      expect(entries[0].period).toBe('Jan 2020 - Present');
    });

    it('still folds the three-line shape the fourth line did not disturb', () => {
      const parsed = parseResumeText(
        `PROFESSIONAL EXPERIENCE
Acme Corporation
Senior Software Engineer
Jan 2020 - Present
• Led migration of the monolith to microservices`
      );
      const entries = extractExperienceEntries(parsed);

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].role).toBe('Senior Software Engineer');
      expect(entries[0].period).toBe('Jan 2020 - Present');
    });

    it('folds a four-line header whose location is a bare "Remote"', () => {
      const parsed = parseResumeText(
        `PROFESSIONAL EXPERIENCE
Acme Corporation
Remote
Senior Software Engineer
Jan 2020 - Present`
      );
      const entries = extractExperienceEntries(parsed);

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].role).toBe('Senior Software Engineer');
    });

    /**
     * The location filter must not eat a company name. A corporate suffix is three or more
     * characters, so it never reads as a state code; the uppercase requirement is most of what
     * separates `, NY` from the second half of a name.
     */
    it.each([
      ['a comma-suffixed company', 'Acme, Inc | Senior Engineer | 2020', 'Acme, Inc'],
      ['a two-name firm', 'Smith, Johnson & Co | Analyst | 2020', 'Smith, Johnson & Co'],
      ['a lower-case two-letter tail', 'Vega, io | Engineer | 2020', 'Vega, io'],
    ])('keeps %s as the company', (_label, header, company) => {
      const entries = extractExperienceEntries(parseResumeText(`EXPERIENCE\n${header}`));

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe(company);
    });

    /**
     * WIC-3564. The first cut of the filter accepted any two uppercase letters as a state code,
     * which is also the shape of a non-US legal suffix. `Globex, SA` was therefore dropped as a
     * location and "Senior Engineer" promoted into the `company` slot — a *role* filed as a
     * phantom company, the bug class WIC-3559 and item 5 exist to prevent.
     */
    it.each([['SA'], ['SL'], ['SE'], ['BV'], ['AG'], ['OY'], ['GP'], ['KK']])(
      'keeps a company whose legal suffix is "%s"',
      (suffix) => {
        const entries = extractExperienceEntries(
          parseResumeText(`EXPERIENCE\nGlobex, ${suffix}\nSenior Engineer | Jan 2020 - Present`)
        );

        expect(entries).toHaveLength(1);
        expect(entries[0].company).toBe(`Globex, ${suffix}`);
        expect(entries[0].role).toBe('Senior Engineer');
      }
    );

    /**
     * `AB`/`NV`/`AS` are a province *and* a legal suffix (aktiebolag, naamloze vennootschap,
     * aksjeselskap), so the string alone cannot decide. The company slot is protected by position
     * instead — segment 0 is never dropped — so the collision costs at most a `role`.
     */
    it.each([['AB'], ['NV'], ['AS']])(
      'keeps a leading "%s" segment as the company despite the region-code collision',
      (suffix) => {
        const entries = extractExperienceEntries(
          parseResumeText(`EXPERIENCE\nGlobex, ${suffix}\nSenior Engineer | Jan 2020 - Present`)
        );

        expect(entries).toHaveLength(1);
        expect(entries[0].company).toBe(`Globex, ${suffix}`);
        expect(entries[0].role).toBe('Senior Engineer');
      }
    );

    it.each([
      ['a US state', 'New York, NY'],
      ['the federal district', 'Washington, DC'],
      ['a Canadian province', 'Toronto, ON'],
      ['an accented place name', 'Montréal, QC'],
    ])('still drops %s from the role slot', (_label, location) => {
      const entries = extractExperienceEntries(
        parseResumeText(
          `EXPERIENCE\nAcme Corporation\n${location}\nSenior Software Engineer\nJan 2020 - Present`
        )
      );

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].role).toBe('Senior Software Engineer');
    });

    /**
     * An independent statement of the same closed list, so a typo in the source grid — which would
     * silently stop filtering one state's locations — fails here rather than in a user's resume.
     */
    it('recognises every US state, territory and Canadian province code', () => {
      const codes = `AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD
         MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC
         SD TN TX UT VT VA WA WV WI WY DC PR VI GU AS MP
         AB BC MB NB NL NS NT NU ON PE QC SK YT`.split(/\s+/);

      const unfiltered = codes.filter((code) => {
        const entries = extractExperienceEntries(
          parseResumeText(
            `EXPERIENCE\nAcme Corporation\nSpringfield, ${code}\nSenior Engineer\nJan 2020 - Present`
          )
        );
        return entries[0]?.role !== 'Senior Engineer';
      });

      expect(unfiltered).toEqual([]);
    });

    it('keeps a location-shaped company name whose code is not a real region', () => {
      const entries = extractExperienceEntries(
        parseResumeText('EXPERIENCE\nAcme Corporation\nVega, XQ\nEngineer\nJan 2020 - Present')
      );

      expect(entries).toHaveLength(1);
      expect(entries[0].role).toBe('Vega, XQ');
    });

    /**
     * The reason the fourth line is gated on carrying *nothing but* a date. A bare dateline cannot
     * be an employer, so reaching for it is safe; `Software Engineer | 2020 - 2022` might be one,
     * so reaching for it would mash two employers into a single entry — strictly worse than the
     * mis-slotting the wider lookahead set out to fix.
     */
    it('does not reach a fourth line that carries more than a date', () => {
      const parsed = parseResumeText(
        `EXPERIENCE
Acme Corporation
Senior Software Engineer
Globex Inc
Software Engineer | 2020 - 2022`
      );
      const entries = extractExperienceEntries(parsed);

      // Still mis-read — two dateless employers are genuinely ambiguous — but "Globex Inc" is not
      // swallowed into an "Acme Corporation" entry, which is what an ungated fourth line would do.
      expect(entries.length).toBeGreaterThan(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries.map((e) => e.company)).not.toContain('New York, NY');
    });
  });

  describe('item 5 — a bare date line must not become a company', () => {
    it.each([
      ['a bare year', '2021'],
      ['a bare date range', 'Jan 2020 - Present'],
      ['an en-dashed range', '2018 – 2021'],
    ])('gives %s stranded under the bullets to the entry above it', (_label, dateline) => {
      const parsed = parseResumeText(
        `EXPERIENCE
Acme Corporation | Senior Engineer
• Shipped the v2 API
${dateline}`
      );
      const entries = extractExperienceEntries(parsed);

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].role).toBe('Senior Engineer');
      expect(entries[0].period).toBe(dateline);
      expect(entries[0].bullets).toEqual(['Shipped the v2 API']);
    });

    it('keeps a second dateline as a bullet rather than overwriting the period', () => {
      const parsed = parseResumeText(
        `EXPERIENCE
Acme Corporation | Senior Engineer | 2020 - 2022
• Shipped the v2 API
2019`
      );
      const entries = extractExperienceEntries(parsed);

      expect(entries).toHaveLength(1);
      expect(entries[0].period).toBe('2020 - 2022');
      // Nothing is dropped — the stray line is still in the output, just not as an employer.
      expect(entries[0].bullets).toEqual(['Shipped the v2 API', '2019']);
    });

    it('emits no entry named after a dateline that opens the section', () => {
      const parsed = parseResumeText(
        `EXPERIENCE
2021
Acme Corporation | Senior Engineer`
      );
      const entries = extractExperienceEntries(parsed);

      // Was: company "2021", with the real employer demoted to one of its bullets.
      expect(entries.map((e) => e.company)).toEqual(['Acme Corporation']);
    });

    it('never files a date as a company across any of the WIC-3559 layouts', () => {
      const parsed = parseResumeText(
        `PROFESSIONAL EXPERIENCE
Acme Corporation
Senior Software Engineer | Jan 2020 - Present
• Led the migration
2019
Globex Inc | Engineer | Jun 2017 - Dec 2019
• Built a billing pipeline`
      );
      const entries = extractExperienceEntries(parsed);

      for (const entry of entries) {
        expect(entry.company).not.toMatch(/^\s*(?:19|20)\d{2}/);
        expect(entry.company.length).toBeGreaterThan(0);
      }
      expect(entries.map((e) => e.company)).toEqual(['Acme Corporation', 'Globex Inc']);
    });

    /**
     * Documented as intended, not fixed.
     *
     * Two adjacent employers with no date on either carry no signal that separates "second
     * employer" from "unglyphed achievement line" — the shapes are identical. WIC-3559 chose to
     * read an unglyphed line as content precisely because the alternative was the bug it was
     * fixing: every orphan line promoted to a company of its own. Reversing that here would trade
     * a rare mis-slotting for a common phantom, so the trade-off stands. Pinned so that a future
     * change to it is a deliberate one.
     */
    it('reads the second of two dateless employers as a bullet (intended trade-off)', () => {
      const parsed = parseResumeText(
        `EXPERIENCE
Acme Corporation
Globex Inc`
      );
      const entries = extractExperienceEntries(parsed);

      expect(entries).toHaveLength(1);
      expect(entries[0].company).toBe('Acme Corporation');
      expect(entries[0].bullets).toEqual(['Globex Inc']);
    });
  });
});

describe('generateProjectMarkdown', () => {
  it('renders frontmatter with company, role, period, industry, tech, and job_fit', () => {
    const entry = {
      company: 'Acme Corp',
      role: 'Senior Engineer',
      period: '2021-2023',
      bullets: [],
    };
    const md = generateProjectMarkdown(entry);
    expect(md).toContain('company: Acme Corp');
    expect(md).toContain('role: Senior Engineer');
    expect(md).toContain('period: 2021-2023');
    expect(md).toContain('industry: _[Industry / sector]_');
    expect(md).toContain('tech: []');
    expect(md).toContain('job_fit: []');
    expect(md).toContain('tags: [star, resume, interview, prep]');
  });

  it('omits role and period fields from frontmatter when empty', () => {
    const entry = { company: 'Acme Corp', role: '', period: '', bullets: [] };
    const md = generateProjectMarkdown(entry);
    expect(md).toContain('company: Acme Corp');
    expect(md).not.toContain('role:');
    expect(md).not.toContain('period:');
  });

  it('includes header line with Role, Period, and Industry', () => {
    const entry = { company: 'Acme Corp', role: 'Dev', period: '2022', bullets: [] };
    const md = generateProjectMarkdown(entry);
    expect(md).toContain('**Role:** Dev | **Period:** 2022 | **Industry:** _[Industry / sector]_');
  });

  it('includes per-bullet STAR sections without numbered prefix or Index', () => {
    const entry = {
      company: 'Acme Corp',
      role: 'Dev',
      period: '2022',
      bullets: ['Built APIs', 'Led migrations'],
    };
    const md = generateProjectMarkdown(entry);
    expect(md).not.toContain('## Index');
    expect(md).toContain('## ⭐ Built APIs');
    expect(md).toContain('## ⭐ Led migrations');
    expect(md).toContain('**Tech:** _[List relevant technologies]_');
    expect(md).toContain('| **Action** | Built APIs |');
    expect(md).toContain('| **Action** | Led migrations |');
  });

  it('uses placeholder Action text when no bullets', () => {
    const entry = { company: 'Acme Corp', role: 'Dev', period: '2022', bullets: [] };
    const md = generateProjectMarkdown(entry);
    expect(md).toContain('_[Describe the specific steps you took]_');
    expect(md).not.toContain('## Index');
  });
});

describe('toProjectSlug', () => {
  it('lowercases and replaces non-alphanumeric with hyphens', () => {
    expect(toProjectSlug('Acme Corp')).toBe('acme-corp');
    expect(toProjectSlug('Foo & Bar, Inc.')).toBe('foo-bar-inc');
  });

  it('strips leading and trailing hyphens', () => {
    expect(toProjectSlug('  Acme  ')).toBe('acme');
  });

  it('sanitizes path traversal sequences — returns safe slug', () => {
    expect(toProjectSlug('../../evil')).toBe('evil');
    expect(toProjectSlug('../etc/passwd')).toBe('etc-passwd');
  });

  it('returns empty string for all-special-character company names', () => {
    expect(toProjectSlug('...')).toBe('');
    expect(toProjectSlug('---')).toBe('');
  });
});

describe('addCompanyToCatalog', () => {
  let mockInsertValues: ReturnType<typeof vi.fn>;
  let mockOnConflictDoNothing: ReturnType<typeof vi.fn>;
  let mockSelectFrom: ReturnType<typeof vi.fn>;
  let mockWhere: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockOnConflictDoNothing = vi.fn().mockResolvedValue(undefined);
    mockInsertValues = vi.fn().mockReturnValue({ onConflictDoNothing: mockOnConflictDoNothing });
    mockWhere = vi.fn().mockResolvedValue([]);
    mockSelectFrom = vi.fn().mockReturnValue({ where: mockWhere });

    const mockDb = {
      select: vi.fn().mockReturnValue({ from: mockSelectFrom }),
      insert: vi.fn().mockReturnValue({ values: mockInsertValues }),
    };

    vi.mocked(getDb).mockReturnValue(mockDb as unknown as ReturnType<typeof getDb>);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('inserts company into catalog when it does not exist (with userId)', async () => {
    mockWhere.mockResolvedValue([]);

    await addCompanyToCatalog('Acme Corp', 'user-abc');

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Acme Corp',
        normalizedName: 'acme-corp',
        userId: 'user-abc',
      })
    );
    expect(mockOnConflictDoNothing).toHaveBeenCalled();
  });

  it('skips insert when userId is not provided (tenant isolation)', async () => {
    await addCompanyToCatalog('Acme Corp');

    expect(mockSelectFrom).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it('does not insert when company already exists for that user', async () => {
    mockWhere.mockResolvedValue([{ id: 'existing-id', normalizedName: 'acme-corp' }]);

    await addCompanyToCatalog('Acme Corp', 'user-abc');

    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it('normalizes company name with special characters', async () => {
    mockWhere.mockResolvedValue([]);

    await addCompanyToCatalog('Foo & Bar, Inc.', 'user-abc');

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Foo & Bar, Inc.',
        normalizedName: 'foo-bar-inc',
      })
    );
  });

  it('skips empty company names', async () => {
    await addCompanyToCatalog('');

    expect(mockSelectFrom).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it('uses "unspecified" slug for all-special-character company names', async () => {
    mockWhere.mockResolvedValue([]);

    await addCompanyToCatalog('...', 'user-abc');

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '...',
        normalizedName: 'unspecified',
      })
    );
  });

  it('threads userId into the inserted record when provided', async () => {
    mockWhere.mockResolvedValue([]);

    await addCompanyToCatalog('Acme Corp', 'user-123');

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Acme Corp',
        userId: 'user-123',
      })
    );
  });
});
