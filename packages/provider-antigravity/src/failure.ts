import type { ProviderFailure, ProviderFailureClass } from '@archon/provider-contract';

/**
 * agy reports a failed print-mode turn in two structured places: the `result` event's
 * `finished_reason`, and an `AGY_ERROR: {json}` line on stderr carrying a gRPC status code
 * (`status`) and a machine reason (`reason`). Classification reads only those codes, never
 * the error prose, as the provider contract requires.
 */
export interface AgyErrorRecord {
  short_error?: string;
  status?: string;
  reason?: string;
  retryable?: boolean;
}

const STATUS_CLASS: Record<string, ProviderFailureClass> = {
  UNAUTHENTICATED: 'auth',
  PERMISSION_DENIED: 'auth',
  // Not yet observed live: agy's quota and rate refusals are expected to carry this code.
  RESOURCE_EXHAUSTED: 'rate_limited',
  UNAVAILABLE: 'overloaded',
  DEADLINE_EXCEEDED: 'transient',
  ABORTED: 'transient',
  INTERNAL: 'transient',
  INVALID_ARGUMENT: 'misconfigured',
  FAILED_PRECONDITION: 'misconfigured',
  NOT_FOUND: 'misconfigured',
  UNIMPLEMENTED: 'misconfigured',
};

/** agy's print-mode exit code for a command-line usage error. */
export const AGY_USAGE_EXIT_CODE = 2;

/** The last well-formed `AGY_ERROR:` record on stderr, if any. */
export function parseAgyError(stderr: string): AgyErrorRecord | undefined {
  let found: AgyErrorRecord | undefined;
  for (const line of stderr.split('\n')) {
    const at = line.indexOf('AGY_ERROR:');
    if (at === -1) continue;
    try {
      const parsed: unknown = JSON.parse(line.slice(at + 'AGY_ERROR:'.length).trim());
      if (parsed && typeof parsed === 'object') found = parsed as AgyErrorRecord;
    } catch {
      // A truncated record is no evidence of a class; keep looking.
    }
  }
  return found;
}

export function classifyFailure(input: {
  agyError?: AgyErrorRecord;
  exitCode?: number | null;
  spawnErrorCode?: string;
}): ProviderFailureClass {
  if (input.spawnErrorCode === 'ENOENT' || input.spawnErrorCode === 'EACCES')
    return 'misconfigured';
  const status = input.agyError?.status;
  if (status && STATUS_CLASS[status]) return STATUS_CLASS[status];
  if (input.exitCode === AGY_USAGE_EXIT_CODE) return 'misconfigured';
  return 'unknown';
}

/** Build the failure, keeping the vendor's own words as evidence (never empty). */
export function buildFailure(input: {
  agyError?: AgyErrorRecord;
  resultError?: string;
  exitCode?: number | null;
  spawnErrorCode?: string;
  fallbackEvidence: string;
}): ProviderFailure {
  const evidence =
    firstLine(input.resultError) ??
    firstLine(input.agyError?.short_error) ??
    (input.agyError?.status ? `agy status ${input.agyError.status}` : undefined) ??
    input.fallbackEvidence;
  return { class: classifyFailure(input), evidence };
}

function firstLine(text: string | undefined): string | undefined {
  const line = text?.split('\n')[0]?.trim();
  return line ? line : undefined;
}
