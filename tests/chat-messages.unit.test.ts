import { describe, it, expect } from 'vitest';
import { toWireRole, toWireMessages } from '../public/chat/chat-messages.js';

describe('chat wire-role translation', () => {
  // Regression: the renderer stores replies under the internal role 'ai'
  // (it drives the `msg-ai` class and the YOU/WIRE labels) but the worker at
  // src/chat.js only accepts 'user' and 'assistant'. Sending the internal
  // role verbatim made every turn after the first fail with
  // "message needs role user|assistant and non-empty content", and because
  // the client also pushed the failure text into the thread as an 'ai'
  // message, the error ratcheted: no later turn could recover.
  it("maps the internal 'ai' role to the wire's 'assistant'", () => {
    expect(toWireRole('ai')).toBe('assistant');
  });

  it('passes user through unchanged', () => {
    expect(toWireRole('user')).toBe('user');
  });

  it('leaves an already-correct assistant role alone', () => {
    expect(toWireRole('assistant')).toBe('assistant');
  });

  it('falls back to user for an unknown role rather than emitting an invalid one', () => {
    expect(toWireRole('nonsense')).toBe('user');
    expect(toWireRole(undefined)).toBe('user');
  });

  it('never emits a role the worker would reject', () => {
    const wire = toWireMessages([
      { role: 'user', text: 'hi' },
      { role: 'ai', text: 'hello' },
    ]);
    for (const m of wire) expect(['user', 'assistant']).toContain(m.role);
  });
});

describe('toWireMessages', () => {
  it('translates a mixed thread into valid wire messages', () => {
    expect(
      toWireMessages([
        { role: 'user', text: 'first' },
        { role: 'ai', text: 'reply' },
        { role: 'user', text: 'second' },
      ]),
    ).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'second' },
    ]);
  });

  it('drops entries with empty content so one bad row cannot 400 the turn', () => {
    expect(
      toWireMessages([
        { role: 'user', text: 'keep' },
        { role: 'ai', text: '' },
        { role: 'user', text: 'also keep' },
      ]),
    ).toEqual([
      { role: 'user', content: 'keep' },
      { role: 'user', content: 'also keep' },
    ]);
  });

  it('excludes failed-transmission entries, which are not model output', () => {
    expect(
      toWireMessages([
        { role: 'user', text: 'q' },
        { role: 'ai', text: 'TRANSMISSION FAILED: boom', failed: true },
        { role: 'ai', text: 'real answer' },
      ]),
    ).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'real answer' },
    ]);
  });

  it('coerces non-string content instead of emitting a non-string', () => {
    const wire = toWireMessages([{ role: 'user', text: 42 }]);
    expect(wire).toEqual([{ role: 'user', content: '42' }]);
  });

  it('tolerates a non-array thread', () => {
    expect(toWireMessages(null)).toEqual([]);
    expect(toWireMessages(undefined)).toEqual([]);
  });
});
