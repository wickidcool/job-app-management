import { describe, it, expect, vi } from 'vitest';
import {
  runDbPreflight,
  classifyDbProbeError,
  type DbPreflightDeps,
  type DbProbeError,
} from '../src/db/preflight-db.js';

// Host uses the RFC 2606 reserved `.invalid` TLD so the literal cannot name a
// live credential — matches the gitleaks `pc-db-connection-string` host-class
// allowlist (the probe is mocked, so the host is never dialed). The `s3cr3t`
// password is retained to keep the masking assertion below meaningful.
const URL_OK =
  'postgresql://postgres.abcdef:s3cr3t@aws-1-us-west-2.pooler.supabase.invalid:6543/postgres';

/** A probe that rejects with a `postgres`/node-style error. */
function failingProbe(err: DbProbeError): DbPreflightDeps['probe'] {
  return vi.fn(async () => {
    throw err;
  });
}

function deps(
  over: Partial<DbPreflightDeps> & { env?: Record<string, string | undefined> }
): DbPreflightDeps {
  return {
    env: over.env ?? { DATABASE_URL: URL_OK },
    probe: over.probe ?? vi.fn(async () => {}),
  };
}

describe('runDbPreflight', () => {
  it('passes when the probe succeeds', async () => {
    const probe = vi.fn(async () => {});
    const res = await runDbPreflight(deps({ probe }));
    expect(res.outcome).toBe('ok');
    expect(probe).toHaveBeenCalledWith(URL_OK);
  });

  it('fails with missing-var when DATABASE_URL is unset', async () => {
    const probe = vi.fn(async () => {});
    const res = await runDbPreflight(deps({ env: {}, probe }));
    expect(res.outcome).toBe('fail');
    expect(res.reason).toBe('missing-var');
    expect(probe).not.toHaveBeenCalled();
  });

  it('maps 28P01 to a password failure naming SUPABASE_DATABASE_PASSWORD', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ code: '28P01' }) }));
    expect(res.outcome).toBe('fail');
    expect(res.reason).toBe('password-authentication-failed');
    expect(res.detail).toContain('SUPABASE_DATABASE_PASSWORD');
    expect(res.detail).toContain('28P01');
  });

  it('maps 28000 to a password failure too', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ code: '28000' }) }));
    expect(res.reason).toBe('password-authentication-failed');
  });

  it('maps 3D000 to database-not-found, not a credential error', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ code: '3D000' }) }));
    expect(res.reason).toBe('database-not-found');
    expect(res.detail).toContain('SUPABASE_POOLER_PREFIX');
  });

  it('maps ENOTFOUND (errno) to host-unreachable (region/prefix)', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ errno: 'ENOTFOUND' }) }));
    expect(res.reason).toBe('host-unreachable');
    expect(res.detail).toContain('SUPABASE_POOLER_REGION');
  });

  it('maps ENOTFOUND reported in `code` to host-unreachable too (postgres driver shape)', async () => {
    // The `postgres` library surfaces a DNS failure as `err.code = 'ENOTFOUND'`,
    // not `err.errno`. A SQLSTATE and a socket code never collide.
    const res = await runDbPreflight(deps({ probe: failingProbe({ code: 'ENOTFOUND' }) }));
    expect(res.reason).toBe('host-unreachable');
  });

  it('maps EAI_AGAIN (errno) to host-unreachable (transient DNS, underscore in code)', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ errno: 'EAI_AGAIN' }) }));
    expect(res.reason).toBe('host-unreachable');
    expect(res.detail).toContain('SUPABASE_POOLER_REGION');
  });

  it('maps EAI_AGAIN reported in `code` to host-unreachable too (postgres driver shape)', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ code: 'EAI_AGAIN' }) }));
    expect(res.reason).toBe('host-unreachable');
  });

  it('maps ETIMEDOUT to network-error', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ errno: 'ETIMEDOUT' }) }));
    expect(res.reason).toBe('network-error');
  });

  it('falls back to probe-failed for unknown errors', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ message: 'weird' }) }));
    expect(res.reason).toBe('probe-failed');
  });

  it('never leaks the password in the detail string', async () => {
    const res = await runDbPreflight(deps({ probe: failingProbe({ code: '28P01' }) }));
    expect(res.detail).not.toContain('s3cr3t');
    expect(res.detail).toContain('***');
  });
});

describe('classifyDbProbeError', () => {
  it('prefers the SQLSTATE over a socket errno when both are present', () => {
    // A server that returned 28P01 was reached — credential, not host, is wrong.
    const res = classifyDbProbeError({ code: '28P01', errno: 'ECONNRESET' }, 'host');
    expect(res.reason).toBe('password-authentication-failed');
  });
});
