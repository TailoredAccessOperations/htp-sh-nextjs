import { describe, expect, it } from 'vitest';
import {
  GENESIS,
  OPERATOR_LEGACY,
  OPERATOR_PRIMARY,
  PRIMARY_DESCRIPTOR,
  handleMoneyApi,
  rejectsPrivateMaterial,
} from '../src/spend-control.js';

const env = {
  SITE_SECURITY_RES_SECURITY_HEADERS: '0',
  SITE_SECURITY_RES_STRIP_XPOWEREDBY: '0',
};

const chain = () => Promise.resolve(new Response(JSON.stringify({
  chain_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 },
  mempool_stats: { tx_count: 0 },
}), { status: 200, headers: { 'content-type': 'application/json' } }));

async function call(path: string, body?: unknown) {
  const req = new Request(`https://htp.sh${path}`, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const res = await handleMoneyApi(req, env, { fetchImpl: chain });
  return { status: res.status, body: await res.json() };
}

describe('spend control API', () => {
  it('rechecks the published operator signatures and leaves genesis unproven', async () => {
    const { status, body } = await call('/api/money/spend-control');
    expect(status).toBe(200);
    expect(body.wallet.private_keys_present).toBe(false);
    expect(body.wallet.import_mode).toBe('watchonly');
    expect(body.wallet.legacy_signmessage.address).toBe(OPERATOR_LEGACY);
    expect(body.wallet.legacy_signmessage.spend_control).toBe('PASS');
    expect(body.wallet.legacy_signmessage.signatures).toHaveLength(2);
    expect(body.wallet.legacy_signmessage.signatures.every((row: { result: string }) => row.result === 'PASS')).toBe(true);
    expect(body.wallet.primary.address).toBe(OPERATOR_PRIMARY);
    expect(body.wallet.primary.spend_control).toBe('KEY_ABSENT');
    expect(body.genesis.address).toBe(GENESIS);
    expect(body.genesis.imported).toBe(false);
    expect(body.genesis.spend_control).toBe('NOT_PROVEN');
  });

  it('verifies a posted signature and does not promote genesis', async () => {
    const good = await call('/api/money/spend-control', {
      address: OPERATOR_LEGACY,
      message: 'easter47-mainnet-onchain-verify:2026-08-02T14:43:45Z:addr:15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s',
      signature: 'H0opWqfzI97M8Blr5hp4aEa7HYl4VEVyCBMpeRERuiNud0lYPzVp58joM9CFznSwAttj+rlV8fcSt0wkz2/xHH4=',
    });
    expect(good.status).toBe(200);
    expect(good.body.spend_control).toBe('PASS');
    expect(good.body.recovered_address).toBe(OPERATOR_LEGACY);

    const genesis = await call('/api/money/spend-control', {
      address: GENESIS,
      message: 'not the genesis key',
      signature: 'H0opWqfzI97M8Blr5hp4aEa7HYl4VEVyCBMpeRERuiNud0lYPzVp58joM9CFznSwAttj+rlV8fcSt0wkz2/xHH4=',
    });
    expect(genesis.body.spend_control).toBe('NOT_PROVEN');
    expect(genesis.body.ok).toBe(false);
  });

  it('imports only the published public descriptor', async () => {
    const wallet = await call('/api/money/wallet');
    expect(wallet.body.mode).toBe('watchonly');
    expect(wallet.body.genesis_imported).toBe(false);
    expect(wallet.body.descriptor).toBe(PRIMARY_DESCRIPTOR);

    const accepted = await call('/api/money/wallet/import', { descriptor: PRIMARY_DESCRIPTOR });
    expect(accepted.status).toBe(200);
    expect(accepted.body.accepted).toBe(true);

    const rejected = await call('/api/money/wallet/import', {
      descriptor: 'wpkh([deadbeef/84h/0h/0h/0/0]02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)#zzzzzzzz',
    });
    expect(rejected.status).toBe(422);
    expect(rejected.body.accepted).toBe(false);

    expect(rejectsPrivateMaterial({
      descriptor: 'wpkh(xprv9s21ZrQH143K3exampleprivatekeymaterial000000000000000000)#abcd',
    })).toBe(true);
    const secret = await call('/api/money/wallet/import', { xprv: 'xprv9s21ZrQH143K3exampleprivatekeymaterial000000000000000000' });
    expect(secret.status).toBe(400);
  });
});
