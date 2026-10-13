#!/usr/bin/env bash
# Import the published easter47 mainnet wallet as watch-only Bitcoin Core.
# Refuses to create a new key and does not import the genesis coinbase.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SPEC="$ROOT/public/btc/WALLET-IMPORT.json"
AUTH_DIR="${HOME}/.bitcoin/easter47-mainnet"
CONF="$AUTH_DIR/bitcoin.conf"
STATUS="$AUTH_DIR/import-status.json"
CONTAINER="${EASTER47_WALLET_CONTAINER:-easter47-wallet}"
IMAGE="${EASTER47_BITCOIN_IMAGE:-bitcoin/bitcoin:28.1}"
HOST_PORT="${EASTER47_RPC_PORT:-8332}"
DATADIR="$AUTH_DIR/datadir"

python3 - "$SPEC" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
assert doc["mode"] == "watchonly"
assert doc["private_keys_present"] is False
assert doc["genesis"]["import"] is False
assert doc["genesis"]["address"] == "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"
print("spec ok", doc["wallet_name"])
PY

mkdir -p "$AUTH_DIR" "$DATADIR"
chmod 700 "$AUTH_DIR" "$DATADIR"
if [[ ! -f "$CONF" ]]; then
  umask 077
  pass="$(openssl rand -hex 24)"
  cat >"$CONF" <<EOF
server=1
txindex=0
listen=0
dnsseed=0
dns=0
connect=0
maxconnections=0
blocksonly=1
rpcbind=0.0.0.0
rpcallowip=0.0.0.0/0
rpcuser=easter47
rpcpassword=${pass}
EOF
  chmod 600 "$CONF"
fi

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker pull "$IMAGE"
fi

if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  docker start "$CONTAINER" >/dev/null
else
  docker run -d --name "$CONTAINER" \
    --restart unless-stopped \
    -e "UID=$(id -u)" \
    -p "127.0.0.1:${HOST_PORT}:8332" \
    -v "${DATADIR}:/home/bitcoin/.bitcoin" \
    -v "${CONF}:/bitcoin.conf:ro" \
    "$IMAGE" \
    -conf=/bitcoin.conf -printtoconsole=0
fi

rpc() {
  docker exec --user bitcoin "$CONTAINER" \
    bitcoin-cli -conf=/bitcoin.conf -datadir=/home/bitcoin/.bitcoin "$@"
}

echo "waiting for Bitcoin Core RPC on 127.0.0.1:${HOST_PORT}"
for _ in $(seq 1 60); do
  if rpc getblockchaininfo >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
rpc getblockchaininfo >/dev/null

chain="$(rpc getblockchaininfo | python3 -c 'import json,sys; print(json.load(sys.stdin)["chain"])')"
test "$chain" = "main"

if ! rpc listwallets | python3 -c 'import json,sys; raise SystemExit(0 if "easter47-mainnet" in json.load(sys.stdin) else 1)'; then
  rpc createwallet "easter47-mainnet" true true "" false true true >/dev/null
fi
rpc loadwallet "easter47-mainnet" >/dev/null 2>&1 || true

wcli() { rpc -rpcwallet=easter47-mainnet "$@"; }

info="$(wcli getwalletinfo)"
python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["private_keys_enabled"] is False' "$info"

import_one() {
  local desc="$1"
  local payload
  payload="$(python3 -c 'import json,sys; print(json.dumps([{"desc":sys.argv[1],"timestamp":"now","internal":False,"active":False}]))' "$desc")"
  local out
  out="$(wcli importdescriptors "$payload")"
  python3 -c 'import json,sys; row=json.loads(sys.argv[1])[0]; err=row.get("error") or {}; ok=row.get("success") or err.get("code") in (-4, -8); raise SystemExit(0 if ok else 1)' "$out"
}

checksummed() {
  local raw="$1"
  wcli getdescriptorinfo "$raw" | python3 -c 'import json,sys; print(json.load(sys.stdin)["descriptor"])'
}

primary="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["descriptors"][0]["desc"])' "$SPEC")"
import_one "$primary"
derived="$(wcli deriveaddresses "$primary" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0])')"
test "$derived" = "bc1q925c9f08xer3mdyvuxtqcz7mtjgm0ep8zlzd0f"

python3 - "$SPEC" <<'PY' >"$AUTH_DIR/addr-descriptors.txt"
import json, sys
doc = json.load(open(sys.argv[1]))
addrs = [doc["descriptors"][1]["address"]]
addrs += [row["address"] for row in doc["tracked_without_keys"]]
for addr in addrs:
    if addr == "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa":
        raise SystemExit("refusing genesis")
    print(f"addr({addr})")
PY

while IFS= read -r raw; do
  import_one "$(checksummed "$raw")"
done <"$AUTH_DIR/addr-descriptors.txt"

legacy_msg="easter47-mainnet-onchain-verify:2026-08-02T14:43:45Z:addr:15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s"
legacy_sig="H0opWqfzI97M8Blr5hp4aEa7HYl4VEVyCBMpeRERuiNud0lYPzVp58joM9CFznSwAttj+rlV8fcSt0wkz2/xHH4="
seed_msg="easter47-mainnet-wallet-seed:20260802T143414Z:addr:15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s"
seed_sig="IMetZ0HEcnwVo6olPpoSeUtj+8RBnnoCBb7YUkxym+IDA67nP1mUGFsGwbaOPamaYGkD3Og4bSKkbB4B+KVElV4="
m5="$(wcli verifymessage "15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s" "$legacy_sig" "$legacy_msg")"
seed="$(wcli verifymessage "15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s" "$seed_sig" "$seed_msg")"
test "$m5" = "true"
test "$seed" = "true"

primary_info="$(wcli getaddressinfo "$derived")"
python3 - "$STATUS" "$primary_info" "$m5" "$seed" <<'PY'
import json, sys
status_path, info_raw, m5, seed = sys.argv[1:]
info = json.loads(info_raw)
doc = {
    "wallet_name": "easter47-mainnet",
    "network": "main",
    "mode": "watchonly",
    "private_keys_enabled": False,
    "primary_address": info.get("address"),
    "primary_ismine": info.get("ismine"),
    "primary_solvable": info.get("solvable"),
    "primary_iswatchonly": info.get("iswatchonly"),
    "legacy_signmessage": "15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s",
    "verifymessage_m5": m5 == "true",
    "verifymessage_seed": seed == "true",
    "genesis_imported": False,
    "genesis_spend_control": "NOT_PROVEN",
}
assert doc["primary_address"] == "bc1q925c9f08xer3mdyvuxtqcz7mtjgm0ep8zlzd0f"
assert doc["primary_ismine"] is True
assert doc["primary_solvable"] is True
assert doc["verifymessage_m5"] and doc["verifymessage_seed"]
open(status_path, "w").write(json.dumps(doc, indent=2) + "\n")
print("import ok", doc["primary_address"], "watchonly", doc["primary_iswatchonly"])
PY

chmod 600 "$STATUS"
echo "status $STATUS"
echo "RPC 127.0.0.1:${HOST_PORT} wallet easter47-mainnet"
