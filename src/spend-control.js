/**
 * Spend-control API for the easter47 operator wallet.
 *
 * GET  /api/money/spend-control     re-check the published BIP137 signatures
 * POST /api/money/spend-control     verify one {address, message, signature}
 * GET  /api/money/wallet            watch-only import document
 * POST /api/money/wallet/import     confirm a public descriptor; reject keys
 *
 * The genesis coinbase is never imported. A Keybase claim is not spend control.
 * Private keys, seeds, and extended private keys are refused.
 */
import { verifyBitcoinMessage } from "../public/dist/js/btc-message.min.js";
import { applyResponseSecurity } from "./security.js";
import { ipKey } from "./ai.js";

export const GENESIS = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
export const OPERATOR_LEGACY = "15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s";
export const OPERATOR_PRIMARY = "bc1q925c9f08xer3mdyvuxtqcz7mtjgm0ep8zlzd0f";
export const OPERATOR_TAPROOT = "bc1pz45hxlg5etw4h3pgpkec50my0zuqmnracqwu8xt6n44xysms8cwqvqg6dk";
export const OPERATOR_CHANGE = "bc1q3uklvvpd3lmm24c6uk0z3lq5zn9ssvmawvv3ut";
export const PRIMARY_DESCRIPTOR =
  "wpkh([cbbe345b/84h/0h/0h/0/0]030527d7ee94e6f3b83e99e436e8d41d23efe00c02932b3a2fdd8dd95dd3751f85)#gs3l57d5";

const PUBLISHED_SIGNATURES = [
  {
    name: "m5",
    address: OPERATOR_LEGACY,
    message: "easter47-mainnet-onchain-verify:2026-08-02T14:43:45Z:addr:15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s",
    signature: "H0opWqfzI97M8Blr5hp4aEa7HYl4VEVyCBMpeRERuiNud0lYPzVp58joM9CFznSwAttj+rlV8fcSt0wkz2/xHH4=",
  },
  {
    name: "seed",
    address: OPERATOR_LEGACY,
    message: "easter47-mainnet-wallet-seed:20260802T143414Z:addr:15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s",
    signature: "IMetZ0HEcnwVo6olPpoSeUtj+8RBnnoCBb7YUkxym+IDA67nP1mUGFsGwbaOPamaYGkD3Og4bSKkbB4B+KVElV4=",
  },
];

const SECRET_KEYS = new Set([
  "wif", "xprv", "yprv", "zprv", "tprv", "seed", "mnemonic",
  "private_key", "privatekey", "privkey", "secret",
]);
const EXTENDED_PRIV = /\b[xtyz]prv[1-9A-HJ-NP-Za-km-z]{20,}/;
const POST_LEDGER = new Map();
const POST_LIMIT = 30;
const POST_WINDOW_MS = 60_000;

function jsonResponse(request, env, status, data) {
  const res = new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
  return applyResponseSecurity(res, request, env || {});
}

function tooMany(request) {
  const key = ipKey(request);
  const now = Date.now();
  const bucket = (POST_LEDGER.get(key) || []).filter((t) => now - t < POST_WINDOW_MS);
  if (bucket.length >= POST_LIMIT) {
    POST_LEDGER.set(key, bucket);
    return true;
  }
  bucket.push(now);
  POST_LEDGER.set(key, bucket);
  if (POST_LEDGER.size > 512) {
    for (const k of POST_LEDGER.keys()) {
      POST_LEDGER.delete(k);
      if (POST_LEDGER.size <= 256) break;
    }
  }
  return false;
}

export function rejectsPrivateMaterial(body) {
  if (!body || typeof body !== "object") return false;
  for (const [key, value] of Object.entries(body)) {
    const norm = key.toLowerCase().replace(/-/g, "_");
    if (SECRET_KEYS.has(norm)) return true;
    if (typeof value === "string" && EXTENDED_PRIV.test(value)) return true;
    if (norm === "descriptor" && typeof value === "string" && /[xtyz]prv/.test(value)) return true;
  }
  return false;
}

export function importDocument() {
  return {
    schema: "htp-wallet-import-v1",
    wallet_name: "easter47-mainnet",
    network: "bitcoin-mainnet",
    mode: "watchonly",
    private_keys_present: false,
    private_keys_accepted_by_api: false,
    genesis_imported: false,
    descriptor: PRIMARY_DESCRIPTOR,
    addresses: {
      primary: OPERATOR_PRIMARY,
      legacy_signmessage: OPERATOR_LEGACY,
      taproot_tracked_only: OPERATOR_TAPROOT,
      change_tracked_only: OPERATOR_CHANGE,
    },
    bitcoin_core: {
      method: "importdescriptors",
      params: [[
        {
          desc: PRIMARY_DESCRIPTOR,
          timestamp: "now",
          internal: false,
          active: false,
        },
      ]],
    },
    note: "Watch-only import of the published primary descriptor. It cannot sign. Spend control of the legacy address is the BIP137 signatures. The genesis coinbase is not part of this wallet.",
  };
}

export async function checkSignature(address, message, signature) {
  const result = await verifyBitcoinMessage(address, message, signature);
  const recovered = result?.recovered_compressed || result?.recovered_uncompressed || null;
  const ok = result?.ok === true;
  let spend = "FAIL";
  if (ok) spend = "PASS";
  else if (address === GENESIS) spend = "NOT_PROVEN";
  return {
    ok,
    address,
    recovered_address: recovered,
    spend_control: spend,
    genesis: address === GENESIS,
    error: result?.error || null,
  };
}

async function chainAddress(address, fetchImpl) {
  try {
    const res = await fetchImpl(`https://blockstream.info/api/address/${encodeURIComponent(address)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: "unavailable", http: res.status };
    const body = await res.json();
    const chain = body.chain_stats || {};
    const mem = body.mempool_stats || {};
    return {
      status: "PASS",
      source: "blockstream",
      tx_count: chain.tx_count ?? null,
      funded_txo_sum: chain.funded_txo_sum ?? null,
      spent_txo_sum: chain.spent_txo_sum ?? null,
      mempool_tx_count: mem.tx_count ?? 0,
    };
  } catch (err) {
    return { status: "unavailable", error: err?.name || "fetch failed" };
  }
}

export async function spendControlReport(fetchImpl = fetch) {
  const signatures = [];
  for (const row of PUBLISHED_SIGNATURES) {
    const checked = await checkSignature(row.address, row.message, row.signature);
    signatures.push({
      name: row.name,
      address: row.address,
      message: row.message,
      signature: row.signature,
      result: checked.ok ? "PASS" : "FAIL",
      recovered_address: checked.recovered_address,
      spend_control: checked.spend_control,
    });
  }
  const legacyPass = signatures.every((row) => row.result === "PASS" && row.recovered_address === OPERATOR_LEGACY);
  const [primaryChain, legacyChain, genesisChain] = await Promise.all([
    chainAddress(OPERATOR_PRIMARY, fetchImpl),
    chainAddress(OPERATOR_LEGACY, fetchImpl),
    chainAddress(GENESIS, fetchImpl),
  ]);
  return {
    schema: "htp-spend-control-api-v1",
    generated_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    wallet: {
      name: "easter47-mainnet",
      network: "bitcoin-mainnet",
      import_mode: "watchonly",
      private_keys_present: false,
      descriptor: PRIMARY_DESCRIPTOR,
      primary: {
        address: OPERATOR_PRIMARY,
        descriptor_import: "watchonly",
        spend_control: "KEY_ABSENT",
        chain: primaryChain,
      },
      legacy_signmessage: {
        address: OPERATOR_LEGACY,
        spend_control: legacyPass ? "PASS" : "FAIL",
        method: "BIP137 recoverable ECDSA",
        signatures,
        chain: legacyChain,
      },
    },
    genesis: {
      address: GENESIS,
      imported: false,
      spend_control: "NOT_PROVEN",
      keybase_claim_crypto: "PASS",
      note: "Keybase identity claim only. This API does not import the genesis coinbase and has no signature for it.",
      chain: genesisChain,
    },
    endpoints: {
      report: "GET /api/money/spend-control",
      verify: "POST /api/money/spend-control",
      wallet: "GET /api/money/wallet",
      import: "POST /api/money/wallet/import",
    },
  };
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 8192) {
    return { error: "body too large" };
  }
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { error: "JSON object required" };
    }
    return { body };
  } catch {
    return { error: "invalid JSON" };
  }
}

function bad(request, env, status, error) {
  return jsonResponse(request, env, status, { schema: "htp-spend-control-api-v1", error });
}

export async function handleMoneyApi(request, env, deps = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const fetchImpl = deps.fetchImpl || fetch;
  const walletPath = path === "/api/money/wallet" || path === "/api/money/wallet/import";
  const spendPath = path === "/api/money/spend-control";
  if (!walletPath && !spendPath) return bad(request, env, 404, "not found");

  if (method === "GET" && path === "/api/money/spend-control") {
    return jsonResponse(request, env, 200, await spendControlReport(fetchImpl));
  }
  if (method === "GET" && path === "/api/money/wallet") {
    return jsonResponse(request, env, 200, importDocument());
  }
  if (method !== "POST") return bad(request, env, 405, "GET or POST");
  if (tooMany(request)) return bad(request, env, 429, "rate limit");

  const parsed = await readJson(request);
  if (parsed.error) return bad(request, env, 400, parsed.error);
  if (rejectsPrivateMaterial(parsed.body)) {
    return bad(request, env, 400, "private keys are not accepted");
  }

  if (path === "/api/money/wallet/import") {
    const descriptor = typeof parsed.body.descriptor === "string" ? parsed.body.descriptor.trim() : "";
    if (!descriptor) return bad(request, env, 400, "descriptor required");
    if (descriptor.length > 512) return bad(request, env, 400, "descriptor too long");
    const match = descriptor === PRIMARY_DESCRIPTOR;
    return jsonResponse(request, env, match ? 200 : 422, {
      ...importDocument(),
      accepted: match,
      submitted_descriptor: descriptor,
      error: match ? null : "descriptor is not the easter47 operator wallet",
    });
  }

  const address = typeof parsed.body.address === "string" ? parsed.body.address.trim() : "";
  const message = typeof parsed.body.message === "string" ? parsed.body.message : "";
  const signature = typeof parsed.body.signature === "string" ? parsed.body.signature.trim() : "";
  if (!address || !message || !signature) return bad(request, env, 400, "address, message, and signature required");
  if (address.length > 128 || message.length > 1024 || signature.length > 200) {
    return bad(request, env, 400, "field too long");
  }
  const checked = await checkSignature(address, message, signature);
  return jsonResponse(request, env, 200, {
    schema: "htp-spend-control-api-v1",
    ...checked,
  });
}
