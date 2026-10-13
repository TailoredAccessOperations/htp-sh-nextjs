#!/usr/bin/env node
/**
 * Regenerates the curated /osint data layers + directory.json.
 * Deterministic (seeded PRNG) so rebuilds are reproducible; generated_at refreshes.
 * Run: node scripts/build-osint-data.mjs
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const OUT = join('public', 'osint', 'data');

/* ---- seeded PRNG (mulberry32) ---- */
const seed = (s) => () => {
  s |= 0; s = (s + 0x6d2b79f5) | 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const rand = seed(0x1337);
const between = (a, b) => a + rand() * (b - a);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const jitter = (am) => between(-am, am);

/* ---- anchor tables (real, stable references for the sample) ---- */
const AIRPORTS = [
  ['EGLL', 'Heathrow', 51.4706, -0.4619, 'LHR', 'BA'],
  ['KJFK', 'JFK', 40.6413, -73.7781, 'JFK', 'AA'],
  ['RJTT', 'Haneda', 35.5494, 139.7798, 'HND', 'JL'],
  ['VHHH', 'Chek Lap Kok', 22.3080, 113.9185, 'HKG', 'CX'],
  ['YSSY', 'Kingsford Smith', -33.9399, 151.1753, 'SYD', 'QF'],
  ['SABE', 'Ezeiza', -34.8222, -58.5358, 'EZE', 'AR'],
  ['FAOR', 'OR Tambo', -26.1337, 28.2420, 'JNB', 'SA'],
  ['OMDB', 'DXB', 25.2532, 55.3657, 'DXB', 'EK'],
  ['UUDD', 'Domodedovo', 55.4088, 37.9063, 'DME', 'SU'],
  ['CYYZ', 'Pearson', 43.6777, -79.6248, 'YYZ', 'AC'],
  ['EDDF', 'Frankfurt', 50.0379, 8.5622, 'FRA', 'LH'],
  ['LFPG', 'CDG', 49.0097, 2.5479, 'CDG', 'AF'],
  ['ZBAA', 'Beijing Capital', 40.0799, 116.6031, 'PEK', 'CA'],
  ['VIDP', 'Indira Gandhi', 28.5562, 77.1000, 'DEL', 'AI'],
  ['PHNL', 'Honolulu', 21.3245, -157.9251, 'HNL', 'HA'],
].map(([icao, name, lat, lon, code, op]) => ({ icao, name, lat, lon, code, op }));

const CITIES = [
  ['Manila', 14.5995, 120.9842, 'PH'],
  ['Oslo', 59.9139, 10.7522, 'NO'],
  ['Nairobi', -1.2921, 36.8219, 'KE'],
  ['Singapore', 1.3521, 103.8198, 'SG'],
  ['Sao Paulo', -23.5505, -46.6333, 'BR'],
  ['Tokyo', 35.6762, 139.6503, 'JP'],
  ['Cairo', 30.0444, 31.2357, 'EG'],
  ['Mexico City', 19.4326, -99.1332, 'MX'],
  ['Amsterdam', 52.3676, 4.9041, 'NL'],
  ['Sydney', -33.8688, 151.2093, 'AU'],
  ['Seoul', 37.5665, 126.9780, 'KR'],
  ['Lagos', 6.5244, 3.3792, 'NG'],
  ['Bucharest', 44.4268, 26.1025, 'RO'],
  ['Lisbon', 38.7223, -9.1393, 'PT'],
  ['Cape Town', -33.9249, 18.4241, 'ZA'],
  ['Reykjavik', 64.1466, -21.9426, 'IS'],
];

const CAMERAS = [
  ['Harbour Cam', 'Vancouver'],
  ['Kremlin Web', 'Moscow'],
  ['Rhine Bridge', 'Cologne'],
  ['Statue Square', 'Hong Kong'],
  ['Copacabana', 'Rio'],
  ['Times Square', 'New York'],
  ['Dubai Marina', 'Dubai'],
  ['Shibuya Crossing', 'Tokyo'],
  ['Champs Elysees', 'Paris'],
  ['Dam Square', 'Amsterdam'],
];

const OPERATORS = ['BA', 'AA', 'JL', 'CX', 'QF', 'AR', 'SA', 'EK', 'SU', 'AC', 'LH', 'AF', 'CA', 'AI', 'HA'];
const RAIL_OPERATORS = ['TGV', 'ICE', 'Shinkansen', 'Amtrak', 'Eurostar', 'NS', 'SNCF', 'RENFE'];
const RAIL_LINES = ['L1', 'L2', 'L3', 'L4', 'L5', 'AVE', 'Tohoku', 'Sanyo', 'Northeast Corridor'];
const FPS = [25, 30, 60];

const GEN_TS = new Date().toISOString();

/* planes */
const planes = [];
for (let i = 0; i < 300; i++) {
  const a = pick(AIRPORTS);
  const origin = pick(AIRPORTS);
  const dest = pick(AIRPORTS);
  const hdg = Math.round(between(0, 359));
  planes.push({
    id: 'ac' + i,
    icao24: (0x800000 + Math.floor(rand() * 0x7fffff)).toString(16).toUpperCase().padStart(6, '0'),
    callsign: pick(OPERATORS) + (1000 + Math.floor(rand() * 9000)),
    lat: +Math.min(90, Math.max(-90, a.lat + jitter(1.2))).toFixed(4),
    lon: +Math.min(180, Math.max(-180, a.lon + jitter(1.2))).toFixed(4),
    altitude_ft: Math.round(between(6000, 42000)),
    speed_kt: Math.round(between(180, 520)),
    heading: hdg,
    origin: origin.code,
    dest: dest.code,
    operator: a.op,
  });
}

/* trains */
const trains = [];
for (let i = 0; i < 150; i++) {
  const [city, lat, lon] = pick(CITIES);
  trains.push({
    id: 'tr' + i,
    line: pick(RAIL_LINES),
    operator: pick(RAIL_OPERATORS),
    lat: +Math.min(90, Math.max(-90, lat + jitter(0.8))).toFixed(4),
    lon: +Math.min(180, Math.max(-180, lon + jitter(0.8))).toFixed(4),
    heading: Math.round(between(0, 359)),
    speed_kmh: Math.round(between(0, 320)),
    status: pick(['running', 'stopped', 'delayed']),
  });
}

/* cctv */
const cams = [];
for (let i = 0; i < 200; i++) {
  const [name] = pick(CAMERAS);
  const [cname, clat, clon, cc] = pick(CITIES);
  cams.push({
    id: 'cam' + i,
    name: name + ' ' + (i % 7),
    country: cc,
    city: cname,
    lat: +Math.min(90, Math.max(-90, clat + jitter(0.35))).toFixed(4),
    lon: +Math.min(180, Math.max(-180, clon + jitter(0.35))).toFixed(4),
    fps: pick(FPS),
    status: pick(['online', 'online', 'offline']),
  });
}

/* synthetic ips (labeled) */
const ASNS = [15169, 16509, 3320, 3462, 7922, 4134, 8075, 13335, 32934, 24940];
const AGENCIES = ['ContinentTel', 'Wancom', 'GLBinet', 'MCNet', 'UsTel', 'HuaTel', 'ZenWire', 'SkyGrid', 'Nimbus', 'Halcyon'];
const ips = [];
const randIp = () => [10, 172, 192, 198, 169, 100][Math.floor(rand() * 6)] + '.' + Math.floor(rand() * 256) + '.' + Math.floor(rand() * 256) + '.' + (1 + Math.floor(rand() * 254));
for (let i = 0; i < 1200; i++) {
  const [city, lat, lon, country] = pick(CITIES);
  const org = pick(AGENCIES);
  ips.push({
    ip: randIp(),
    city, region: '', country,
    asn: pick(ASNS),
    org: org + ' ' + Math.floor(rand() * 99),
    lat: +Math.min(90, Math.max(-90, lat + jitter(0.6))).toFixed(4),
    lon: +Math.min(180, Math.max(-180, lon + jitter(0.6))).toFixed(4),
  });
}
ips.forEach((r, i) => { r.ip = '10.' + Math.floor((i / 256) % 256) + '.' + (i % 256) + '.' + (1 + Math.floor(rand() * 254)); });

/* intel (curated world-event stories, geolocated) */
const STORIES = [
  ['Severe flooding sweeps central Europe after record rainfall', 'Euractiv', 'floods', 5, 48.1, 12.6],
  ['Wildfire perimeter expands near Lisbon metro', 'Reuters', 'fires', 4, 38.72, -9.13],
  ['Major outage knocks out transit signals across Tokyo', 'NHK', 'infra', 4, 35.68, 139.69],
  ['Gridlock after cyber incident at Rotterdam port', 'PortToday', 'cyber', 3, 51.92, 4.48],
  ['Dust storm grounds regional flights north of Khartoum', 'Al Jazeera', 'weather', 3, 15.5, 32.5],
  ['Protests over power costs swell in Buenos Aires', 'Clarin', 'civil', 4, -34.6, -58.4],
  ['New undersea cable cut confirmed off Marseille', 'DataCentreNews', 'infra', 4, 43.3, 5.4],
  ['Typhoon watches over the South China Sea near Hainan', 'CMA', 'weather', 5, 19.2, 110.0],
  ['Rail strike delays commuter loops in Amsterdam', 'NS', 'transport', 2, 52.37, 4.9],
  ['Submarine duct failure suspected in Nairobi metro area', 'KenyaWire', 'infra', 2, -1.29, 36.82],
  ['Hail storm damages solar farms in Odisha', 'IndWire', 'weather', 3, 20.9, 85.5],
  ['Coastal fog delays ferries off Iceland south coast', 'MBL', 'weather', 2, 63.9, -21.0],
  ['GPS interference reported over the Black Sea corridor', 'EuroControl', 'cyber', 4, 44.5, 34.2],
  ['Sinkhole closes downtown street in Mexico City', 'El Universal', 'civil', 3, 19.43, -99.13],
  ['Cold snap triggers gas network strain across the Nordics', 'YLE', 'energy', 3, 60.1, 24.9],
];
const intel = STORIES.map(([title, source, category, severity, lat, lon], i) => ({
  id: 'intel' + i,
  title, source, category, severity,
  lat: +lat.toFixed(3), lon: +lon.toFixed(3),
  published_at: GEN_TS,
  summary: 'Curated flagship for layer demo — live refresh via INTEL FETCH replaces/augments.',
  url: source === 'Reuters' ? 'https://www.reuters.com/' : 'https://example-news.local/story/' + i,
})).concat(
  Array.from({ length: 25 }, (_, i) => {
    const c = pick(CITIES);
    return {
      id: 'intel' + (STORIES.length + i),
      title: 'Variance report ' + Math.floor(rand() * 9000) + ' — ' + c[0],
      source: pick(['RegionalWire', 'OSINTDesk', 'SectorReport']),
      category: pick(['crime', 'energy', 'transport', 'civil', 'cyber']),
      severity: 1 + Math.floor(rand() * 4),
      lat: +Math.min(90, Math.max(-90, c[1] + jitter(1.1))).toFixed(3),
      lon: +Math.min(180, Math.max(-180, c[2] + jitter(1.1))).toFixed(3),
      published_at: GEN_TS,
      summary: 'Seeded sample story for the INTEL layer.',
      url: 'https://example-news.local/story/' + (STORIES.length + i),
    };
  })
);
// Note: intel.json intentionally holds 40 stories total. A live refresh via the
// worker overlays 0..9 fresh stories on top (client-side), never replaces this file.

const write = (name, body) =>
  writeFile(join(OUT, name), JSON.stringify(body, null, 2) + '\n', 'utf8').then(() =>
    console.error(`  ✓ ${name}`));

const meta = (extra = {}) => ({ source: 'htp747ebk curated builder', generated_at: GEN_TS, curated: true, license: 'labeled synthetic sample', ...extra });

const chains = [
  { id: 'planes', label: 'planes', chain: 'HTP_PLANES', file: '/osint/data/planes.json', accent: '#3ed678', count: planes.length },
  { id: 'trains', label: 'trains', chain: 'HTP_TRAINS', file: '/osint/data/trains.json', accent: '#5ad1e6', count: trains.length },
  { id: 'cctv', label: 'cctv', chain: 'HTP_CCTV', file: '/osint/data/cctv.json', accent: '#e0a63b', count: cams.length },
  { id: 'ips', label: 'ips', chain: 'HTP_IPS', file: '/osint/data/ips.json', accent: '#e6c85a', count: ips.length },
  { id: 'intel', label: 'intel', chain: 'HTP_INTEL', file: '/osint/data/intel.json', accent: '#ff5c7a', count: intel.length },
];

await mkdir(OUT, { recursive: true });
await Promise.all([
  write('planes.json', { meta: meta(), items: planes }),
  write('trains.json', { meta: meta(), items: trains }),
  write('cctv.json', { meta: meta(), items: cams }),
  write('ips.json', { meta: meta({ synthetic: true }), items: ips }),
  write('intel.json', { meta: meta(), items: intel }),
  write('directory.json', {
    generated_at: GEN_TS,
    chains,
    tools: [
      { id: 'iplookup', label: 'ip lookup', action: 'iplookup' },
      { id: 'taranis', label: 'self-host taranis', action: 'taranis' },
    ],
    rules_index: '/osint/rules/index.json',
  }),
]);
console.error('✓ data layers written to ' + OUT);