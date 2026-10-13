#!/usr/bin/env python3
"""Localhost verifier for https://htp.sh/money against Bitcoin Core RPC.

Bitcoin Core stays on 127.0.0.1:8332. This process binds 127.0.0.1:8342,
copies the published money files onto local disk, and checks signatures,
descriptors, and file hashes with the watch-only wallet. Private keys are
refused. The genesis coinbase is not imported. Chain download is not started.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"
ATTEST = PUBLIC / "btc" / "PGP-ATTESTATION.json"
HOME = Path.home() / ".bitcoin" / "easter47-mainnet"
CONF = HOME / "bitcoin.conf"
MIRROR = HOME / "money-mirror"
REPORT = HOME / "money-rpc-report.json"
ORIGIN = "https://htp.sh"
RPC_URL = "http://127.0.0.1:8332"
LISTEN = ("127.0.0.1", 8342)
WALLET = "easter47-mainnet"
GENESIS = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"
LEGACY = "15tWKRJHfR62tvJ4uaVGasJ2eXffVTn56s"
PRIMARY = "bc1q925c9f08xer3mdyvuxtqcz7mtjgm0ep8zlzd0f"
PRIMARY_DESC = (
    "wpkh([cbbe345b/84h/0h/0h/0/0]030527d7ee94e6f3b83e99e436e8d41d23efe00c02932b3a2fdd8dd95dd3751f85)#gs3l57d5"
)
EXTENDED_PRIV = re.compile(r"\b[xtyz]prv[1-9A-HJ-NP-Za-km-z]{20,}")
SECRET_KEYS = {
    "wif", "xprv", "yprv", "zprv", "tprv", "seed", "mnemonic",
    "private_key", "privatekey", "privkey", "secret",
}

NODE_METHODS = {
    "getblockchaininfo": [],
    "getnetworkinfo": [],
    "validateaddress": ["address"],
    "listwallets": [],
}
WALLET_METHODS = {
    "getwalletinfo": [],
    "getaddressinfo": ["address"],
    "verifymessage": ["address", "signature", "message"],
    "getdescriptorinfo": ["descriptor"],
    "deriveaddresses": ["descriptor"],
    "listdescriptors": [],
}


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_rpc_auth() -> tuple[str, str]:
    user = password = None
    for line in CONF.read_text().splitlines():
        if line.startswith("rpcuser="):
            user = line.split("=", 1)[1]
        elif line.startswith("rpcpassword="):
            password = line.split("=", 1)[1]
    if not user or not password:
        raise SystemExit("bitcoin.conf is missing rpcuser or rpcpassword")
    return user, password


def redact(text: str, secret: str) -> str:
    if secret and secret in text:
        return text.replace(secret, "[redacted]")
    return text


def private_material(value) -> bool:
    if isinstance(value, dict):
        for key, item in value.items():
            norm = str(key).lower().replace("-", "_")
            if norm in SECRET_KEYS or private_material(item):
                return True
    elif isinstance(value, list):
        return any(private_material(item) for item in value)
    elif isinstance(value, str) and EXTENDED_PRIV.search(value):
        return True
    return False


class BitcoinRPC:
    def __init__(self, user: str, password: str):
        self.user = user
        self.password = password
        token = base64.b64encode(f"{user}:{password}".encode()).decode()
        self.auth = f"Basic {token}"

    def call(self, method: str, params: list, wallet: str | None = None):
        url = RPC_URL if not wallet else f"{RPC_URL}/wallet/{wallet}"
        body = json.dumps({"jsonrpc": "1.0", "id": "htp-money", "method": method, "params": params}).encode()
        req = urllib.request.Request(url, data=body, headers={
            "content-type": "application/json",
            "authorization": self.auth,
        })
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                payload = json.loads(res.read().decode())
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "replace")
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError:
                raise RuntimeError(redact(f"RPC HTTP {err.code}", self.password)) from None
        except urllib.error.URLError as err:
            raise RuntimeError("Bitcoin Core RPC is not reachable on 127.0.0.1:8332") from err
        if payload.get("error"):
            message = payload["error"].get("message") or "RPC error"
            code = payload["error"].get("code")
            raise RuntimeError(redact(f"{message} ({code})", self.password))
        return payload.get("result")


def fetch_url(url: str) -> tuple[int, bytes]:
    req = urllib.request.Request(url, headers={"accept": "*/*", "user-agent": "htp-money-rpc/1"})
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_mirror(rel: str, data: bytes) -> None:
    dest = MIRROR / "htp.sh" / rel.lstrip("/")
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)


def chain_row(rpc: BitcoinRPC, address: str, info: dict) -> dict:
    blocks = info.get("blocks") or 0
    if blocks < 1 or info.get("initialblockdownload"):
        return {"address": address, "status": "NOT_SYNCED", "source": "bitcoin-core", "blocks": blocks}
    try:
        scan = rpc.call("scantxoutset", ["start", [f"addr({address})"]], WALLET)
    except RuntimeError as err:
        return {"address": address, "status": "unavailable", "error": str(err)}
    return {
        "address": address,
        "status": "PASS",
        "source": "bitcoin-core",
        "txouts": scan.get("txouts"),
        "total_amount": scan.get("total_amount"),
    }


def verify_all(rpc: BitcoinRPC) -> dict:
    attest = json.loads(ATTEST.read_text())
    files = []
    local_bad = []
    live_bad = []
    MIRROR.mkdir(parents=True, exist_ok=True)
    os.chmod(MIRROR, 0o700)

    try:
        page_status, page_body = fetch_url(f"{ORIGIN}/money")
    except Exception as err:  # noqa: BLE001
        page_status, page_body, page_error = 0, b"", err.__class__.__name__
    else:
        page_error = None
    if page_status == 200:
        write_mirror("money", page_body)
    page_hash = sha256(page_body) if page_status == 200 else None

    for row in attest["files"]:
        rel = row["path"]
        local_path = PUBLIC / rel.lstrip("/")
        local_bytes = local_path.read_bytes() if local_path.is_file() else b""
        local_hash = sha256(local_bytes) if local_path.is_file() else None
        local_ok = local_hash == row["sha256"] and local_path.is_file() and local_path.stat().st_size == row["bytes"]
        if not local_ok:
            local_bad.append(rel)
        try:
            status, body = fetch_url(ORIGIN + rel)
        except Exception as err:  # noqa: BLE001 - one file must not abort the report
            status, body = 0, b""
            live_error = err.__class__.__name__
        else:
            live_error = None
        if status == 200:
            write_mirror(rel, body)
        live_hash = sha256(body) if status == 200 else None
        live_ok = live_hash == row["sha256"] and len(body) == row["bytes"]
        if not live_ok:
            live_bad.append(rel)
        files.append({
            "path": rel,
            "attested_sha256": row["sha256"],
            "attested_bytes": row["bytes"],
            "local_sha256": local_hash,
            "local": "PASS" if local_ok else "FAIL",
            "live_http": status,
            "live_sha256": live_hash,
            "live_bytes": len(body) if status == 200 else None,
            "live": "PASS" if live_ok else "FAIL",
            "live_error": live_error,
        })

    chain = rpc.call("getblockchaininfo", [])
    wallet = rpc.call("getwalletinfo", [], WALLET)
    descriptors = rpc.call("listdescriptors", [False], WALLET)
    desc_text = json.dumps(descriptors)
    if re.search(r"[xtyz]prv", desc_text):
        raise RuntimeError("watch-only wallet returned a private descriptor")
    derived = rpc.call("deriveaddresses", [PRIMARY_DESC], WALLET)
    legacy_info = rpc.call("getaddressinfo", [LEGACY], WALLET)
    primary_info = rpc.call("getaddressinfo", [PRIMARY], WALLET)
    genesis_info = rpc.call("getaddressinfo", [GENESIS], WALLET)
    signatures = []
    for row in attest["bitcoin"]["operator_wallet"]["signatures"]:
        ok = rpc.call("verifymessage", [LEGACY, row["signature"], row["message"]], WALLET)
        signatures.append({"name": row["name"], "verifymessage": ok is True})

    paper = attest["bitcoin"]["whitepaper"]["sha256"]
    paper_paths = attest["bitcoin"]["whitepaper"]["paths"]
    paper_ok = True
    mirrored = []
    for rel in paper_paths:
        blob = (MIRROR / "htp.sh" / rel.lstrip("/")).read_bytes() if (MIRROR / "htp.sh" / rel.lstrip("/")).is_file() else b""
        mirrored.append(sha256(blob) if blob else None)
        if sha256(blob) != paper:
            paper_ok = False
    local_paper = [(PUBLIC / rel.lstrip("/")).read_bytes() for rel in paper_paths]
    local_paper_ok = all(sha256(blob) == paper for blob in local_paper) and local_paper[0] == local_paper[1] == local_paper[2]

    addresses = [PRIMARY, LEGACY, GENESIS,
                 "bc1pz45hxlg5etw4h3pgpkec50my0zuqmnracqwu8xt6n44xysms8cwqvqg6dk",
                 "bc1q3uklvvpd3lmm24c6uk0z3lq5zn9ssvmawvv3ut"]
    chain_rows = [chain_row(rpc, address, chain) for address in addresses]
    rpc_ok = (
        chain.get("chain") == "main"
        and wallet.get("private_keys_enabled") is False
        and wallet.get("walletname") == WALLET
        and derived == [PRIMARY]
        and primary_info.get("ismine") is True
        and primary_info.get("solvable") is True
        and all(row["verifymessage"] for row in signatures)
        and legacy_info.get("ismine") is True
        and genesis_info.get("ismine") is False
    )
    local_ok = not local_bad and local_paper_ok
    live_ok = not live_bad and paper_ok and page_status == 200
    if chain.get("blocks", 0) < 1 or chain.get("initialblockdownload"):
        chain_result = "NOT_SYNCED"
    else:
        chain_result = "PASS" if all(row["status"] == "PASS" for row in chain_rows) else "FAIL"
    if rpc_ok and local_ok and live_ok and chain_result == "PASS":
        result = "PASS"
    elif rpc_ok and local_ok and not live_ok:
        result = "LIVE_DRIFT"
    elif not rpc_ok:
        result = "RPC_FAIL"
    else:
        result = "FAIL"

    report = {
        "schema": "htp-money-rpc-verify-v1",
        "generated_utc": utc_now(),
        "source": f"{ORIGIN}/money",
        "mirror": str(MIRROR / "htp.sh"),
        "datadir": str(HOME / "datadir"),
        "result": result,
        "rpc_result": "PASS" if rpc_ok else "FAIL",
        "local_files": "PASS" if local_ok else "FAIL",
        "live_files": "PASS" if live_ok else "FAIL",
        "chain_result": chain_result,
        "bitcoin_core": {
            "rpc": "127.0.0.1:8332",
            "wallet": WALLET,
            "chain": chain.get("chain"),
            "blocks": chain.get("blocks"),
            "headers": chain.get("headers"),
            "initialblockdownload": chain.get("initialblockdownload"),
            "pruned": chain.get("pruned"),
            "size_on_disk": chain.get("size_on_disk"),
            "verificationprogress": chain.get("verificationprogress"),
            "private_keys_enabled": wallet.get("private_keys_enabled"),
            "descriptors": len(descriptors.get("descriptors") or []),
        },
        "spend_control": {
            "legacy_address": LEGACY,
            "legacy_verifymessage": signatures,
            "legacy_ismine": legacy_info.get("ismine"),
            "primary_address": PRIMARY,
            "primary_derived": derived[0] if derived else None,
            "primary_spend_control": "KEY_ABSENT",
            "primary_ismine": primary_info.get("ismine"),
            "primary_solvable": primary_info.get("solvable"),
            "genesis_address": GENESIS,
            "genesis_imported": genesis_info.get("ismine") is True,
            "genesis_spend_control": "NOT_PROVEN",
        },
        "page": {
            "url": f"{ORIGIN}/money",
            "http": page_status,
            "sha256": page_hash,
            "bytes": len(page_body) if page_status == 200 else None,
            "error": page_error,
            "matches_attested_money_html": page_hash == next(
                row["sha256"] for row in attest["files"] if row["path"] == "/money.html"
            ),
        },
        "whitepaper": {
            "sha256": paper,
            "local": "PASS" if local_paper_ok else "FAIL",
            "live": "PASS" if paper_ok else "FAIL",
            "live_sha256": mirrored,
        },
        "chain": chain_rows,
        "files": files,
        "local_mismatch": local_bad,
        "live_mismatch": live_bad,
        "note": (
            "Local RPC checks the watch-only wallet and the signed manifest. "
            "Chain UTXOs stay NOT_SYNCED while Bitcoin Core has no blocks. "
            "A full chain download was not started."
        ),
    }
    REPORT.write_text(json.dumps(report, indent=2) + "\n")
    os.chmod(REPORT, 0o600)
    return report


def summarize(report: dict) -> str:
    sigs = report["spend_control"]["legacy_verifymessage"]
    passed = sum(1 for row in sigs if row["verifymessage"])
    files = report["files"]
    live_pass = sum(1 for row in files if row["live"] == "PASS")
    return "\n".join([
        f"result {report['result']}",
        f"rpc {report['rpc_result']} verifymessage {passed}/{len(sigs)} private_keys {report['bitcoin_core']['private_keys_enabled']}",
        f"genesis_spend_control {report['spend_control']['genesis_spend_control']} imported {report['spend_control']['genesis_imported']}",
        f"local files {report['local_files']} ({len(files) - len(report['local_mismatch'])}/{len(files)})",
        f"live files {report['live_files']} ({live_pass}/{len(files)})",
        f"chain {report['chain_result']} blocks {report['bitcoin_core']['blocks']} headers {report['bitcoin_core']['headers']}",
        f"mirror {report['mirror']}",
        f"report {REPORT}",
    ])


def dispatch(rpc: BitcoinRPC, method: str, params):
    if method == "verifyall":
        return verify_all(rpc)
    if method in NODE_METHODS:
        if params is None:
            params = []
        if not isinstance(params, list) or len(params) != len(NODE_METHODS[method]):
            raise ValueError("invalid params")
        if private_material(params):
            raise ValueError("private keys are not accepted")
        return rpc.call(method, params)
    if method in WALLET_METHODS:
        if method == "listdescriptors":
            result = rpc.call(method, [False], WALLET)
            if re.search(r"[xtyz]prv", json.dumps(result)):
                raise ValueError("private descriptor refused")
            return result
        if params is None:
            params = []
        if not isinstance(params, list) or len(params) != len(WALLET_METHODS[method]):
            raise ValueError("invalid params")
        if private_material(params):
            raise ValueError("private keys are not accepted")
        return rpc.call(method, params, WALLET)
    raise KeyError(method)


class Handler(BaseHTTPRequestHandler):
    rpc: BitcoinRPC

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("money-rpc " + (fmt % args) + "\n")

    def send_json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload, indent=2).encode() + b"\n"
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("cache-control", "no-store")
        self.send_header("x-content-type-options", "nosniff")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        try:
            if path == "/health":
                info = self.rpc.call("getblockchaininfo", [])
                self.send_json(200, {
                    "ok": True,
                    "rpc": "127.0.0.1:8332",
                    "chain": info.get("chain"),
                    "blocks": info.get("blocks"),
                    "headers": info.get("headers"),
                    "initialblockdownload": info.get("initialblockdownload"),
                })
                return
            if path == "/verify":
                self.send_json(200, verify_all(self.rpc))
                return
            if path == "/report" and REPORT.is_file():
                self.send_json(200, json.loads(REPORT.read_text()))
                return
        except Exception as err:  # noqa: BLE001
            self.send_json(502, {"error": redact(str(err), self.rpc.password)})
            return
        self.send_json(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path.split("?", 1)[0] != "/":
            self.send_json(404, {"error": "not found"})
            return
        length = int(self.headers.get("content-length") or "0")
        if length > 16384:
            self.send_json(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "body too large"}})
            return
        body = {}
        try:
            body = json.loads(self.rfile.read(length).decode() or "{}")
            if not isinstance(body, dict):
                raise ValueError("JSON object required")
            method = body.get("method")
            req_id = body.get("id")
            result = dispatch(self.rpc, method, body.get("params") or [])
        except KeyError:
            self.send_json(200, {"jsonrpc": "2.0", "id": body.get("id") if isinstance(body, dict) else None, "error": {"code": -32601, "message": "method not allowed"}})
            return
        except ValueError as err:
            self.send_json(200, {"jsonrpc": "2.0", "id": body.get("id") if isinstance(body, dict) else None, "error": {"code": -32602, "message": str(err)}})
            return
        except Exception as err:  # noqa: BLE001
            self.send_json(200, {"jsonrpc": "2.0", "id": body.get("id") if isinstance(body, dict) else None, "error": {"code": -32000, "message": redact(str(err), self.rpc.password)}})
            return
        self.send_json(200, {"jsonrpc": "2.0", "id": req_id, "result": result})


def serve(rpc: BitcoinRPC) -> None:
    Handler.rpc = rpc
    server = ThreadingHTTPServer(LISTEN, Handler)
    print(f"money rpc http://{LISTEN[0]}:{LISTEN[1]} bitcoin {RPC_URL} wallet {WALLET}", flush=True)
    server.serve_forever()


def main() -> None:
    command = sys.argv[1] if len(sys.argv) > 1 else "serve"
    user, password = load_rpc_auth()
    rpc = BitcoinRPC(user, password)
    if command == "verify":
        report = verify_all(rpc)
        print(summarize(report))
        return
    if command == "serve":
        serve(rpc)
        return
    raise SystemExit("usage: money-rpc-endpoint.py [verify|serve]")


if __name__ == "__main__":
    main()
