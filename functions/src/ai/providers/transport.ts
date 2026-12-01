/**
 * Timeout and retry, shared by every provider.
 *
 * Provider-agnostic on purpose: each provider supplies its own mapping from a
 * thrown error to an `AiProviderError`, because only it knows what its SDK or
 * HTTP API throws. What counts as retryable is decided by that error's code.
 */

import { AiProviderError } from '../types';

/** Neither SDK nor fetch has a useful timeout of its own; a hung call would hold the function open. */
export async function withTimeout<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new AiProviderError(`AI request exceeded ${ms}ms`, 'timeout')),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function callWithRetry<T>(
  maxRetries: number,
  toProviderError: (caught: unknown) => AiProviderError,
  run: () => Promise<T>,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await run();
    } catch (caught) {
      lastError = caught;
      const error = toProviderError(caught);

      // A safety block or a malformed response will fail identically on retry;
      // only transient faults are worth spending another call on.
      if (!error.retryable || attempt === maxRetries) throw error;

      // Exponential backoff with jitter, so a batch of reports failing at once
      // does not retry in lockstep and re-create the rate limit it hit.
      const backoff = 2 ** attempt * 500;
      await new Promise((resolve) => setTimeout(resolve, backoff + Math.random() * 250));
    }
  }

  throw toProviderError(lastError);
}
