#!/usr/bin/env python3
"""Re-check the Keybase easter47 OpenPGP manifest for https://htp.sh/money.

Confirms every file hash in public/btc/PGP-ATTESTATION.json, the Keybase
NaCl signature on the genesis-address claim, the operator-wallet Bitcoin
message signatures, and the detached OpenPGP signature.
"""

from __future__ import annotations

import base64
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"
ATTEST = PUBLIC / "btc" / "PGP-ATTESTATION.json"
SIG = PUBLIC / "btc" / "PGP-ATTESTATION.json.asc"
CLAIM = PUBLIC / "btc" / "easter47-btc-sig.json"
BTC_MESSAGE = PUBLIC / "dist" / "js" / "btc-message.min.js"


def die(msg: str) -> None:
    print(f"FAIL {msg}")
    sys.exit(1)


def unpack(data: bytes):
    i = 0

    def take(n: int) -> bytes:
        nonlocal i
        if i + n > len(data):
            raise ValueError("truncated msgpack")
        out = data[i : i + n]
        i += n
        return out

    def one():
        b = take(1)[0]
        if b <= 0x7F:
            return b
        if 0x80 <= b <= 0x8F:
            return {one(): one() for _ in range(b & 0x0F)}
        if 0x90 <= b <= 0x9F:
            return [one() for _ in range(b & 0x0F)]
        if 0xA0 <= b <= 0xBF:
            return take(b & 0x1F)
        if b == 0xC0:
            return None
        if b == 0xC2:
            return False
        if b == 0xC3:
            return True
        if b == 0xC4:
            return take(take(1)[0])
        if b == 0xCC:
            return take(1)[0]
        if b == 0xCD:
            return int.from_bytes(take(2), "big")
        if b == 0xCE:
            return int.from_bytes(take(4), "big")
        if b == 0xD9:
            return take(take(1)[0])
        if b == 0xDA:
            return take(int.from_bytes(take(2), "big"))
        raise ValueError(f"unsupported msgpack byte 0x{b:02x}")

    value = one()
    if i != len(data):
        raise ValueError("trailing msgpack")
    return value


def verify_keybase_claim() -> None:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    doc = json.loads(CLAIM.read_text())
    rec = doc["sigs"][0]
    raw = base64.b64decode(rec["sig"])
    sig_id = hashlib.sha256(raw).hexdigest() + "0f"
    if sig_id != rec["sig_id"]:
        die("easter47 sig_id does not match SHA-256 of the signature blob")
    outer = unpack(raw)
    body = outer[b"body"]
    pub = body[b"key"][2:34]
    try:
        Ed25519PublicKey.from_public_bytes(pub).verify(body[b"sig"], body[b"payload"])
    except InvalidSignature:
        die("easter47 ed25519 signature over the compact link")
    link = unpack(body[b"payload"])
    payload_hash = hashlib.sha256(rec["payload_json"].encode()).digest()
    if link[3] != payload_hash:
        die("easter47 payload_json is not bound to the signed link")
    inner = json.loads(rec["payload_json"])
    cc = inner["body"]["cryptocurrency"]
    if cc["type"] != "bitcoin" or cc["address"] != "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa":
        die("easter47 claim is not the published genesis address")
    if inner["body"]["key"]["username"] != "easter47":
        die("claim username is not easter47")
    print("PASS keybase claim crypto easter47 → 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")


def verify_wallet(att: dict) -> None:
    node = shutil.which("node")
    if not node:
        die("node is required to verify Bitcoin message signatures")
    script = f"""
import {{ verifyBitcoinMessage }} from {json.dumps(str(BTC_MESSAGE))};
const rows = {json.dumps(att["bitcoin"]["operator_wallet"]["signatures"])};
for (const row of rows) {{
  const got = await verifyBitcoinMessage(row.recovered_address, row.message, row.signature);
  if (!got.ok || got.recovered_compressed !== row.recovered_address) {{
    console.error("FAIL", row.name);
    process.exit(1);
  }}
}}
console.log("PASS operator wallet signatures", rows.length);
"""
    proc = subprocess.run([node, "--input-type=module", "-e", script], text=True)
    if proc.returncode != 0:
        die("operator wallet Bitcoin signatures")


def verify_files(att: dict) -> None:
    for row in att["files"]:
        path = PUBLIC / row["path"].lstrip("/")
        if not path.is_file():
            die(f"missing {row['path']}")
        data = path.read_bytes()
        got = hashlib.sha256(data).hexdigest()
        if got != row["sha256"] or len(data) != row["bytes"]:
            die(f"hash mismatch {row['path']}")
    print(f"PASS {len(att['files'])} file hashes")


def verify_pgp() -> None:
    gpg = shutil.which("gpg")
    if not gpg:
        die("gpg is required")
    proc = subprocess.run([gpg, "--verify", str(SIG), str(ATTEST)], text=True, capture_output=True)
    if proc.returncode != 0 or "Good signature" not in (proc.stderr + proc.stdout):
        sys.stderr.write(proc.stderr)
        die("OpenPGP detached signature")
    if "20867A78369EA23A420DF3C4D10E7AF2A93DE56B" not in (proc.stderr + proc.stdout).upper().replace(" ", ""):
        # gpg prints the long key id, not always the full fingerprint
        if "D10E7AF2A93DE56B" not in (proc.stderr + proc.stdout).upper().replace(" ", ""):
            die("signature key id is not the easter47 key")
    print("PASS OpenPGP signature")


def main() -> None:
    att = json.loads(ATTEST.read_text())
    if att.get("schema") != "htp-money-pgp-attestation-v1":
        die("unexpected attestation schema")
    if att["signer"]["pgp_fingerprint"] != "20867A78369EA23A420DF3C4D10E7AF2A93DE56B":
        die("signer fingerprint changed")
    wallet_import = att["bitcoin"]["operator_wallet"].get("import") or {}
    if wallet_import.get("private_keys_present") is not False:
        die("operator import private_keys_present must be false")
    if wallet_import.get("mode") != "watchonly":
        die("operator import mode must be watchonly")
    if att["bitcoin"]["genesis_coinbase"].get("imported") is not False:
        die("genesis coinbase must stay unimported")
    if att["bitcoin"]["operator_wallet"]["spend_control"] != "PASS":
        die("operator wallet is not PASS")
    if att["bitcoin"]["genesis_coinbase"]["spend_control"] != "NOT_PROVEN":
        die("genesis spend control must stay NOT_PROVEN")
    verify_files(att)
    verify_keybase_claim()
    verify_wallet(att)
    verify_pgp()
    paper = att["bitcoin"]["whitepaper"]
    if not paper["byte_identical"]:
        die("whitepaper copies diverged")
    pdf = (PUBLIC / "bitcoin.pdf").read_bytes()
    if pdf != (PUBLIC / "bitcoin.dat").read_bytes() or pdf != (PUBLIC / "wallet.dat").read_bytes():
        die("bitcoin.pdf, bitcoin.dat, and wallet.dat are not the same bytes")
    if hashlib.sha256(pdf).hexdigest() != paper["sha256"]:
        die("whitepaper sha256")
    print("PASS whitepaper byte identity")
    print("PASS money page PGP verification")


if __name__ == "__main__":
    main()
