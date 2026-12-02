import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadAiConfig } from '../config';
import { HEALTH_CHECK } from '../prompts';
import { createOllamaProvider, toJsonSchema } from '../providers/ollama';
import { AiProviderError } from '../types';

const config = { ...loadAiConfig({ AI_PROVIDER: 'ollama' } as NodeJS.ProcessEnv), maxRetries: 0 };

function mockFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const okSchema = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
};

function generate() {
  return createOllamaProvider(config).generate({
    prompt: HEALTH_CHECK,
    input: 'ping',
    responseSchema: okSchema,
    parse: (raw) => raw as { ok: boolean },
    maxOutputTokens: 64,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Ollama provider', () => {
  it('sends system prompt, input, schema and limits to /api/chat', async () => {
    const fetchMock = mockFetch(200, {
      message: { content: '{"ok":true}' },
      done_reason: 'stop',
      prompt_eval_count: 12,
      eval_count: 4,
    });

    const result = await generate();

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://localhost:11434/api/chat');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('llama3.1:8b');
    expect(body.stream).toBe(false);
    expect(body.messages).toEqual([
      { role: 'system', content: HEALTH_CHECK.system },
      { role: 'user', content: 'ping' },
    ]);
    expect(body.format).toEqual(okSchema);
    expect(body.options).toEqual({ temperature: 0, num_predict: 64 });

    expect(result.data).toEqual({ ok: true });
    expect(result.metadata.provider).toBe('ollama');
    expect(result.metadata.usage).toEqual({ inputTokens: 12, outputTokens: 4, totalTokens: 16 });
    expect(result.metadata.contentUsedForTraining).toBe(false);
  });

  it('reports truncated JSON distinctly', async () => {
    mockFetch(200, { message: { content: '{"ok":' }, done_reason: 'length' });
    await expect(generate()).rejects.toMatchObject({ code: 'truncated' });
  });

  it('rejects output that does not parse', async () => {
    mockFetch(200, { message: { content: 'not json' }, done_reason: 'stop' });
    await expect(generate()).rejects.toMatchObject({ code: 'invalid-response' });
  });

  it('treats a missing model as a non-retryable error that says what to do', async () => {
    mockFetch(404, '{"error":"model \\"llama3.1:8b\\" not found"}');
    const error = await generate().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AiProviderError);
    expect((error as AiProviderError).retryable).toBe(false);
    expect((error as AiProviderError).message).toContain('ollama pull');
  });

  it('treats an unreachable server as retryable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    const error = await generate().catch((caught: unknown) => caught);
    expect((error as AiProviderError).code).toBe('unavailable');
    expect((error as AiProviderError).retryable).toBe(true);
  });
});

describe('toJsonSchema', () => {
  it('turns nullable fields into JSON Schema null unions', () => {
    // Without this, a `required` nullable field would force the model to make
    // up a value — a lab name or reference range the report does not have.
    expect(
      toJsonSchema({
        type: 'object',
        properties: {
          unit: { type: 'string', nullable: true },
          low: { type: 'number', nullable: true },
          confidence: { type: 'string', enum: ['high', 'low'] },
          level: { type: 'string', enum: ['a'], nullable: true },
        },
        required: ['unit', 'low', 'confidence', 'level'],
      }),
    ).toEqual({
      type: 'object',
      properties: {
        unit: { type: ['string', 'null'] },
        low: { type: ['number', 'null'] },
        confidence: { type: 'string', enum: ['high', 'low'] },
        level: { type: ['string', 'null'], enum: ['a', null] },
      },
      required: ['unit', 'low', 'confidence', 'level'],
    });
  });

  it('recurses into array items', () => {
    expect(
      toJsonSchema({ type: 'array', items: { type: 'string', nullable: true } }),
    ).toEqual({ type: 'array', items: { type: ['string', 'null'] } });
  });

  it('does not treat a property literally named "nullable" as the keyword', () => {
    expect(
      toJsonSchema({ type: 'object', properties: { nullable: { type: 'boolean' } } }),
    ).toEqual({ type: 'object', properties: { nullable: { type: 'boolean' } } });
  });
});
