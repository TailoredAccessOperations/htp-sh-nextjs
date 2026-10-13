import json
import os
from datetime import datetime

def load_json_file(filename):
    with open(filename, 'r') as f:
        return json.load(f)

def format_timestamp(ts):
    if ts:
        return datetime.fromtimestamp(ts).strftime('%Y-%m-%d %H:%M:%S')
    return "N/A"

def shorten_hash(hash_str, length=8):
    if hash_str and len(hash_str) >= length:
        return hash_str[:length] + "..."
    return hash_str or "N/A"

def create_file_system_markdown(sig_data, user_data):
    md = []
    
    md.append("# Keybase.io Data Repository for User: linux")
    md.append("")
    md.append(f"Generated: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    md.append("")
    md.append("## File System Structure")
    md.append("")
    md.append("```")
    md.append("keybase-linux-data/")
    md.append("├── signature/")
    md.append("│   ├── sig_id.json")
    md.append("│   ├── payload.json")
    md.append("│   ├── merkle_root.json")
    md.append("│   ├── device_info.json")
    md.append("│   └── key_info.json")
    md.append("├── user/")
    md.append("│   ├── profile/")
    md.append("│   │   ├── basics.json")
    md.append("│   │   ├── timestamps.json")
    md.append("│   │   └── status.json")
    md.append("│   ├── keys/")
    md.append("│   │   ├── primary/")
    md.append("│   │   │   ├── key_bundle.asc")
    md.append("│   │   │   └── key_metadata.json")
    md.append("│   │   ├── all_bundles/")
    md.append("│   │   │   ├── bundle_0.asc")
    md.append("│   │   │   ├── bundle_1.asc")
    md.append("│   │   │   └── ...")
    md.append("│   │   ├── subkeys/")
    md.append("│   │   │   ├── subkey_0.kid")
    md.append("│   │   │   ├── subkey_1.kid")
    md.append("│   │   │   └── ...")
    md.append("│   │   └── sibkeys/")
    md.append("│   │       ├── sibkey_0.kid")
    md.append("│   │       ├── sibkey_1.kid")
    md.append("│   │       └── ...")
    md.append("│   ├── proofs/")
    md.append("│   │   ├── github/")
    md.append("│   │   │   └── tailoredaccessoperations.gist")
    md.append("│   │   ├── dns/")
    md.append("│   │   │   ├── files.htp.sh")
    md.append("│   │   │   └── htp.sh")
    md.append("│   │   └── summary.json")
    md.append("│   ├── devices/")
    md.append("│   │   ├── mobile_device.json")
    md.append("│   │   ├── desktop_device.json")
    md.append("│   │   └── ios_device.json")
    md.append("│   └── families.json")
    md.append("└── README.md")
    md.append("```")
    md.append("")
    
    # Signature section
    md.append("## Signature Analysis")
    md.append("")
    if sig_data.get("status", {}).get("code") == 0 and sig_data.get("sigs"):
        sig = sig_data["sigs"][0]
        md.append(f"- **Signature ID**: `{sig.get('sig_id')}`")
        md.append(f"- **Short ID**: `{sig.get('sig_id_short')}`")
        md.append(f"- **Sequence No**: {sig.get('seqno')}")
        md.append(f"- **Merkle Seq No**: {sig.get('merkle_seqno')}")
        md.append(f"- **Timestamp**: {format_timestamp(sig.get('ctime'))}")
        md.append(f"- **Expires In**: {sig.get('expire_in')} seconds ({format_timestamp(sig.get('ctime') + sig.get('expire_in', 0)) if sig.get('expire_in') else 'N/A'}")
        md.append(f"- **Previous**: {shorten_hash(sig.get('prev'))}")
        md.append(f"- **ELDest Sig No**: {sig.get('eldest_seqno')}")
        md.append("")
        
        # Payload
        md.append("### Payload")
        md.append("")
        try:
            payload = json.loads(sig.get("payload_json", "{}"))
            body = payload.get("body", {})
            
            md.append("#### Device Information")
            device = body.get("device", {})
            if device:
                md.append(f"- **Device ID**: `{device.get('id')}`")
                md.append(f"- **Device KID**: `{device.get('kid')}`")
                md.append(f"- **Device Name**: {device.get('name')}")
                md.append(f"- **Device Status**: {device.get('status')} (1=active)")
                md.append(f"- **Device Type**: {device.get('type')}")
                md.append("")
                
            md.append("#### Key Information")
            key = body.get("key", {})
            if key:
                md.append(f"- **Username**: {key.get('username')}")
                md.append(f"- **UID**: `{key.get('uid')}`")
                md.append(f"- **Host**: {key.get('host')}")
                md.append(f"- **ELDest KID**: `{key.get('eldest_kid')}`")
                md.append(f"- **KID**: `{key.get('kid')}`")
                md.append("")
                
            md.append("#### Merkle Root")
            merkle = body.get("merkle_root", {})
            if merkle:
                md.append(f"- **CTime**: {format_timestamp(merkle.get('ctime'))}")
                md.append(f"- **Hash**: `{merkle.get('hash')}`")
                md.append(f"- **Hash Meta**: `{merkle.get('hash_meta')}`")
                md.append(f"- **SeqNo**: {merkle.get('seqno')}")
                md.append("")
                
            md.append("#### Sibkey")
            sibkey = body.get("sibkey", {})
            if sibkey:
                reverse_sig = sibkey.get("reverse_sig")
                if reverse_sig:
                    md.append(f"- **Reverse Sig ID**: `{shorten_hash(reverse_sig, 16)}...`")
                md.append(f"- **Sibkey KID**: `{sibkey.get('kid')}`")
                md.append("")
                
        except Exception as e:
            md.append(f"*Error parsing payload: {e}*")
        md.append("")
        
        # Client
        client = payload.get("client", {}) if 'payload' in locals() else {}
        if client:
            md.append("#### Client Information")
            md.append(f"- **Name**: {client.get('name')}")
            md.append(f"- **Version**: {client.get('version')}")
            md.append("")
    
    # User section
    md.append("## User Profile")
    md.append("")
    if user_data.get("status", {}).get("code") == 0 and user_data.get("them"):
        user = user_data["them"]
        basics = user.get("basics", {})
        
        md.append("### Basics")
        md.append("")
        md.append(f"- **Username**: `{basics.get('username')}`")
        md.append(f"- **Username Cased**: `{basics.get('username_cased')}`")
        md.append(f"- **User ID**: `{basics.get('id')}`")
        md.append(f"- **ID Version**: {basics.get('id_version')}")
        md.append(f"- **Track Version**: {basics.get('track_version')}")
        md.append(f"- **Last ID Change**: {format_timestamp(basics.get('last_id_change'))}")
        md.append(f"- **Status**: {basics.get('status')} (0=active)")
        md.append(f"- **Salt**: `{shorten_hash(basics.get('salt'))}`")
        md.append(f"- **ELDest SeqNo**: {basics.get('eldest_seqno')}")
        md.append("")
        
        md.append("### Timestamps")
        md.append("")
        md.append(f"- **Account Created**: {format_timestamp(basics.get('ctime'))}")
        md.append(f"- **Last Modified**: {format_timestamp(basics.get('mtime'))}")
        md.append("")
        
        # Keys
        public_keys = user.get("public_keys", {})
        if public_keys:
            md.append("### Public Keys")
            md.append("")
            primary = public_keys.get("primary", {})
            if primary:
                md.append("#### Primary Key")
                md.append(f"- **KID**: `{primary.get('kid')}`")
                md.append(f"- **Key Type**: {primary.get('key_type')} (1=PGP)")
                md.append(f"- **Key Fingerprint**: `{primary.get('key_fingerprint')}`")
                md.append(f"- **Key Bits**: {primary.get('key_bits')}")
                md.append(f"- **Key Algo**: {primary.get('key_algo')} (1=RSA)")
                md.append(f"- **Status**: {primary.get('status')} (0=valid)")
                md.append(f"- **Self Signed**: {primary.get('self_signed')}")
                md.append(f"- **ELDest KID**: `{primary.get('eldest_kid')}`")
                md.append(f"- **Signing KID**: `{primary.get('signing_kid')}`")
                md.append(f"- **Key Created**: {format_timestamp(primary.get('ctime'))}")
                md.append(f"- **Key Modified**: {format_timestamp(primary.get('mtime'))}")
                md.append(f"- **UKBID**: `{primary.get('ukbid')}`")
                md.append("")
                
                # Show first few lines of the key bundle
                bundle = primary.get('bundle', '')
                if bundle:
                    lines = bundle.split('\n')
                    md.append("#### Key Bundle (first 10 lines)")
                    md.append("```")
                    for line in lines[:10]:
                        md.append(line)
                    md.append("```")
                    md.append("")
            
            # Families
            families = user.get("families", {})
            if families:
                md.append("### Key Families")
                md.append("")
                for fam_kid, members in families.items():
                    md.append(f"- **Family** (`{shorten_hash(fam_kid)}`): {len(members)} member(s)")
                    for member in members[:3]:  # Show first 3
                        md.append(f"  - `{shorten_hash(member)}`")
                    if len(members) > 3:
                        md.append(f"  - ... and {len(members) - 3} more")
                md.append("")
        
        # Devices
        devices = user.get("devices", {})
        if devices:
            md.append("### Devices")
            md.append("")
            for device_id, device_info in devices.items():
                md.append(f"- **Device ID**: `{shorten_hash(device_id)}`")
                md.append(f"  - **Type**: {device_info.get('type')}")
                md.append(f"  - **Name**: {device_info.get('name')}")
                md.append(f"  - **Status**: {device_info.get('status')} (1=active)")
                md.append(f"  - **Created**: {format_timestamp(device_info.get('ctime'))}")
                md.append(f"  - **Modified**: {format_timestamp(device_info.get('mtime'))}")
                md.append("  - **Keys**:")
                for key_info in device_info.get("keys", []):
                    md.append(f"    - KID: `{key_info.get('kid')}` (role: {key_info.get('key_role')}, sig: `{shorten_hash(key_info.get('sig_id'))}`)")
                md.append("")
        
        # Proofs
        proofs_summary = user.get("proofs_summary", {})
        if proofs_summary:
            md.append("### Proofs Summary")
            md.append("")
            all_proofs = proofs_summary.get("all", [])
            if all_proofs:
                md.append("#### All Proofs")
                for proof in all_proofs:
                    md.append(f"- **{proof.get('proof_type').upper()}** [{proof.get('nametag')}]")
                    md.append(f"  - Service: {proof.get('service_url')}")
                    md.append(f"  - Proof ID: `{proof.get('proof_id')}`")
                    md.append(f"  - Sig ID: `{shorten_hash(proof.get('sig_id'))}`")
                    md.append(f"  - Human URL: {proof.get('human_url')}")
                    md.append(f"  - State: {proof.get('state')} (1=valid)")
                md.append("")
            
            by_group = proofs_summary.get("by_presentation_group", {})
            if by_group:
                md.append("#### By Presentation Group")
                for group, proofs in by_group.items():
                    md.append(f"**{group}** ({len(proofs)} proof(s))")
                    for proof in proofs:
                        md.append(f"- {proof.get('nametag')} [{proof.get('proof_type')}]")
                    md.append("")
        
        # Last signature
        sigs = user.get("sigs", {})
        if sigs and sigs.get("last"):
            last_sig = sigs["last"]
            md.append("### Last Signature")
            md.append("")
            md.append(f"- **Sig ID**: `{shorten_hash(last_sig.get('sig_id'))}`")
            md.append(f"- **SeqNo**: {last_sig.get('seqno')}")
            md.append(f"- **Payload Hash**: `{shorten_hash(last_sig.get('payload_hash'))}`")
            md.append("")
    
    # Technical details
    md.append("## Technical Details")
    md.append("")
    md.append("### Signature Payload (Raw JSON)")
    md.append("")
    md.append("```json")
    if sig_data.get("status", {}).get("code") == 0 and sig_data.get("sigs"):
        sig = sig_data["sigs"][0]
        try:
            payload_json = json.loads(sig.get("payload_json", "{}"))
            md.append(json.dumps(payload_json, indent=2))
        except:
            md.append(sig.get("payload_json", "Unable to parse"))
    else:
        md.append("No signature data available")
    md.append("```")
    md.append("")
    
    md.append("### User Data (Raw JSON - Truncated)")
    md.append("")
    md.append("```json")
    # Show a truncated version focusing on key fields
    if user_data.get("status", {}).get("code") == 0 and user_data.get("them"):
        user = user_data["them"]
        # Create a simplified version for display
        simplified = {
            "basics": user.get("basics"),
            "public_keys": {
                "primary": {
                    "kid": user.get("public_keys", {}).get("primary", {}).get("kid"),
                    "key_fingerprint": user.get("public_keys", {}).get("primary", {}).get("key_fingerprit"),
                    "key_bits": user.get("public_keys", {}).get("primary", {}).get("key_bits")
                }
            } if user.get("public_keys", {}).get("primary") else {},
            "devices_count": len(user.get("devices", {})),
            "proofs_count": len(user.get("proofs_summary", {}).get("all", []))
        }
        md.append(json.dumps(simplified, indent=2))
    else:
        md.append("No user data available")
    md.append("```")
    
    return "\n".join(md)

def main():
    try:
        sig_data = load_json_file("sig_response.json")
        user_data = load_json_file("user_linux.json")
        
        markdown_content = create_file_system_markdown(sig_data, user_data)
        
        with open("KEYBASE_LINUX_DATA.md", "w") as f:
            f.write(markdown_content)
        
        print("Markdown documentation generated: KEYBASE_LINUX_DATA.md")
        print(f"Size: {len(markdown_content)} characters")
        
    except Exception as e:
        print(f"Error: {e}")
        import traceback
        traceback.print_exc()

if __name__ == "__main__":
    main()
