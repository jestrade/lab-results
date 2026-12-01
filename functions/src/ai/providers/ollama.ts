/**
 * Ollama implementation of `AiProvider`.
 *
 * The self-hosted alternative to Gemini: the model runs on a machine you
 * control, so report text never reaches a third-party AI vendor and nothing is
 * used for training. Selected with `AI_PROVIDER=ollama`.
 *
 * Talks to Ollama's HTTP API (`POST /api/chat`) with plain `fetch` — no SDK
 * dependency for one endpoint.
 *
 * ── Reachability ─────────────────────────────────────────────────────────
 *
 * `OLLAMA_BASE_URL` defaults to `http://localhost:11434`, which works with the
 * Functions emulator on the same machine. A *deployed* Cloud Function cannot
 * reach your laptop: point it at an Ollama server it can reach over the
 * network, and keep that server off the open internet — it has no auth of its
 * own.
 */

import type { AiConfig } from '../config';
import { callWithRetry, withTimeout } from './transport';
import {
  AiProviderError,
  type AiGenerateOptions,
  type AiProvider,
  type AiResult,
} from '../types';

/** The subset of Ollama's `/api/chat` response this provider reads. */
interface OllamaChatResponse {
  message?: { content?: string };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Carries the HTTP status so `toProviderError` can classify the failure. */
class OllamaHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createOllamaProvider(config: AiConfig): AiProvider {
  const endpoint = `${config.ollamaBaseUrl.replace(/\/+$/, '')}/api/chat`;

  return {
    id: 'ollama',
    model: config.model,
    // Self-hosted: nothing leaves your infrastructure, so nothing is trained on.
    contentUsedForTraining: false,

    async generate<T>(options: AiGenerateOptions<T>): Promise<AiResult<T>> {
      const startedAt = Date.now();
      const wantsJson = options.responseSchema !== undefined;
      const timeoutMs = options.timeoutMs ?? config.timeoutMs;

      const response = await callWithRetry(config.maxRetries, toProviderError, () => {
        // Abort the request itself on timeout, not just stop waiting for it:
        // a local model left generating would keep the GPU busy for nothing.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        const request = fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model: config.model,
            stream: false,
            messages: [
              { role: 'system', content: options.prompt.system },
              { role: 'user', content: options.input },
            ],
            ...(wantsJson ? { format: toJsonSchema(options.responseSchema) } : {}),
            options: {
              temperature: options.temperature ?? config.temperature,
              num_predict: options.maxOutputTokens ?? config.maxOutputTokens,
            },
          }),
        }).then(async (res) => {
          if (!res.ok) {
            // Ollama's error body is a short message such as "model not found",
            // never report content, so it is safe to keep.
            const body = await res.text().catch(() => '');
            throw new OllamaHttpError(res.status, body.slice(0, 200) || res.statusText);
          }
          return (await res.json()) as OllamaChatResponse;
        });

        return withTimeout(timeoutMs, request).finally(() => clearTimeout(timer));
      });

      const finishReason = response.done_reason ?? 'stop';
      const text = response.message?.content;
      if (!text) {
        throw new AiProviderError(
          `Ollama returned no content (finishReason: ${finishReason})`,
          'invalid-response',
        );
      }

      // Same reasoning as Gemini's MAX_TOKENS: truncated JSON is unparseable,
      // and retrying the same bytes will not change that.
      if (finishReason === 'length' && wantsJson) {
        throw new AiProviderError(
          'Ollama hit the output token limit before completing its JSON response. ' +
            'Raise AI_MAX_OUTPUT_TOKENS or split the request.',
          'truncated',
        );
      }

      let parsed: T;
      try {
        parsed = options.parse(wantsJson ? JSON.parse(text) : text);
      } catch (cause) {
        // The raw text is deliberately not attached: it can contain report
        // content, and this error is going into logs and Sentry.
        throw new AiProviderError(
          `Ollama response did not match the expected shape for task "${options.prompt.task}"`,
          'invalid-response',
          { cause },
        );
      }

      const inputTokens = response.prompt_eval_count ?? 0;
      const outputTokens = response.eval_count ?? 0;

      return {
        data: parsed,
        metadata: {
          provider: 'ollama',
          model: config.model,
          task: options.prompt.task,
          promptVersion: options.prompt.version,
          finishReason,
          latencyMs: Date.now() - startedAt,
          usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
          contentUsedForTraining: false,
          generatedAt: new Date().toISOString(),
        },
      };
    },
  };
}

/**
 * Converts the response schemas used in this codebase — written for Gemini,
 * in its OpenAPI dialect — into plain JSON Schema, which is what Ollama's
 * `format` accepts.
 *
 * The one difference that matters is `nullable: true`. Ollama ignores it, and
 * since those fields are also `required`, the model would be forced to invent
 * a string where the report has nothing — a laboratory name or a reference
 * range that does not exist. JSON Schema spells it `type: ['string', 'null']`.
 */
export function toJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toJsonSchema);
  if (schema === null || typeof schema !== 'object') return schema;

  const { nullable, ...rest } = schema as Record<string, unknown>;
  const converted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    converted[key] =
      key === 'properties' && value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([name, sub]) => [
              name,
              toJsonSchema(sub),
            ]),
          )
        : toJsonSchema(value);
  }

  if (nullable === true && typeof converted.type === 'string') {
    converted.type = [converted.type, 'null'];
    // An enum constrains the value as well as the type; null has to be allowed there too.
    if (Array.isArray(converted.enum)) converted.enum = [...converted.enum, null];
  }
  return converted;
}

function toProviderError(caught: unknown): AiProviderError {
  if (caught instanceof AiProviderError) return caught;

  const message = caught instanceof Error ? caught.message : String(caught);

  if (caught instanceof OllamaHttpError) {
    if (caught.status === 404) {
      // Almost always the model has not been pulled on that server. Not
      // retryable: the next attempt would 404 the same way.
      return new AiProviderError(
        `Ollama does not have the model (${message}). Run \`ollama pull <model>\` on the server.`,
        'invalid-response',
        { cause: caught },
      );
    }
    if (caught.status === 401 || caught.status === 403) {
      return new AiProviderError('Ollama rejected the request', 'unauthenticated', { cause: caught });
    }
    if (caught.status === 429) {
      return new AiProviderError('Ollama is overloaded', 'rate-limited', { cause: caught });
    }
    return new AiProviderError(`Ollama error ${caught.status}: ${message}`, 'unavailable', {
      cause: caught,
    });
  }

  if (caught instanceof Error && caught.name === 'AbortError') {
    return new AiProviderError('Ollama request timed out', 'timeout', { cause: caught });
  }

  // Connection refused, DNS failure: fetch throws a TypeError. The server is
  // down or unreachable — retryable, since a local server may be starting up.
  return new AiProviderError(`Ollama is unreachable: ${message}`, 'unavailable', { cause: caught });
}
