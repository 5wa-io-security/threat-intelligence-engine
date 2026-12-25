/**
 * Retry helper for transient Supabase/PostgREST and network failures.
 *
 * Supabase may intermittently return Cloudflare 52x responses even when the
 * initial health-check succeeds. Retrying read-only deduplication queries is
 * safe; writes are intentionally not wrapped by this helper.
 */

export interface SupabaseRetryOptions {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, delayMs: number, reason: string) => void;
}

function errorDetails(error: unknown): { status?: number; message: string; code?: string } {
  if (typeof error === 'string') return { message: error };

  if (error && typeof error === 'object') {
    const value = error as { status?: unknown; statusCode?: unknown; message?: unknown; code?: unknown };
    const statusValue = value.status ?? value.statusCode;
    return {
      status: typeof statusValue === 'number' ? statusValue : undefined,
      message: typeof value.message === 'string' ? value.message : String(error),
      code: typeof value.code === 'string' ? value.code : undefined,
    };
  }

  return { message: String(error) };
}

/** Only retry server-side/transient failures; auth, schema and query errors fail fast. */
export function isTransientSupabaseError(error: unknown): boolean {
  const { status, message, code } = errorDetails(error);
  if (status !== undefined && [408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524].includes(status)) {
    return true;
  }

  const text = `${message} ${code ?? ''}`.toLowerCase();
  return /(?:http(?:\s+status)?\s*)?(?:408|425|429|500|502|503|504|520|521|522|523|524)\b/.test(text)
    || /cloudflare|temporarily unavailable|gateway timeout|service unavailable|fetch failed|network error|econnreset|etimedout|eai_again|socket hang up/.test(text);
}

/**
 * Whether a failed read-only URL dedup batch should be split into smaller
 * requests. Do not split rate limits, client errors, or generic network
 * failures: splitting those can increase load without addressing the cause.
 */
export function shouldSplitSupabaseBatch(error: unknown, status?: number): boolean {
  const gatewayStatuses = [520, 521, 522, 523, 524];
  if (status !== undefined && gatewayStatuses.includes(status)) return true;

  const details = errorDetails(error);
  if (details.status !== undefined && gatewayStatuses.includes(details.status)) return true;

  const text = `${details.message} ${details.code ?? ''}`;
  return /(?:http(?:\s+status)?\s*)?(?:520|521|522|523|524)\b/i.test(text);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Re-executes a read operation after transient failures using bounded
 * exponential backoff. The operation callback must create a fresh query each time.
 */
export async function withSupabaseRetry<T extends { error: { message: string } | null }>(
  operation: () => PromiseLike<T>,
  options: SupabaseRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 1_000);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 4_000);
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let result: T | undefined;
    let failure: unknown;

    try {
      result = await operation();
      if (!result.error || !isTransientSupabaseError(result.error)) return result;
      failure = result.error;
    } catch (error) {
      if (!isTransientSupabaseError(error)) throw error;
      failure = error;
    }

    if (attempt === maxAttempts) {
      if (result) return result;
      throw failure;
    }

    const delayMs = Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs);
    const reason = errorDetails(failure).message;
    options.onRetry?.(attempt, delayMs, reason);
    await sleep(delayMs);
  }

  throw new Error('Supabase retry loop exited unexpectedly');
}
