/**
 * WIC-3668 — the resume upload runs the AI parse inline in the request, and the browser aborts
 * the whole upload at a fixed budget (120 s, `web/.../ResumeUpload.tsx`). The streaming Anthropic
 * call is the only unbounded leg in the pipeline, so `parseResumeWithAI` now bounds it with an
 * AbortController driven by `config.aiParseTimeoutMs`. On expiry the call is aborted and the error
 * is translated into a clear, catchable message; `uploadResume` catches it and falls back to the
 * heuristic parse, so the upload still returns within the client budget instead of timing out.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_AI_PARSE_TIMEOUT_MS,
  resolveAiParseTimeoutMs,
  _resetConfig,
} from '../src/config.js';

// Mock @anthropic-ai/sdk — see the note in llm.service.test.ts: vitest 4 refuses to `new` a mock
// whose implementation is an arrow function, so the default must be a function expression.
vi.mock('@anthropic-ai/sdk', () => {
  const streamMock = vi.fn();
  return {
    default: vi.fn().mockImplementation(function () {
      return { messages: { stream: streamMock } };
    }),
    __streamMock: streamMock,
  };
});

async function getStreamMock() {
  const mod = await import('@anthropic-ai/sdk');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (mod as any).__streamMock as ReturnType<typeof vi.fn>;
}

describe('resolveAiParseTimeoutMs', () => {
  it('defaults when unset or blank', () => {
    expect(resolveAiParseTimeoutMs(undefined)).toBe(DEFAULT_AI_PARSE_TIMEOUT_MS);
    expect(resolveAiParseTimeoutMs('')).toBe(DEFAULT_AI_PARSE_TIMEOUT_MS);
    expect(resolveAiParseTimeoutMs('   ')).toBe(DEFAULT_AI_PARSE_TIMEOUT_MS);
  });

  it('accepts a positive integer of milliseconds', () => {
    expect(resolveAiParseTimeoutMs('30000')).toBe(30000);
  });

  it('throws naming the variable on a non-positive or non-integer value', () => {
    expect(() => resolveAiParseTimeoutMs('0')).toThrow(/AI_PARSE_TIMEOUT_MS/);
    expect(() => resolveAiParseTimeoutMs('-1')).toThrow(/AI_PARSE_TIMEOUT_MS/);
    expect(() => resolveAiParseTimeoutMs('abc')).toThrow(/AI_PARSE_TIMEOUT_MS/);
    expect(() => resolveAiParseTimeoutMs('1.5')).toThrow(/AI_PARSE_TIMEOUT_MS/);
  });
});

describe('parseResumeWithAI timeout (WIC-3668)', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    process.env.AI_PARSE_TIMEOUT_MS = '5000';
    _resetConfig();
  });

  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AI_PARSE_TIMEOUT_MS;
    _resetConfig();
    vi.useRealTimers();
  });

  it('aborts the stream once the configured budget elapses and reports a timeout', async () => {
    const streamMock = await getStreamMock();
    // A stream whose response never settles on its own — it resolves only if the request's
    // AbortSignal fires, which is exactly the hang this bound is meant to break.
    streamMock.mockImplementation((_params: unknown, options: { signal: AbortSignal }) => ({
      finalMessage: () =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () =>
            reject(new Error('Request was aborted by the caller.'))
          );
        }),
    }));

    const { parseResumeWithAI } = await import('../src/services/ai-parser.service.js');

    vi.useFakeTimers();
    const pending = parseResumeWithAI('resume text that would otherwise hang the upload');
    // Attach the rejection handler before advancing timers, so the rejection that fires during
    // `advanceTimersByTimeAsync` is already observed (no unhandled-rejection warning).
    const assertion = expect(pending).rejects.toThrow(/exceeded 5000ms budget and was aborted/);
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
  });

  it('returns the parsed result when the stream settles within the budget', async () => {
    const streamMock = await getStreamMock();
    streamMock.mockImplementation(() => ({
      finalMessage: async () => ({
        stop_reason: 'end_turn',
        content: [
          {
            type: 'text',
            text: '{"projects":[{"company":"Acme","role":"Engineer","period":"","industry":"","technologies":[],"accomplishments":[]}],"skills":["TypeScript"],"summary":"ok"}',
          },
        ],
      }),
    }));

    const { parseResumeWithAI } = await import('../src/services/ai-parser.service.js');

    const result = await parseResumeWithAI('a parseable resume');
    expect(result?.projects[0].company).toBe('Acme');
    expect(result?.skills).toContain('TypeScript');
  });
});
