/**
 * HTP AI + throttle shared helpers.
 * Workers AI text runs and per-IP throttling used by /osint/api and /chat/api.
 */
export const DEFAULT_MODEL = '@cf/qwen/qwen3.8-27b';
export const THROTTLE_LEDGER_CAP = 512;

/**
 * Default completion ceiling. Workers AI deprecates `max_tokens` in favour of
 * `max_completion_tokens`, so we send the new field and still accept the old
 * name from callers.
 *
 * 1200 was low enough to truncate generated code mid-file — a ~90 line Python
 * module came back cut off at `format="%(levelname)s: %(message`, with
 * nothing signalling the truncation. 16384 is ~14x that and still only ~6% of
 * the model's 262,144-token context window.
 *
 * This is a ceiling, not a target: billing is $3.20 per million output tokens
 * for @cf/qwen/qwen3.8-27b, so a runaway generation is expensive. The
 * practical bound is the context window, not this number.
 */
export const DEFAULT_MAX_COMPLETION_TOKENS = 16384;
export const MAX_COMPLETION_TOKENS_CEILING = 16384;

/**
 * Characters per output token, used to bound a *streamed* generation.
 *
 * Measured against @cf/qwen/qwen3.8-27b: `stream: true` ignores both
 * `max_completion_tokens` and the deprecated `max_tokens`. A 200-token request
 * returned 14,639 chars through the stream while the identical non-streaming
 * request returned 5. So on the streaming path the binding imposes no output
 * limit at all, and a degenerate repetition loop ran to 1.18M tokens
 * (~$3.77 for one message) before being killed.
 *
 * 3.5 is a conservative English/code ratio, so a legitimate reply finishes well
 * inside the bound and a runaway is cut within seconds. This restores the cost
 * guarantee the non-streaming path gets from the platform for free.
 */
export const CHARS_PER_TOKEN_ESTIMATE = 3.5;

/** Pull assistant text out of any AI.run() output shape (see osint.js history). */
export function textFromAiOutput(out) {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) {
    return out
      .map((o) => (o && typeof o.response === 'string' ? o.response : o && typeof o === 'string' ? o : ''))
      .join('');
  }
  if (out === null || typeof out !== 'object') return null;
  const scalar = (v) => (typeof v === 'string' ? v : null);
  const direct =
    scalar(out.response) ||
    scalar(out.output) ||
    scalar(out.description) ||
    scalar(out.result) ||
    scalar(out.text);
  if (direct) return direct;
  if (Array.isArray(out.choices)) {
    const hit = out.choices
      .map((c) => c?.message?.content ?? c?.text ?? '')
      .filter((s) => typeof s === 'string' && s)
      .join('');
    if (hit) return hit;
    const reasoning = out.choices
      .map((c) => c?.message?.reasoning_content ?? c?.message?.reasoning ?? '')
      .filter((s) => typeof s === 'string' && s)
      .join('');
    if (reasoning) return reasoning;
  }
  if (out.data && typeof out.data === 'object') return textFromAiOutput(out.data);
  return null;
}

/**
 * Resolve a caller's requested completion ceiling.
 * Accepts either the current `max_completion_tokens` or the deprecated
 * `max_tokens` so existing callers keep working, and clamps to the ceiling so
 * no caller can ask for more than the context window can ever return.
 */
export function resolveMaxCompletionTokens(opts = {}) {
  const requested = Number.isFinite(opts.max_completion_tokens)
    ? opts.max_completion_tokens
    : Number.isFinite(opts.max_tokens)
      ? opts.max_tokens
      : DEFAULT_MAX_COMPLETION_TOKENS;
  return Math.min(Math.max(1, Math.trunc(requested)), MAX_COMPLETION_TOKENS_CEILING);
}

function resolveModel(env) {
  return (env.OSINT_AI_MODEL || DEFAULT_MODEL).trim();
}

/** Run a text-only chat against the Workers AI model configured via OSINT_AI_MODEL. */
export async function runTextAi(env, messages, opts = {}) {
  const model = resolveModel(env);
  const max_completion_tokens = resolveMaxCompletionTokens(opts);
  const out = await env.AI.run(model, { messages, max_completion_tokens });
  const text = textFromAiOutput(out);
  if (text) return text;
  throw new Error(`workerd AI returned an unexpected shape (${Array.isArray(out) ? 'array' : typeof out})`);
}

/**
 * Streaming variant. Returns a ReadableStream of plain text deltas.
 *
 * Why this exists: the model generates at roughly 10-20 tok/s, so a 2000-token
 * reply can run past 340s. With a JSON response the client waits in silence and
 * then gets a Cloudflare internal error. Streaming turns the same generation
 * into visible progress, and lets the client abort early and stop paying for
 * tokens nobody will read.
 *
 * Chunk shapes vary across Workers AI text models, so each chunk goes through
 * the same extractor as the non-streaming path rather than assuming a string.
 */
export async function streamTextAi(env, messages, opts = {}) {
  const model = resolveModel(env);
  const max_completion_tokens = resolveMaxCompletionTokens(opts);
  const out = await env.AI.run(model, { messages, stream: true, max_completion_tokens });
  if (!out || typeof out.getReader !== 'function') {
    throw new Error(`workerd AI did not return a stream (${Array.isArray(out) ? 'array' : typeof out})`);
  }
  return out;
}

/**
 * Hard output bound for a streamed generation, in characters.
 *
 * The binding ignores token limits when streaming, so this is the only thing
 * standing between a repetition loop and an unbounded bill. Floored at 256
 * chars so a tiny token ceiling still yields some text.
 */
export function streamCharLimit(maxTokens = DEFAULT_MAX_COMPLETION_TOKENS) {
  const n = Number.isFinite(maxTokens) ? Math.trunc(maxTokens) : DEFAULT_MAX_COMPLETION_TOKENS;
  return Math.max(Math.floor(n * CHARS_PER_TOKEN_ESTIMATE), 256);
}

/**
 * Pull a readable stream of raw AI chunks into a readable stream of text deltas.
 * Kept separate from `streamTextAi` so it can be unit-tested without a binding.
 */
export function aiChunksToTextStream(source) {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let closed = false;
  // Workers AI streams OpenAI-style SSE bytes (`data: {choices:[{delta}]}`).
  // Forwarding those bytes verbatim put raw JSON in the chat bubble, so parse
  // complete lines and keep only answer text (delta.content / legacy
  // `response`). Reasoning deltas are dropped. Plain text passes through.
  let sseMode = null;
  let lineBuf = '';
  const fromRaw = (raw) => {
    if (sseMode === null) {
      const head = raw.trimStart();
      if (!head) return '';
      sseMode = head.startsWith('data:') || head.startsWith('event:');
    }
    if (!sseMode) return raw;
    lineBuf += raw;
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop();
    let out = '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let obj;
      try { obj = JSON.parse(payload); } catch { continue; }
      const c = obj && Array.isArray(obj.choices) ? obj.choices[0] : null;
      const piece = c?.delta?.content ?? c?.text ?? (typeof obj?.response === 'string' ? obj.response : '');
      if (typeof piece === 'string') out += piece;
    }
    return out;
  };

  const stop = async () => {
    if (closed) return;
    closed = true;
    // `cancel()` returns a Promise; an un-awaited rejection is unhandled in
    // workerd, so the catch below would never run. Await it.
    try {
      await reader.cancel();
    } catch {
      /* already torn down */
    }
  };

  return new ReadableStream({
    async pull(controller) {
      if (closed) return;
      // Loop until we emit text, reach the end, or fail.
      //
      // Returning from pull() without enqueuing leaves the consumer's already
      // pending read unresolved, and the stream will not call pull again on its
      // own — so a source of nothing but empty chunks would hang forever.
      // Workers AI does emit empty deltas (at reasoning and tool boundaries),
      // so this is reachable, not theoretical.
      for (;;) {
        if (closed) return;
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          closed = true;
          controller.error(err);
          return;
        }
        if (chunk.done) {
          closed = true;
          try {
            controller.close();
          } catch {
            /* already closed by cancel */
          }
          return;
        }
        let text = '';
        if (typeof chunk.value === 'string') {
          text = fromRaw(chunk.value);
        } else if (chunk.value instanceof Uint8Array) {
          text = fromRaw(decoder.decode(chunk.value, { stream: true }));
        } else {
          text = textFromAiOutput(chunk.value) || '';
        }
        if (text) {
          controller.enqueue(text);
          return;
        }
        // Empty delta: go round again rather than yielding nothing.
      }
    },
    async cancel() {
      await stop();
    },
  });
}

/** Small per-key ledger throttle. Returns true when the call should be rejected. */
export function throttleBy(map, key, ms) {
  const now = Date.now();
  const last = map.get(key) || 0;
  if (now - last < ms) return true;
  map.set(key, now);
  if (map.size > THROTTLE_LEDGER_CAP) {
    for (const k of map.keys()) {
      map.delete(k);
      if (map.size <= THROTTLE_LEDGER_CAP / 2) break;
    }
  }
  return false;
}

/** Client IP for ledger keys, first header value, truncated. */
export function ipKey(request) {
  return (request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || 'anon')
    .split(',')[0]
    .trim()
    .slice(0, 64);
}