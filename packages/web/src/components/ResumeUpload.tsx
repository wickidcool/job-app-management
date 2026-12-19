import { useState, useCallback, useRef } from 'react';
import type { ParsedResume, UploadState, UploadProgress } from '../types/resume';
import { apiClient } from '../services/api';
import { track, getSessionId } from '../services/analytics';
import { formatFileSize } from '../utils/formatFileSize';

interface ResumeUploadProps {
  onUploadComplete: (resumeId: string, parsedData: ParsedResume) => void;
  onUploadError: (error: Error) => void;
  maxFileSizeMB?: number;
  acceptedFormats?: string[];
  existingResumeId?: string;
}

const DEFAULT_MAX_SIZE_MB = 10;
// Aligned with the backend allow-list (packages/api/src/routes/resumes.ts): only PDF and
// DOCX are accepted server-side, so `.txt` was a false promise — it passed client
// validation and the `accept` filter, then failed with a 415 the component used to swallow
// into an infinite spinner (WIC-3341). Drop it here so the picker and client validation
// match what the server will actually take.
const DEFAULT_ACCEPTED_FORMATS = ['.pdf', '.docx'];
const ACCEPTED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

// The server upload parses the resume synchronously (heavy PDF/DOCX extraction + AI), so a
// slow backend can leave the XHR open indefinitely. Without a ceiling the component is pinned
// on the "Analyzing resume…" spinner forever when the server stalls (the SEV-1 EMAXCONN
// outage presented exactly this way — see WIC-3340 / WIC-3261). Cap it at a value generous
// enough for a real parse but finite, so a stalled request surfaces as an error.
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * Build a human-readable message for a failed upload from the HTTP status and, when present,
 * the server's `{ error: { code, message } }` body. Prefers the server message; falls back to
 * status-class guidance so the user always gets something actionable instead of a stuck
 * spinner.
 */
function messageForUploadFailure(
  status: number,
  responseText: string,
  maxFileSizeMB: number
): string {
  let serverMessage: string | undefined;
  try {
    const body = JSON.parse(responseText);
    serverMessage = body?.error?.message ?? body?.message;
  } catch {
    // Non-JSON error body (e.g. an HTML 502 from an edge proxy) — fall through to status text.
  }

  if (status === 415) {
    return serverMessage ?? 'We accept PDF and DOCX files. Please upload one of those formats.';
  }
  if (status === 413) {
    return (
      serverMessage ?? `That file is too large. Please upload a resume under ${maxFileSizeMB}MB.`
    );
  }
  if (status === 401 || status === 403) {
    return 'Your session has expired. Please sign in again and retry.';
  }
  if (status === 429) {
    return serverMessage ?? 'Too many uploads right now. Please wait a moment and retry.';
  }
  if (status >= 500) {
    return 'The server is busy right now. Please retry in a moment.';
  }
  return serverMessage ?? `Upload failed (status ${status}). Please try again.`;
}

export function ResumeUpload({
  onUploadComplete,
  onUploadError,
  maxFileSizeMB = DEFAULT_MAX_SIZE_MB,
  acceptedFormats = DEFAULT_ACCEPTED_FORMATS,
}: ResumeUploadProps) {
  const [uploadState, setUploadState] = useState<UploadState>('empty');
  const [progress, setProgress] = useState<UploadProgress>({
    bytesUploaded: 0,
    totalBytes: 0,
    percentage: 0,
  });
  const [fileName, setFileName] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [dragActive, setDragActive] = useState(false);
  const [parsedData, setParsedData] = useState<ParsedResume | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const uploadStartTimeRef = useRef<number>(0);
  // The last file that actually reached upload, so the error state's "Try Again" can re-send
  // it directly instead of making the user re-pick — the point of a retry affordance for a
  // transient 5xx/timeout/network failure (WIC-3341, UI/UX review WIC-3344). Cleared on a
  // client-side validation failure, where re-sending the same rejected file is pointless.
  const lastFileRef = useRef<File | null>(null);

  const validateFile = useCallback(
    (file: File): string | null => {
      // Check file size
      const maxBytes = maxFileSizeMB * 1024 * 1024;
      if (file.size > maxBytes) {
        return `File must be under ${maxFileSizeMB}MB`;
      }

      // Check file type
      const fileExtension = '.' + file.name.split('.').pop()?.toLowerCase();
      if (!acceptedFormats.includes(fileExtension) && !ACCEPTED_MIME_TYPES.includes(file.type)) {
        return `Please upload ${acceptedFormats.join(', ')} files`;
      }

      return null;
    },
    [maxFileSizeMB, acceptedFormats]
  );

  const uploadFile = useCallback(
    async (file: File) => {
      lastFileRef.current = file;
      setFileName(file.name);
      setUploadState('uploading');
      setProgress({ bytesUploaded: 0, totalBytes: file.size, percentage: 0 });
      uploadStartTimeRef.current = Date.now();

      const formData = new FormData();
      formData.append('file', file);

      abortControllerRef.current = new AbortController();

      // Route any failure to the visible error state. The XHR event listeners below run
      // asynchronously, AFTER the synchronous try/catch has already returned, so a `throw`
      // from inside them is uncaught and the component hangs forever on the processing
      // spinner (WIC-3341). Every failure path must call this instead of throwing.
      const fail = (message: string) => {
        setErrorMessage(message);
        setUploadState('error');
        onUploadError(new Error(message));
      };

      try {
        const xhr = new XMLHttpRequest();

        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable) {
            const percentage = Math.round((e.loaded / e.total) * 100);
            setProgress({
              bytesUploaded: e.loaded,
              totalBytes: e.total,
              percentage,
            });

            // Transition to processing state when upload reaches 100%
            if (percentage === 100) {
              setUploadState('processing');
            }
          }
        });

        xhr.addEventListener('load', () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            // Ensure processing state is visible for at least 800ms
            const MIN_PROCESSING_DISPLAY_MS = 800;
            const elapsedTime = Date.now() - uploadStartTimeRef.current;
            const remainingTime = Math.max(0, MIN_PROCESSING_DISPLAY_MS - elapsedTime);

            setTimeout(() => {
              // A 2xx with a non-JSON (or unexpected) body must surface as an error rather
              // than throw out of this timer callback, where nothing can catch it (WIC-3341).
              try {
                const response = JSON.parse(xhr.responseText);
                // API returns { resume: { id, uploadedAt, ... }, experiences: [...], ... }
                const resumeId = response.resume?.id ?? response.id;
                const uploadedAt = response.resume?.uploadedAt ?? response.uploadedAt;
                const parsed: ParsedResume = {
                  id: resumeId,
                  fileName: file.name,
                  uploadedAt: new Date(uploadedAt),
                  parsedExperiences: response.experiences || [],
                  education: response.education || [],
                  skills: response.skills || [],
                };

                setParsedData(parsed);
                setUploadState('complete');
                onUploadComplete(resumeId, parsed);
              } catch {
                fail('We could not read the server response. Please try again.');
              }
            }, remainingTime);
          } else {
            fail(messageForUploadFailure(xhr.status, xhr.responseText, maxFileSizeMB));
          }
        });

        xhr.addEventListener('error', () => {
          fail('Upload failed. Check your connection and try again.');
        });

        xhr.addEventListener('timeout', () => {
          fail('The upload timed out. The server may be busy — please retry in a moment.');
        });

        xhr.addEventListener('abort', () => {
          setUploadState('empty');
          setFileName('');
        });

        const token = await apiClient.config.getAuthToken();
        xhr.open('POST', `${apiClient.config.baseURL}/resumes/upload`);
        // Arm the stall guard so a backend that never responds surfaces as an error via the
        // `timeout` listener above instead of an infinite spinner (WIC-3341).
        xhr.timeout = UPLOAD_TIMEOUT_MS;
        if (token) {
          xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        }
        // Correlate this client upload with the server-side
        // resume_upload_submitted/completed/failed events (WIC-814): the backend
        // reads X-Session-Id and stamps it onto those events.
        xhr.setRequestHeader('X-Session-Id', getSessionId());
        xhr.send(formData);
      } catch (error) {
        // Synchronous setup failures (e.g. the auth-token fetch rejecting, or xhr.open
        // throwing). Asynchronous transport/response failures are handled by the XHR
        // listeners above, which call `fail` directly.
        const message = error instanceof Error ? error.message : 'Upload failed';
        fail(message);
      }
    },
    [onUploadComplete, onUploadError, maxFileSizeMB]
  );

  const handleFileSelect = useCallback(
    (file: File) => {
      const validationError = validateFile(file);
      if (validationError) {
        // Classify the rejection reason for analytics: size is checked first in
        // validateFile, so an over-limit file reports size_exceeded regardless of
        // its type; everything else that fails is an unsupported type.
        const maxBytes = maxFileSizeMB * 1024 * 1024;
        const errorType = file.size > maxBytes ? 'size_exceeded' : 'invalid_type';
        track('resume_upload_validation_failed', {
          error_type: errorType,
          file_mime_type: file.type,
          file_size_bytes: file.size,
        });
        // A file we rejected client-side must not be re-sent by "Try Again" — clear the
        // retained file so the error state falls back to a reset instead (WIC-3344).
        lastFileRef.current = null;
        setErrorMessage(validationError);
        setUploadState('error');
        return;
      }

      uploadFile(file);
    },
    [validateFile, uploadFile, maxFileSizeMB]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setDragActive(false);

      const files = e.dataTransfer.files;
      if (files && files[0]) {
        track('resume_upload_started', { source: 'drag_drop' });
        handleFileSelect(files[0]);
      }
    },
    [handleFileSelect]
  );

  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
  }, []);

  const handleClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (files && files[0]) {
        track('resume_upload_started', { source: 'file_picker' });
        handleFileSelect(files[0]);
      }
    },
    [handleFileSelect]
  );

  const handleCancel = useCallback(() => {
    abortControllerRef.current?.abort();
    setUploadState('empty');
    setFileName('');
  }, []);

  // Reset to the empty drop zone so the user can pick a different file. Also the fallback for
  // "Try Again" when there is no retained file (a client-side validation rejection).
  const handleReset = useCallback(() => {
    setErrorMessage('');
    setFileName('');
    setUploadState('empty');
  }, []);

  // "Try Again" re-sends the file that failed, rather than making the user re-pick it — the
  // common case here is a transient 5xx/timeout/network failure (WIC-3341 / WIC-3344). If no
  // file is retained (the error was a client-side validation rejection), fall back to a reset.
  const handleTryAgain = useCallback(() => {
    const file = lastFileRef.current;
    if (file) {
      uploadFile(file);
    } else {
      handleReset();
    }
  }, [uploadFile, handleReset]);

  const handleUploadNew = useCallback(() => {
    if (parsedData) {
      track('resume_upload_cta_clicked', { resume_id: parsedData.id, cta: 'upload_new' });
    }
    setParsedData(null);
    setUploadState('empty');
    setFileName('');
  }, [parsedData]);

  const handleViewDetails = useCallback(() => {
    if (parsedData) {
      track('resume_upload_cta_clicked', { resume_id: parsedData.id, cta: 'view_details' });
    }
  }, [parsedData]);

  return (
    <div className="w-full">
      {/* Driven by the drop zone / "Choose File" button rather than shown directly, but it is
          still a real form control in the accessibility tree, so it needs its own name. */}
      <input
        ref={fileInputRef}
        type="file"
        aria-label="Choose a resume file to upload"
        accept={acceptedFormats.join(',')}
        onChange={handleFileInputChange}
        className="hidden"
      />

      {uploadState === 'empty' && (
        // The drop zone keeps the drag handlers and stays the drop target; it is no longer
        // the CONTROL. It used to carry `onClick={handleClick}` as the only pointer path to
        // the file picker, with the `<input type="file">` above `className="hidden"` and the
        // copy below promising a "click to browse" affordance that existed as no control at
        // all — so there was no keyboard path to uploading a resume. That is WCAG 2.1.1, not
        // a lint artifact, and `jsx-a11y` recorded it as `click-events-have-key-events` +
        // `no-noninteractive-element-interactions` (WIC-2077). Activation now hangs off the
        // real button below.
        //
        // Pointer users lose the whole-zone click target and must press the button. The same
        // trade was made and documented for `StarEntryPicker` (WIC-2073): the large target
        // was keyboard-unreachable, so it was never part of the accessible contract, but it
        // is a real change for pointer users.
        //
        // WIC-2078, reviewed exception (site 2 of 3). What remains after slice 2 is
        // `onDrop`/`onDragOver`/`onDragLeave` — the drop TARGET, not a control. A pointer
        // drag gesture has no keyboard equivalent to give it, so the accessible pattern is
        // not to make the zone operable but to provide an equivalent control beside it,
        // which is exactly what slice 2 added: the real "browse files" `<button>` below,
        // reachable by Tab and driving the same `handleClick` -> file picker.
        //
        // So this is the standard reviewed exception rather than a defect: the rule cannot
        // see the alternative path, and the two spellings that would satisfy it are both
        // wrong here — `tabIndex` on the zone adds a tab stop that does nothing when
        // activated (a keyboard user cannot drop a file onto it), and an interactive role
        // would be a lie about what the element does.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <div
          role="region"
          aria-label="Resume upload area"
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          className={`
            border-2 border-dashed rounded-lg p-12 text-center
            transition-all duration-200
            ${
              dragActive
                ? 'border-primary-500 bg-primary-50'
                : 'border-neutral-300 hover:border-primary-400 hover:bg-neutral-50'
            }
          `}
        >
          <div className="text-6xl mb-4">📄</div>
          <div className="text-lg font-medium text-neutral-700 mb-2">
            Drag & drop your resume here
          </div>
          <div className="text-sm text-neutral-600 mb-2">
            or{' '}
            <button
              type="button"
              onClick={handleClick}
              className="font-medium text-primary-600 underline cursor-pointer hover:text-primary-700 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 rounded"
            >
              browse files
            </button>
          </div>
          <div className="text-xs text-neutral-500">
            {acceptedFormats.join(', ').toUpperCase()} (Max {maxFileSizeMB}MB)
          </div>
        </div>
      )}

      {uploadState === 'uploading' && (
        <div className="border border-neutral-200 rounded-lg p-6">
          <div className="flex items-center justify-between mb-3">
            <div className="font-medium text-neutral-900">{fileName}</div>
            <button
              onClick={handleCancel}
              className="text-neutral-500 hover:text-neutral-700 text-xl"
              aria-label="Cancel upload"
            >
              ✕
            </button>
          </div>

          <div className="w-full bg-neutral-200 rounded-full h-3 mb-2">
            <div
              className="bg-primary-600 h-3 rounded-full transition-all duration-300"
              style={{ width: `${progress.percentage}%` }}
              role="progressbar"
              aria-valuenow={progress.percentage}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Resume upload progress"
            />
          </div>

          <div className="text-sm text-neutral-600">
            {formatFileSize(progress.bytesUploaded)} / {formatFileSize(progress.totalBytes)} (
            {progress.percentage}%)
          </div>
        </div>
      )}

      {uploadState === 'processing' && (
        <div className="border border-neutral-200 rounded-lg p-8 text-center">
          <div className="text-4xl mb-4 animate-spin inline-block">🔄</div>
          <div className="text-lg font-medium text-neutral-900 mb-4">Analyzing resume...</div>
          <div className="text-sm text-neutral-600 space-y-1">
            <div>Extracting work experience</div>
            <div>Identifying STAR accomplishments</div>
          </div>
        </div>
      )}

      {uploadState === 'complete' && parsedData && (
        <div className="border border-green-200 bg-green-50 rounded-lg p-6">
          <div className="flex items-center gap-2 text-green-700 font-medium mb-4">
            <span className="text-2xl">✅</span>
            <span>Resume parsed successfully!</span>
          </div>

          <div className="space-y-2 mb-6 text-neutral-700">
            <div className="flex items-center gap-2">
              <span className="text-xl">📊</span>
              <span>{parsedData.parsedExperiences.length} work experiences</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xl">🎓</span>
              <span>{parsedData.education.length} education entries</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xl">💼</span>
              <span>{parsedData.skills.length} skills identified</span>
            </div>
          </div>

          <div className="flex gap-3">
            <button
              onClick={handleViewDetails}
              className="px-4 py-2 bg-primary-600 text-white rounded-lg hover:bg-primary-700 transition-colors"
            >
              View Details
            </button>
            <button
              onClick={handleUploadNew}
              className="px-4 py-2 border border-neutral-300 text-neutral-700 rounded-lg hover:bg-neutral-50 transition-colors"
            >
              Upload New
            </button>
          </div>
        </div>
      )}

      {uploadState === 'error' && (
        <div className="border border-red-200 bg-red-50 rounded-lg p-6" role="alert">
          <div className="flex items-center gap-2 text-red-700 font-medium mb-3">
            <span className="text-2xl">⚠️</span>
            <span>Upload Failed</span>
          </div>
          <div className="text-sm text-red-600 mb-4">{errorMessage}</div>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={handleTryAgain}
              className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-2"
            >
              Try Again
            </button>
            <button
              type="button"
              onClick={handleReset}
              className="px-4 py-2 border border-neutral-300 text-neutral-700 rounded-lg hover:bg-neutral-50 transition-colors focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2"
            >
              Upload Different File
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
