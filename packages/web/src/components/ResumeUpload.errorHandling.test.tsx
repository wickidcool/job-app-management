import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

import { ResumeUpload } from './ResumeUpload';

/**
 * Regression coverage for WIC-3341: the upload used to `throw` from inside its XHR event
 * listeners (and from a `setTimeout` callback on the success path). Those listeners run
 * asynchronously, AFTER the component's synchronous `try/catch` has already returned, so the
 * thrown error went nowhere and the component was pinned forever on the `processing`
 * ("Analyzing resume…") spinner — never reaching `complete` or `error`. That is exactly the
 * "upload just hangs, never shows parsed data" bug (parent WIC-3340), and it is what made the
 * live EMAXCONN 503 outage present to users as an infinite spinner with no error.
 *
 * These tests drive the real component's upload path through a fake XHR and fire the real
 * `load` / `error` / `timeout` events, asserting the component surfaces a visible error state
 * (with a retry affordance) rather than staying on the spinner.
 */

vi.mock('../services/api', () => ({
  apiClient: {
    config: { getAuthToken: () => Promise.resolve('test-token'), baseURL: 'http://api.test' },
  },
}));

vi.mock('../services/analytics', () => ({
  track: vi.fn(),
  getSessionId: () => 'test-session',
}));

type Listener = (e?: unknown) => void;

class FakeXHR {
  status = 0;
  responseText = '';
  timeout = 0;
  private listeners: Record<string, Listener> = {};
  upload = {
    _listeners: {} as Record<string, Listener>,
    addEventListener(type: string, fn: Listener) {
      this._listeners[type] = fn;
    },
  };
  addEventListener(type: string, fn: Listener) {
    this.listeners[type] = fn;
  }
  open() {}
  setRequestHeader() {}
  send() {
    sendCount += 1;
  }
  abort() {}

  /** Fire an event the component registered on the XHR itself (load/error/timeout/abort). */
  fire(type: string, e?: unknown) {
    this.listeners[type]?.(e);
  }

  constructor() {
    registerXHR(this);
  }
}

let currentXHR: FakeXHR;
let sendCount = 0;
function registerXHR(xhr: FakeXHR) {
  currentXHR = xhr;
}
const OriginalXHR = globalThis.XMLHttpRequest;

beforeEach(() => {
  sendCount = 0;
  globalThis.XMLHttpRequest = FakeXHR as unknown as typeof XMLHttpRequest;
});

afterEach(() => {
  globalThis.XMLHttpRequest = OriginalXHR;
  vi.restoreAllMocks();
});

function pdfFile(name = 'resume.pdf') {
  const file = new File(['x'], name, { type: 'application/pdf' });
  Object.defineProperty(file, 'size', { value: 1024, configurable: true });
  return file;
}

/** Select `file` through the real hidden input so the component's own upload path runs. */
async function startUpload(onUploadError = vi.fn()) {
  const view = render(<ResumeUpload onUploadComplete={vi.fn()} onUploadError={onUploadError} />);
  const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;

  Object.defineProperty(input, 'files', { value: [pdfFile()], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));

  // The listeners (and xhr.send) are wired after an awaited getAuthToken(), so wait for the
  // component to reach the point where the XHR exists and send() has run.
  await waitFor(() => expect(currentXHR).toBeInstanceOf(FakeXHR));
  return { view, onUploadError };
}

describe('ResumeUpload error handling (WIC-3341)', () => {
  it('surfaces an error state on a non-2xx response instead of hanging on the spinner', async () => {
    const { onUploadError } = await startUpload();

    currentXHR.status = 415;
    currentXHR.responseText = JSON.stringify({
      error: { code: 'UNSUPPORTED_FILE_TYPE', message: 'Only PDF and DOCX files are accepted' },
    });
    currentXHR.fire('load');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Upload Failed');
    // Not stuck on the processing spinner.
    expect(screen.queryByText('Analyzing resume...')).not.toBeInTheDocument();
    // A retry affordance is offered.
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeInTheDocument();
    expect(onUploadError).toHaveBeenCalledTimes(1);
  });

  it('shows a server-busy message on a 5xx', async () => {
    await startUpload();

    currentXHR.status = 503;
    currentXHR.responseText = '';
    currentXHR.fire('load');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/server is busy/i);
  });

  it('surfaces an error state on a network error instead of hanging', async () => {
    const { onUploadError } = await startUpload();

    currentXHR.fire('error');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/check your connection/i);
    expect(screen.queryByText('Analyzing resume...')).not.toBeInTheDocument();
    expect(onUploadError).toHaveBeenCalledTimes(1);
  });

  it('surfaces an error state when the request times out', async () => {
    const { onUploadError } = await startUpload();

    currentXHR.fire('timeout');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/timed out/i);
    expect(onUploadError).toHaveBeenCalledTimes(1);
  });

  it('surfaces an error state on a 2xx with a non-JSON body instead of hanging', async () => {
    const { onUploadError } = await startUpload();

    currentXHR.status = 200;
    currentXHR.responseText = '<html>not json</html>';
    currentXHR.fire('load');

    // The success path defers the parse behind an ~800ms minimum-display timer, so allow for it.
    const alert = await screen.findByRole('alert', {}, { timeout: 2000 });
    expect(alert).toHaveTextContent('Upload Failed');
    expect(screen.queryByText('Analyzing resume...')).not.toBeInTheDocument();
    expect(onUploadError).toHaveBeenCalledTimes(1);
  });

  it('arms a finite XHR timeout so a stalled backend cannot hang forever', async () => {
    await startUpload();
    expect(currentXHR.timeout).toBeGreaterThan(0);
  });

  it('re-sends the same file when "Try Again" is pressed after a transient failure (WIC-3344)', async () => {
    await startUpload();
    expect(sendCount).toBe(1);

    // Transient server-busy failure.
    currentXHR.status = 503;
    currentXHR.fire('load');
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

    // The retained file is re-uploaded (a second send) rather than dropping the user back to
    // the empty picker and forcing a re-pick.
    await waitFor(() => expect(sendCount).toBe(2));
    expect(screen.queryByText('Drag & drop your resume here')).not.toBeInTheDocument();
  });

  it('"Upload Different File" resets to the empty drop zone without re-sending (WIC-3344)', async () => {
    await startUpload();
    expect(sendCount).toBe(1);

    currentXHR.status = 503;
    currentXHR.fire('load');
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: 'Upload Different File' }));

    // Back to the empty picker, and no second upload was fired.
    expect(await screen.findByText('Drag & drop your resume here')).toBeInTheDocument();
    expect(sendCount).toBe(1);
  });

  it('falls back to a reset when "Try Again" has no retained file (validation rejection)', async () => {
    const onUploadError = vi.fn();
    const view = render(<ResumeUpload onUploadComplete={vi.fn()} onUploadError={onUploadError} />);
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;

    // A .txt file is rejected client-side before any upload is attempted.
    const txt = new File(['x'], 'resume.txt', { type: 'text/plain' });
    Object.defineProperty(txt, 'size', { value: 1024, configurable: true });
    Object.defineProperty(input, 'files', { value: [txt], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));

    await screen.findByRole('alert');
    expect(sendCount).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

    // No retained file, so this resets rather than re-sending the rejected file.
    expect(await screen.findByText('Drag & drop your resume here')).toBeInTheDocument();
    expect(sendCount).toBe(0);
  });
});
