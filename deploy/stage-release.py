"""把已签名的正式版和配套服务器包上传至 SSH 临时目录，逐文件校验，不切换线上版本。"""

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path


# 原站保有上一版安装包时，只上传增量。合成文件与本地整包完全一致才替换暂存文件。
REBUILD = """
import hashlib
import json
import sys
import tempfile
from pathlib import Path

stem, previous, expected = sys.argv[1:]
base = Path("/opt/workchat/updates") / ("WorkChat-" + previous + "-x64.exe")
plan = json.loads(Path(stem + ".json").read_text())
delta = json.loads(plan["payload"])["delta"]
digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
patch = Path(stem + ".delta")
if not base.is_file() or digest(base) != delta["base"] or digest(patch) != delta["sha256"]:
    sys.exit(2)
with tempfile.NamedTemporaryFile(dir=".", delete=False) as out:
    temp = Path(out.name)
    try:
        with base.open("rb") as old, patch.open("rb") as new:
            for offset, size in delta["spans"]:
                if offset != -1:
                    old.seek(offset)
                out.write((new if offset == -1 else old).read(size))
        out.close()
        if digest(temp) != expected:
            sys.exit(2)
        temp.replace(stem + ".exe")
    finally:
        temp.unlink(missing_ok=True)
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("domain")
    parser.add_argument("host", help="已配置 SSH 的用户名和主机")
    parser.add_argument("--key", type=Path)
    parser.add_argument("--base", help="原站可用的增量基准版本")
    args = parser.parse_args()
    if not re.fullmatch(r"\d+\.\d+\.\d+", args.version):
        parser.error("版本号格式不正确")
    if args.base and not re.fullmatch(r"\d+\.\d+\.\d+", args.base):
        parser.error("基准版本号格式不正确")
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}", args.domain):
        parser.error("域名格式不正确")
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9.-]*)?", args.host):
        parser.error("SSH 主机格式不正确")
    dist = Path(__file__).resolve().parents[1] / "dist"
    folder = dist / "releases" / "WorkChat" / args.version
    stem = f"WorkChat-{args.version}-x64"
    plan = folder / (stem + ".json")
    release = folder / "release.json"
    info = json.loads(release.read_bytes())
    delta = json.loads(json.loads(plan.read_bytes())["payload"])["delta"]
    if info["version"] != args.version:
        parser.error("安装包版本和清单不一致")
    files = [dist / f"WorkChat-Server-{args.domain}.tar.gz", folder / "public.der", release, plan]
    for suffix, details in ((".delta", delta), (".exe", info)):
        if details:
            path = folder / (stem + suffix)
            if path.stat().st_size != details["size"] or hashlib.sha256(path.read_bytes()).hexdigest() != details["sha256"]:
                parser.error(f"{path.name} 与发布清单不一致")
            files.append(path)
    options = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
               "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2"]
    if args.key:
        options.extend(["-i", str(args.key)])
    ssh = ["ssh", *options, args.host]
    stage = "workchat-stage-" + args.version
    prefix = f"set -e; umask 077; mkdir -p {stage}; test ! -L {stage}; cd {stage}; "
    checks = {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in files}

    def missing():
        command = prefix + "sha256sum " + " ".join(p.name for p in files) + " 2>/dev/null || true"
        result = subprocess.check_output([*ssh, command], text=True, timeout=45).splitlines()
        return [p for p, sha in checks.items() if f"{sha}  {p.name}" not in result]

    pending = missing()
    installer = folder / (stem + ".exe")
    rebuild = bool(delta and args.base and installer in pending)
    for _ in range(2):
        if not pending:
            break
        batch = [p for p in pending if not rebuild or p != installer]
        try:
            if batch:
                print("上传", ", ".join(p.name for p in batch), flush=True)
                subprocess.run(["scp", *options, *map(str, batch), f"{args.host}:{stage}/"], timeout=420, check=True)
            if rebuild:
                print("在原站合成并校验整包", flush=True)
                cmd = prefix + f"python3 - {stem} {args.base} {checks[installer]}"
                rebuild = False
                subprocess.run([*ssh, cmd], input=REBUILD.encode(), timeout=60, check=True)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            print("上传中断，检查远端文件", flush=True)
        pending = missing()
    if pending:
        raise SystemExit("校验失败，未切换版本 " + ", ".join(p.name for p in pending))
    subprocess.run([*ssh, prefix + f"tar -xzf {files[0].name}; cd workchat; sha256sum --quiet -c SHA256SUMS"],
                   timeout=45, check=True)
    print(f"{stage} 校验通过，等待部署")


if __name__ == "__main__":
    main()
