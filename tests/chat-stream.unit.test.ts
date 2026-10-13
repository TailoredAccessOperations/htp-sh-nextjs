import { describe, it, expect } from 'vitest';
import {
  resolveMaxCompletionTokens,
  streamCharLimit,
  aiChunksToTextStream,
  DEFAULT_MAX_COMPLETION_TOKENS,
  MAX_COMPLETION_TOKENS_CEILING,
  CHARS_PER_TOKEN_ESTIMATE,
} from '../src/ai.js';
import { sseFromTextStream, wantsStream, SSE_HEADERS } from '../src/chat.js';

/** Build a ReadableStream that yields the given values then closes. */
function streamOf(values: unknown[]): ReadableStream<any> {
  return new ReadableStream({
    start(controller) {
      for (const v of values) controller.enqueue(v);
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += typeof value === 'string' ? value : decoder.decode(value);
  }
  return out;
}

describe('resolveMaxCompletionTokens', () => {
  // The original 1200 truncated generated code mid-file, returning
  // syntactically invalid output with no indication it was cut.
  it('defaults to the raised ceiling so long code replies are not cropped', () => {
    expect(DEFAULT_MAX_COMPLETION_TOKENS).toBe(16384);
    expect(resolveMaxCompletionTokens()).toBe(16384);
  });

  it('honours the current max_completion_tokens field', () => {
    expect(resolveMaxCompletionTokens({ max_completion_tokens: 4096 })).toBe(4096);
  });

  it('still accepts the deprecated max_tokens name from existing callers', () => {
    expect(resolveMaxCompletionTokens({ max_tokens: 900 })).toBe(900);
  });

  // 13333337 was requested once. It is ~51x the model's 262144-token context
  // window, so it can never be satisfied, and at $3.20/M output tokens a single
  // such request would cost ~$42.67. The clamp is the guard against that.
  it('clamps a request larger than the model context window can ever return', () => {
    expect(resolveMaxCompletionTokens({ max_completion_tokens: 13333337 })).toBe(MAX_COMPLETION_TOKENS_CEILING);
  });

  it('clamps rather than trusting an absurd value', () => {
    expect(resolveMaxCompletionTokens({ max_completion_tokens: Number.MAX_SAFE_INTEGER })).toBe(16384);
  });

  it('rejects zero, negative and non-finite values instead of passing them to the binding', () => {
    expect(resolveMaxCompletionTokens({ max_completion_tokens: 0 })).toBe(1);
    expect(resolveMaxCompletionTokens({ max_completion_tokens: -50 })).toBe(1);
    expect(resolveMaxCompletionTokens({ max_completion_tokens: NaN })).toBe(DEFAULT_MAX_COMPLETION_TOKENS);
    expect(resolveMaxCompletionTokens({ max_completion_tokens: Infinity })).toBe(DEFAULT_MAX_COMPLETION_TOKENS);
  });

  it('truncates fractional values to whole tokens', () => {
    expect(resolveMaxCompletionTokens({ max_completion_tokens: 1000.9 })).toBe(1000);
  });
});

describe('aiChunksToTextStream', () => {
  it('passes string chunks straight through', async () => {
    const out = await readAll(aiChunksToTextStream(streamOf(['hel', 'lo'])));
    expect(out).toBe('hello');
  });

  // Workers AI text models do not all emit the same chunk shape, so object
  // chunks go through the same extractor as the non-streaming path.
  it('extracts text from object chunks', async () => {
    const out = await readAll(aiChunksToTextStream(streamOf([{ response: 'from response' }, { text: ' field' }])));
    expect(out).toBe('from response field');
  });

  it('decodes Uint8Array chunks', async () => {
    const bytes = new TextEncoder().encode('bytes ok');
    const out = await readAll(aiChunksToTextStream(streamOf([bytes])));
    expect(out).toBe('bytes ok');
  });

  it('skips empty deltas rather than emitting blank frames', async () => {
    const out = await readAll(aiChunksToTextStream(streamOf(['', 'a', '', 'b', ''])));
    expect(out).toBe('ab');
  });

  // Regression: pull() that returns without enqueuing leaves the consumer's
  // pending read unresolved and the stream never calls pull again, so a source
  // of only empty chunks hung forever. Workers AI does emit empty deltas at
  // reasoning and tool boundaries, so this was reachable in production.
  it('terminates on an all-empty source instead of hanging', async () => {
    const out = await Promise.race([
      readAll(aiChunksToTextStream(streamOf(['', '', '']))),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hung')), 1000)),
    ]);
    expect(out).toBe('');
  });

  it('terminates on a single empty delta', async () => {
    const out = await Promise.race([
      readAll(aiChunksToTextStream(streamOf(['']))),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hung')), 1000)),
    ]);
    expect(out).toBe('');
  });

  it('propagates a source error instead of silently ending the stream', async () => {
    const boom = new ReadableStream({
      start(c) {
        c.error(new Error('upstream died'));
      },
    });
    await expect(readAll(aiChunksToTextStream(boom))).rejects.toThrow('upstream died');
  });
});

describe('sseFromTextStream', () => {
  it('frames every delta and closes with a done frame carrying totals', async () => {
    const sse = await readAll(sseFromTextStream(aiChunksToTextStream(streamOf(['abc', 'def']))));
    expect(sse).toContain('event: delta\ndata: {"text":"abc"}');
    expect(sse).toContain('event: delta\ndata: {"text":"def"}');
    expect(sse).toMatch(/event: done\ndata: \{"ok":true,"chars":6,"truncated":false,"ms":\d+\}/);
  });

  it('emits exactly one done frame', async () => {
    const sse = await readAll(sseFromTextStream(aiChunksToTextStream(streamOf(['x', 'y', 'z']))));
    expect(sse.match(/event: done/g)).toHaveLength(1);
  });

  it('reports a mid-stream failure as an error frame then closes, never a bare done', async () => {
    // Built with pull() rather than start(): calling controller.error() after an
    // enqueue in the same start() discards the queue, so the partial chunk
    // would never be delivered and the test would pass for the wrong reason.
    let step = 0;
    const flaky = new ReadableStream({
      pull(controller) {
        step += 1;
        if (step === 1) {
          controller.enqueue('partial');
          return;
        }
        controller.error(new Error('AI backend failed'));
      },
    });
    const sse = await readAll(sseFromTextStream(aiChunksToTextStream(flaky)));
    expect(sse).toContain('event: delta');
    expect(sse).toContain('"text":"partial"');
    expect(sse).toContain('event: error');
    expect(sse).not.toContain('event: done');
  });

  it('reports the reason on the error frame', async () => {
    const boom = new ReadableStream({
      start(c) {
        c.error(new Error('upstream died'));
      },
    });
    const sse = await readAll(sseFromTextStream(aiChunksToTextStream(boom)));
    expect(sse).toContain('"reason":"upstream died"');
  });

  it('reports the elapsed time and char count to onFinish', async () => {
    let seen: any = null;
    await readAll(sseFromTextStream(aiChunksToTextStream(streamOf(['12', '34'])), {}, (i) => (seen = i)));
    expect(seen.chars).toBe(4);
    expect(seen.ok).toBe(true);
    expect(typeof seen.ms).toBe('number');
  });

  // Cancelling must halt the AI read, otherwise a user who navigates away keeps
  // paying for generation nobody will read.
  it('cancels the underlying reader when the client aborts', async () => {
    let cancelled = false;
    const pending = new ReadableStream({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });
    const sse = sseFromTextStream(aiChunksToTextStream(pending), {}, () => {});
    const reader = sse.getReader();
    const reading = reader.read();
    reader.cancel('user left');
    await reading.catch(() => {});
    expect(cancelled).toBe(true);
  });

  it('flags an aborted stream to onFinish so it is not logged as complete', async () => {
    let seen: any = null;
    const pending = new ReadableStream({
      pull() {
        return new Promise(() => {});
      },
    });
    const sse = sseFromTextStream(aiChunksToTextStream(pending), {}, (i) => (seen = i));
    const reader = sse.getReader();
    const reading = reader.read();
    reader.cancel('user left');
    await reading.catch(() => {});
    expect(seen?.aborted).toBe(true);
  });
});

describe('sseFromTextStream output limit', () => {
  // Workers AI ignores both max_completion_tokens and max_tokens when
  // stream:true, so the character bound is the only thing preventing a
  // repetition loop from billing without limit. A real loop was measured at
  // 4.2M chars / ~$3.77 for a single "explain in 400 words" request.
  it('stops at the character limit and never exceeds it', async () => {
    const sse = await readAll(
      sseFromTextStream(aiChunksToTextStream(streamOf(['x'.repeat(1000)])), {}, null, 400),
    );
    const total = sse
      .split('\n\n')
      .filter((f) => f.startsWith('event: delta'))
      .map((f) => JSON.parse(f.split('data: ')[1]).text)
      .join('').length;
    expect(total).toBe(400);
  });

  it('announces the cut instead of passing a partial answer off as complete', async () => {
    const sse = await readAll(
      sseFromTextStream(aiChunksToTextStream(streamOf(['y'.repeat(2000)])), {}, null, 500),
    );
    expect(sse).toContain('event: truncated');
    expect(sse).toContain('output length limit reached');
    expect(sse).toMatch(/event: done\ndata: \{"ok":true,"chars":500,"truncated":true/);
  });

  it('cancels the upstream read at the limit, which is what stops the spend', async () => {
    let cancelled = false;
    let n = 0;
    const runaway = new ReadableStream({
      pull(controller) {
        n += 1;
        if (n > 500) return; // never ends on its own
        controller.enqueue('z'.repeat(200));
      },
      cancel() {
        cancelled = true;
      },
    });
    const sse = await readAll(
      sseFromTextStream(aiChunksToTextStream(runaway), {}, null, 1000),
    );
    expect(sse).toContain('event: truncated');
    expect(cancelled).toBe(true);
  });

  it('reports the truncation to onFinish', async () => {
    let seen: any = null;
    await readAll(
      sseFromTextStream(aiChunksToTextStream(streamOf(['q'.repeat(3000)])), {}, (i) => (seen = i), 800),
    );
    expect(seen.truncated).toBe(true);
    expect(seen.chars).toBe(800);
  });

  it('leaves a reply that fits completely untouched', async () => {
    const sse = await readAll(
      sseFromTextStream(aiChunksToTextStream(streamOf(['short reply'])), {}, null, 5000),
    );
    expect(sse).not.toContain('event: truncated');
    expect(sse).toMatch(/event: done\ndata: \{"ok":true,"chars":11,"truncated":false/);
  });

  it('spans multiple chunks without truncating below the limit', async () => {
    const sse = await readAll(
      sseFromTextStream(aiChunksToTextStream(streamOf(['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100)])), {}, null, 1000),
    );
    expect(sse).not.toContain('event: truncated');
  });
});

describe('streamCharLimit', () => {
  it('derives the char bound from the token ceiling', () => {
    expect(streamCharLimit(1000)).toBe(3500);
  });

  it('bounds the default chat generation to a sane size', () => {
    expect(streamCharLimit()).toBe(Math.floor(DEFAULT_MAX_COMPLETION_TOKENS * CHARS_PER_TOKEN_ESTIMATE));
    expect(streamCharLimit(DEFAULT_MAX_COMPLETION_TOKENS)).toBeLessThan(60_000);
  });

  it('floors at 256 chars so a tiny ceiling still returns text', () => {
    expect(streamCharLimit(1)).toBe(256);
    expect(streamCharLimit(0)).toBe(256);
    expect(streamCharLimit(-99)).toBe(256);
  });

  it('falls back to the default for a non-finite ceiling', () => {
    const fallback = Math.floor(DEFAULT_MAX_COMPLETION_TOKENS * CHARS_PER_TOKEN_ESTIMATE);
    expect(streamCharLimit(NaN)).toBe(fallback);
    expect(streamCharLimit(Infinity)).toBe(fallback);
  });
});

describe('wantsStream', () => {
  const req = (accept: string) => new Request('https://x/chat/api/ask', { headers: { accept } });

  it('honours an explicit stream flag in the body', () => {
    expect(wantsStream(req('application/json'), { stream: true })).toBe(true);
  });

  it('honours the text/event-stream Accept header', () => {
    expect(wantsStream(req('text/event-stream'), {})).toBe(true);
  });

  it('defaults to the non-streaming JSON path', () => {
    expect(wantsStream(req('application/json'), {})).toBe(false);
    expect(wantsStream(req('application/json'), { stream: false })).toBe(false);
  });
});

describe('SSE headers', () => {
  // Without no-store an intermediary can replay a cached generation.
  it('is never cacheable', () => {
    expect(SSE_HEADERS['Cache-Control']).toBe('no-store');
  });

  it('disables proxy buffering, which would hide the streaming behaviour', () => {
    expect(SSE_HEADERS['X-Accel-Buffering']).toBe('no');
  });

  it('declares an event stream content type', () => {
    expect(SSE_HEADERS['Content-Type']).toContain('text/event-stream');
  });
});
