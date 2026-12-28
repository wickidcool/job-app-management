/**
 * WIC-3559 — a successful AI parse must reach the reply, not just the project files.
 *
 * `aiResult` was declared inside the `if (aiAvailable)` block, so by the time the handler
 * built its response the AI's roles, periods and STAR accomplishments were out of scope. The
 * reply shipped `extractExperienceEntries` output unconditionally — which, on the layouts the
 * heuristic cannot read, is a list of bare company names. The user saw company names and
 * nothing else even though the richer parse had succeeded and had been written to R2.
 *
 * These assertions distinguish the two parses by *value*, never by shape: the fixture resume
 * is deliberately one the heuristic reads differently from the AI, so an assertion satisfied
 * by the heuristic output cannot also be satisfied by the AI output.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Document, Packer, Paragraph } from 'docx';

vi.mock('../src/db/client.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/services/analytics.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/analytics.service.js')>()),
  track: vi.fn(),
}));
vi.mock('../src/services/storage.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/storage.service.js')>()),
  isR2Configured: vi.fn(() => true),
  isStorageAvailable: vi.fn(() => true),
  uploadObject: vi.fn(async () => undefined),
  deleteObject: vi.fn(async () => undefined),
  buildObjectKey: vi.fn((userId: string | null, kind: string, name: string) =>
    [userId ?? 'anon', kind, name].join('/')
  ),
}));
vi.mock('../src/services/ai-parser.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/ai-parser.service.js')>()),
  isAIParserAvailable: vi.fn(() => true),
  parseResumeWithAI: vi.fn(),
  generateAIProjectMarkdown: vi.fn(() => '# project'),
}));
vi.mock('../src/services/change-queue.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/change-queue.service.js')>()),
  enqueueChange: vi.fn(async () => undefined),
  flush: vi.fn(async () => undefined),
}));
vi.mock('../src/services/project.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/project.service.js')>()),
  getOrCreateProjectBySlug: vi.fn(async (slug: string) => ({ id: 'proj-1', slug })),
}));

import { uploadResume } from '../src/services/resume.service.js';
import { getDb } from '../src/db/client.js';
import {
  isAIParserAvailable,
  parseResumeWithAI,
  type AIParseResult,
} from '../src/services/ai-parser.service.js';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/**
 * A resume whose experience block the heuristic and the AI read differently. The heuristic
 * sees "Acme Corporation" with role/period lifted from the second line; the AI fixture below
 * reports a different role string, so the two outputs are never confusable.
 */
async function buildDocx(): Promise<Buffer> {
  return Packer.toBuffer(
    new Document({
      sections: [
        {
          children: [
            new Paragraph('Experience'),
            new Paragraph('Acme Corporation'),
            new Paragraph('Senior Software Engineer | Jan 2020 - Present'),
            new Paragraph('• Led migration of the monolith to microservices'),
            new Paragraph('Skills'),
            new Paragraph('Typing'),
          ],
        },
      ],
    })
  );
}

const AI_RESULT: AIParseResult = {
  projects: [
    {
      company: 'Acme Corporation',
      role: 'Principal Platform Engineer',
      period: 'January 2020 — Present',
      industry: 'Technology',
      technologies: ['TypeScript', 'AWS'],
      accomplishments: [
        {
          title: 'Decomposed the monolith',
          situation: 'A single deploy unit gated every team',
          task: 'Own the decomposition',
          action: 'Split the monolith into 7 services',
          result: 'p95 latency down 40%',
          technologies: ['TypeScript'],
        },
      ],
    },
  ],
  skills: ['TypeScript', 'AWS', 'Kubernetes'],
  summary: 'Platform engineer',
};

function stubDb(selectRows: unknown[] = []) {
  const dates = { uploadedAt: new Date(), generatedAt: new Date(), createdAt: new Date() };
  const rows = selectRows.map((r) => ({ ...dates, metadata: {}, ...(r as object) }));
  const selectChain = {
    from: () => selectChain,
    where: () => selectChain,
    limit: async () => rows,
    then: (resolve: (v: unknown) => unknown) => resolve(rows),
  };
  return {
    select: () => selectChain,
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => [{ ...dates, metadata: {}, version: 1, ...v }],
        onConflictDoNothing: () => ({ returning: async () => [] }),
      }),
    }),
  };
}

describe('WIC-3559 — the upload reply reports the parse that actually ran', () => {
  beforeEach(() => {
    vi.mocked(getDb).mockReset();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(getDb).mockReturnValue(stubDb([]) as any);
    vi.mocked(isAIParserAvailable).mockReturnValue(true);
    vi.mocked(parseResumeWithAI).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the AI-derived role, period and accomplishments when the AI parse succeeds', async () => {
    vi.mocked(parseResumeWithAI).mockResolvedValue(AI_RESULT);

    const result = await uploadResume(await buildDocx(), 'cv.docx', DOCX_MIME, 'user-1', 'sess-1');

    expect(result.parseDebug.usedAI).toBe(true);
    expect(result.parseDebug.experienceSource).toBe('ai');
    expect(result.parseDebug.skillsSource).toBe('ai');
    expect(result.experiences).toHaveLength(1);
    // The AI's role string, not the heuristic's "Senior Software Engineer".
    expect(result.experiences[0].role).toBe('Principal Platform Engineer');
    expect(result.experiences[0].period).toBe('January 2020 — Present');
    expect(result.experiences[0].bullets).toEqual(['Decomposed the monolith']);
    // The AI's skills, not the lone "Typing" line from the resume's Skills section.
    expect(result.skills).toEqual(['TypeScript', 'AWS', 'Kubernetes']);
  });

  it('falls back to the heuristic parse when the AI call fails', async () => {
    vi.mocked(parseResumeWithAI).mockRejectedValue(new Error('429 rate limited'));

    const result = await uploadResume(await buildDocx(), 'cv.docx', DOCX_MIME, 'user-1', 'sess-2');

    expect(result.parseDebug.usedAI).toBe(false);
    expect(result.parseDebug.experienceSource).toBe('heuristic');
    expect(result.parseDebug.skillsSource).toBe('heuristic');
    expect(result.parseDebug.aiError).toContain('429');
    // Still the full heuristic entry, not a bare company name (the WIC-3559 symptom).
    expect(result.experiences).toHaveLength(1);
    expect(result.experiences[0].company).toBe('Acme Corporation');
    expect(result.experiences[0].role).toBe('Senior Software Engineer');
    expect(result.experiences[0].period).toBe('Jan 2020 - Present');
    expect(result.experiences[0].bullets).toEqual([
      'Led migration of the monolith to microservices',
    ]);
    expect(result.skills).toEqual(['Typing']);
  });

  it('falls back to the heuristic parse when the AI returns no projects', async () => {
    vi.mocked(parseResumeWithAI).mockResolvedValue({ projects: [], skills: [], summary: '' });

    const result = await uploadResume(await buildDocx(), 'cv.docx', DOCX_MIME, 'user-1', 'sess-3');

    expect(result.parseDebug.usedAI).toBe(false);
    expect(result.parseDebug.experienceSource).toBe('heuristic');
    expect(result.experiences[0].role).toBe('Senior Software Engineer');
  });

  /**
   * WIC-3563 item 3 — `experienceSource` cannot speak for the skills.
   *
   * `experiences` is all-or-nothing: either the AI parse supplied every entry or the heuristic
   * did. `skills` is not. It falls back on its own whenever the AI returned none, so this reply
   * is genuinely mixed — AI experiences beside heuristic skills — and the single field could not
   * say so. `skillsSource` is a second field rather than a rename because `experienceSource` was
   * never lying about what it names; it simply did not name this.
   */
  it('reports skills provenance separately when the AI parse returns no skills', async () => {
    vi.mocked(parseResumeWithAI).mockResolvedValue({ ...AI_RESULT, skills: [] });

    const result = await uploadResume(await buildDocx(), 'cv.docx', DOCX_MIME, 'user-1', 'sess-4');

    expect(result.parseDebug.usedAI).toBe(true);
    expect(result.parseDebug.experienceSource).toBe('ai');
    expect(result.parseDebug.skillsSource).toBe('heuristic');
    // The AI's experiences...
    expect(result.experiences[0].role).toBe('Principal Platform Engineer');
    // ...next to the resume's own Skills section, which is what `skillsSource` now discloses.
    expect(result.skills).toEqual(['Typing']);
  });

  it('reports heuristic skills provenance when the AI returns only whitespace skills', async () => {
    vi.mocked(parseResumeWithAI).mockResolvedValue({ ...AI_RESULT, skills: ['  ', ''] });

    const result = await uploadResume(await buildDocx(), 'cv.docx', DOCX_MIME, 'user-1', 'sess-5');

    expect(result.parseDebug.experienceSource).toBe('ai');
    expect(result.parseDebug.skillsSource).toBe('heuristic');
    expect(result.skills).toEqual(['Typing']);
  });
});
