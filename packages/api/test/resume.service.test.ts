import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseResumeText,
  generateStarMarkdown,
  extractExperienceEntries,
  generateProjectMarkdown,
  toProjectSlug,
  addCompanyToCatalog,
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
   * Known remaining gap, pinned rather than fixed.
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
