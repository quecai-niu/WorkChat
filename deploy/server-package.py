"""根据固定源文件清单生成站点专用服务器包，禁止打入工作目录中的日志、账号与私钥。"""

import argparse
import hashlib
import io
import json
import re
import tarfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SOURCES = (
    "LICENSE", "LICENSE-MITNC-1.0",
    "requirements.txt", "admin/index.html", "admin/app.js", "admin/style.css",
    "join/index.html", "join/page.js", "join/page.css",
    "company_chat/__init__.py", "company_chat/module.py", "company_chat/screenmark.py", "company_chat/screenmark_tiles.py",
    "company_chat/history.py", "company_chat/archive.py", "company_chat/training.py", "company_chat/updates.py",
    "company_chat/schema.sql", "company_chat/textmark.py", "company_chat/message_reads.py", "company_chat/usernames.py",
    "company_chat/spacing.py", "company_chat/purge.py", "company_chat/invites.py",
    "deploy/chat.nginx", "deploy/chat.caddy", "deploy/snapshot.py", "deploy/install-server.sh", "deploy/configure-server.py",
    "deploy/workchat.service", "synapse/LICENSE-AGPL-3.0",
    "synapse/synapse/config/cas.py",
    "synapse/synapse/config/retention.py",
    "synapse/synapse/events/utils.py",
    "synapse/synapse/handlers/cas.py",
    "synapse/synapse/handlers/room.py",
    "synapse/synapse/handlers/search.py",
    "synapse/synapse/http/__init__.py",
    "synapse/synapse/media/media_repository.py",
    "synapse/synapse/rest/client/notifications.py",
    "synapse/synapse/storage/databases/main/room.py",
    "synapse/synapse/types/__init__.py",
    "synapse/synapse/visibility.py",
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("domain")
    parser.add_argument("--admin", default="auditor")
    args = parser.parse_args()
    if len(args.domain) > 253 or not re.fullmatch(
        r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", args.domain
    ):
        parser.error("请使用小写的完整域名")
    if not re.fullmatch("[a-z][a-z0-9_]{0,31}", args.admin):
        parser.error("请输入小写管理员账号名")
    bundle = ROOT / "dist" / f"WorkChat-Server-{args.domain}.tar.gz"
    bundle.parent.mkdir(parents=True, exist_ok=True)
    files = {name: (ROOT / name).read_bytes().replace(b"\r\n", b"\n") for name in SOURCES}
    files["site.json"] = json.dumps(vars(args), indent=2).encode() + b"\n"
    files["SHA256SUMS"] = "".join(
        f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in files.items()
    ).encode()
    with tarfile.open(bundle, "w:gz") as output:
        for name, data in files.items():
            entry = tarfile.TarInfo("workchat/" + name)
            entry.mode = 0o755 if name.endswith(".sh") else 0o644
            entry.size = len(data)
            output.addfile(entry, io.BytesIO(data))
    print(bundle, len(files), hashlib.sha256(bundle.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
