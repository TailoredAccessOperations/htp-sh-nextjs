import { describe, it, expect } from 'vitest';
import { textFromAiOutput, throttleBy, ipKey } from '../src/ai.js';

describe('textFromAiOutput', () => {
  it('extracts from {response} and from choices[].message.content', () => {
    expect(textFromAiOutput({ response: 'hello' })).toBe('hello');
    expect(textFromAiOutput({ choices: [{ message: { content: 'world' } }] })).toBe('world');
  });
  it('recurses into data and tolerates null', () => {
    expect(textFromAiOutput({ data: { output: 'deep' } })).toBe('deep');
    expect(textFromAiOutput(null)).toBeNull();
    expect(textFromAiOutput({})).toBeNull();
  });
});

describe('throttleBy', () => {
  it('blocks a second call within the window, allows after', async () => {
    const map = new Map();
    expect(throttleBy(map, 'a', 100)).toBe(false);
    expect(throttleBy(map, 'a', 100)).toBe(true);
    await new Promise((r) => setTimeout(r, 110));
    expect(throttleBy(map, 'a', 100)).toBe(false);
  });
});

describe('ipKey', () => {
  it('falls back to anon and strips header lists', () => {
    const req = (val) => new Request('http://x/', { headers: val ? { 'x-forwarded-for': val } : {} });
    expect(ipKey(req('1.2.3.4, 5.6.7.8'))).toBe('1.2.3.4');
    expect(ipKey(req(null))).toBe('anon');
  });
});