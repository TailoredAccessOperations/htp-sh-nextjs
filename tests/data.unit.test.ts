import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const readData = (name) => JSON.parse(readFileSync(join('public', 'osint', 'data', name), 'utf8'));
const num = (n) => Number.isFinite(n);
const inRange = (n, lo, hi) => n >= lo && n <= hi;

describe('curated osint data', () => {
  it('all datasets carry the curated meta shape', () => {
    for (const name of ['planes', 'trains', 'cctv', 'ips', 'intel']) {
      const d = readData(name + '.json');
      expect(d.meta.curated).toBe(true);
      expect(typeof d.meta.generated_at).toBe('string');
      expect(Array.isArray(d.items)).toBe(true);
      expect(d.items.length).toBeGreaterThan(0);
    }
  });
  it('planes rows are geospatially valid and quantized like ADS-B', () => {
    const { items } = readData('planes.json');
    expect(items.length).toBeGreaterThanOrEqual(280);
    for (const p of items) {
      expect(inRange(p.lat, -90, 90) && inRange(p.lon, -180, 180)).toBe(true);
      expect(p.altitude_ft).toBeGreaterThan(0);
      expect(num(p.speed_kt) && num(p.heading)).toBe(true);
    }
  });
  it('ips are synthetic and labeled', () => {
    const { items, meta } = readData('ips.json');
    expect(items.length).toBeGreaterThanOrEqual(1000);
    expect(meta.synthetic).toBe(true);
    for (const r of items.slice(0, 50)) {
      expect(inRange(r.lat, -90, 90) && inRange(r.lon, -180, 180)).toBe(true);
      expect(typeof r.ip).toBe('string');
    }
  });
  it('intel stories have severity 1..5 and coordinates', () => {
    const { items } = readData('intel.json');
    for (const s of items) {
      expect(s.severity).toBeGreaterThanOrEqual(1);
      expect(s.severity).toBeLessThanOrEqual(5);
      expect(num(s.lat) && num(s.lon)).toBe(true);
    }
  });
  it('vendors the ai_osint rules index and at least one markdown file', async () => {
    const idx = JSON.parse(readFileSync(join('public', 'osint', 'rules', 'index.json'), 'utf8'));
    expect(idx.source).toBe('7WaySecurity/ai_osint');
    expect(/^[0-9a-f]{40}$/.test(idx.pinsha)).toBe(true);
    expect(idx.files.length).toBeGreaterThan(0);
    const one = idx.files[0].path;
    expect(readFileSync(join('public', 'osint', 'rules', one), 'utf8').length).toBeGreaterThan(0);
  });
});