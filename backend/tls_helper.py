from __future__ import annotations

import datetime as _dt
import hashlib
import ipaddress
from pathlib import Path
from typing import Any

from backend.database import DATA_DIR

TLS_DIR = DATA_DIR / "tls"
CERT_PATH = TLS_DIR / "pulse_lan_cert.pem"
KEY_PATH = TLS_DIR / "pulse_lan_key.pem"


def ensure_lan_tls_cert(lan_ip: str = "") -> dict[str, Any]:
    """
    Создаёт (или переиспользует) локальный самоподписанный TLS-сертификат для
    защищённой HTTPS-синхронизации с Android по Wi-Fi и возвращает его SHA-256 pin.
    """
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    TLS_DIR.mkdir(parents=True, exist_ok=True)
    need_regen = not (CERT_PATH.exists() and KEY_PATH.exists())

    if not need_regen:
        try:
            cert = x509.load_pem_x509_certificate(CERT_PATH.read_bytes())
            # Перегенерируем, если истёк или изменился LAN IP
            now = _dt.datetime.now(_dt.timezone.utc)
            if cert.not_valid_after_utc < now + _dt.timedelta(days=7):
                need_regen = True
            elif lan_ip:
                san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
                ips = {str(ip) for ip in san.get_values_for_type(x509.IPAddress)}
                if lan_ip not in ips:
                    need_regen = True
        except Exception:
            need_regen = True

    if need_regen:
        private_key = ec.generate_private_key(ec.SECP256R1())
        subject = issuer = x509.Name(
            [
                x509.NameAttribute(NameOID.COMMON_NAME, "Pulse Local LAN Sync"),
                x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Pulse AI Player"),
            ]
        )
        san_entries: list[x509.GeneralName] = [
            x509.DNSName("localhost"),
            x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
        ]
        if lan_ip:
            try:
                san_entries.append(x509.IPAddress(ipaddress.ip_address(lan_ip)))
            except ValueError:
                pass

        now = _dt.datetime.now(_dt.timezone.utc)
        cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(private_key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - _dt.timedelta(minutes=5))
            .not_valid_after(now + _dt.timedelta(days=365))
            .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(
                x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
                critical=False,
            )
            .sign(private_key, hashes.SHA256())
        )
        CERT_PATH.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        KEY_PATH.write_bytes(
            private_key.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.PKCS8,
                encryption_algorithm=serialization.NoEncryption(),
            )
        )
    else:
        cert = x509.load_pem_x509_certificate(CERT_PATH.read_bytes())

    der = cert.public_bytes(serialization.Encoding.DER)
    pin_sha256 = hashlib.sha256(der).hexdigest().upper()
    return {
        "cert_path": str(CERT_PATH),
        "key_path": str(KEY_PATH),
        "pin_sha256": pin_sha256,
    }
