"""在专用系统账号下生成首次启动配置。不会复用实验密钥或打开公开注册。"""

import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml


def configure():
    os.umask(0o077)
    home = Path.cwd()
    app = Path(__file__).resolve().parents[1]
    site = json.loads((app / "site.json").read_text())
    domain, admin = site["domain"], site["admin"]
    if len(domain) > 253 or not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", domain):
        raise ValueError("域名无效")
    if not re.fullmatch("[a-z][a-z0-9_]{0,31}", admin):
        raise ValueError("管理员名称无效")
    if home != Path("/var/lib/workchat") or any(home.iterdir()):
        raise ValueError("只允许在全新的 /var/lib/workchat 内生成配置")
    subprocess.run([
        sys.executable, "-m", "synapse.app.homeserver", "--generate-config", "--report-stats=no",
        "-H", domain, "-c", str(home / "homeserver.yaml"),
    ], check=True)
    key = home / "screen.key"
    with key.open("xb") as handle:
        handle.write(secrets.token_bytes(32))
    path = home / "homeserver.yaml"
    cfg = yaml.safe_load(path.read_text())
    for folder in ("media_store", "files"):
        (home / folder).mkdir(mode=0o700, exist_ok=True)
    cfg.update({
        "listeners": [{
            "type": "http", "port": 18018, "bind_addresses": ["127.0.0.1"], "tls": False,
            "x_forwarded": True, "resources": [{"names": ["client"], "compress": False}],
        }],
        "database": {"name": "psycopg2", "args": {
            "host": "/var/run/postgresql", "user": "workchat", "database": "workchat", "cp_min": 2, "cp_max": 8,
        }},
        "media_store_path": str(home / "media_store"),
        "public_baseurl": f"https://{domain}/",
        "enable_registration": False,
        "allow_guest_access": False,
        "trusted_key_servers": [],
        "federation_domain_whitelist": [],
        "allow_public_rooms_over_federation": False,
        "allow_public_rooms_without_auth": False,
        "allow_profile_lookup_over_federation": False,
        "prevent_room_encryption_setup": True,
        "url_preview_enabled": False,
        "push": {"include_content": False},
        "max_upload_size": "50M",
        "retention": {"enabled": True, "managed_history": True},
        "experimental_features": {"msc1763_enabled": True},
        "modules": [{"module": "company_chat.module.CompanyChat", "config": {
            "screen_key_file": str(key),
            "media_store_path": str(home / "media_store"),
            "archive_path": str(home / "files"),
            "archive_admins": [f"@{admin}:{domain}"],
        }}],
    })
    path.write_text(yaml.safe_dump(cfg, sort_keys=False))
    print(f"账号后缀 {domain}，归档管理员 @{admin}:{domain}。未创建任何密码。")


def enable_training():
    """在已经初始化的正式聊天站点接入培训登录，保留原账号与数据库。"""
    os.umask(0o077)
    home = Path.cwd()
    path = home / "homeserver.yaml"
    if home != Path("/var/lib/workchat") or path.is_symlink() or path.stat().st_uid != os.geteuid():
        raise ValueError("请在 /var/lib/workchat 下使用工作账号执行")
    key = home / "training.key"
    if key.is_symlink() or key.stat().st_mode & 0o077 or not re.fullmatch("[a-f0-9]{64}", key.read_text().strip()):
        raise ValueError("请先设置仅服务用户可读的培训账号状态查询密钥")
    cfg = yaml.safe_load(path.read_text())
    if cfg["server_name"] != "sso-chat.example.org" or cfg.get("enable_registration"):
        raise ValueError("请检查站点名称与公开注册状态")
    if cfg.get("cas_config") or cfg.get("sso"):
        raise ValueError("已有单点登录配置，不自动覆盖")
    module = next(m["config"] for m in cfg["modules"] if m["module"] == "company_chat.module.CompanyChat")
    module["training_key_file"] = str(key)
    cfg["cas_config"] = {
        "enabled": True, "enable_registration": True, "training_accounts": True,
        "server_url": "https://learn.example.org/api/chat", "protocol_version": 2,
        "displayname_attribute": "displayName", "idp_name": "培训网站账号",
    }
    cfg["sso"] = {"client_whitelist": ["org.company.workchat://vector/webapp/?element-desktop-ssoid="]}
    with tempfile.NamedTemporaryFile(mode="w", dir=home, delete=False) as tmp:
        yaml.safe_dump(cfg, tmp, sort_keys=False, allow_unicode=True)
    os.replace(tmp.name, path)
    print("已接入培训登录。公开注册仍关闭，原有独立账号保留。")


if __name__ == "__main__":
    if sys.argv[1:] == ["--enable-training"]:
        enable_training()
    elif len(sys.argv) == 1:
        configure()
    else:
        raise SystemExit("可选参数 --enable-training")
