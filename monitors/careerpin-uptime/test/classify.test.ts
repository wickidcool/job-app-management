import { describe, it, expect } from 'vitest';
import { classify, type Sample } from '../src/classify';

const s = (httpStatus: number, bodyStatus: string | null): Sample => ({
  httpStatus,
  bodyStatus,
  detail: `HTTP ${httpStatus}`,
});

describe('classify', () => {
  it('HEALTHY only for 200 + body status=ok', () => {
    expect(classify(s(200, 'ok'))).toBe('healthy');
  });

  it('503 degraded is a failing sample', () => {
    expect(classify(s(503, 'degraded'))).toBe('failing');
  });

  it('HTTP 000 (timeout) is a failing sample', () => {
    expect(classify(s(0, null))).toBe('failing');
  });

  it('other 5xx is failing', () => {
    expect(classify(s(500, null))).toBe('failing');
    expect(classify(s(502, null))).toBe('failing');
  });

  it('200 with a non-ok / missing body status is failing (safe direction)', () => {
    expect(classify(s(200, 'degraded'))).toBe('failing');
    expect(classify(s(200, null))).toBe('failing');
  });

  it('non-200 2xx/3xx/4xx are failing', () => {
    expect(classify(s(204, null))).toBe('failing');
    expect(classify(s(301, null))).toBe('failing');
    expect(classify(s(404, null))).toBe('failing');
  });
});
