"""仅加密备份账号及服务配置，兼容将旧整库备份恢复到独立的新库和新目录。"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

import yaml

# 显式列出允许导出的表。新增业务表默认不备份，消息和媒体不进入临时文件。
ACCOUNT_TABLES = (
    "public.schema_version", "public.schema_compat_version", "public.applied_schema_deltas",
    "public.applied_module_schemas", "public.users", "public.profiles", "public.user_external_ids",
    "public.user_threepids", "company.usernames",
)

# 按当前 Synapse 的空库初始值重建同步进度，不能沿用原来聊天库的游标。
EMPTY_STREAMS = """
INSERT INTO appservice_stream_position VALUES ('X', 0);
INSERT INTO event_push_summary_last_receipt_stream_id VALUES ('X', 0);
INSERT INTO event_push_summary_stream_ordering VALUES ('X', 0);
INSERT INTO federation_stream_position VALUES ('federation', -1, 'master'), ('events', -1, 'master');
INSERT INTO stats_incremental_position VALUES ('X', 0);
INSERT INTO user_directory_stream_pos VALUES ('X', 0);
INSERT INTO room_forgetter_stream_pos (stream_id) VALUES (0);
INSERT INTO delayed_events_stream_pos (stream_id) VALUES (0);
INSERT INTO device_lists_changes_converted_stream_position (stream_id, room_id, instance_name)
VALUES (0, '', 'master');
INSERT INTO device_lists_changes_in_room_max_pruned_stream_id (stream_id) VALUES (0);
"""


def name(value: str) -> str:
    if not re.fullmatch("[a-z_][a-z0-9_]{0,62}", value):
        raise ValueError("数据库和角色请使用小写字母、下划线、数字")
    return value


def postgres(*args: str, **kwargs):
    return subprocess.run(["runuser", "-u", "postgres", "--", *args], check=True, cwd="/", **kwargs)


def regular(info: tarfile.TarInfo) -> tarfile.TarInfo:
    if not (info.isfile() or info.isdir()):
        raise ValueError("只允许备份和还原普通文件与目录")
    info.mode = 0o700 if info.isdir() else 0o600
    return info


def backup(args):
    home = args.home.resolve(strict=True)
    cfg = yaml.safe_load((home / "homeserver.yaml").read_text())
    db = name(cfg["database"]["args"]["database"])
    module = next(m["config"] for m in cfg["modules"] if m["module"] == "company_chat.module.CompanyChat")
    sources = {
        "homeserver.yaml": home / "homeserver.yaml",
        "signing.key": Path(cfg["signing_key_path"]),
        "log.config": Path(cfg["log_config"]),
        "screen.key": Path(module["screen_key_file"]),
    }
    if module.get("training_key_file"):
        sources["training.key"] = Path(module["training_key_file"])
    dest = args.output.absolute()
    if dest.exists() or dest.suffix != ".age" or not args.recipient.startswith("age1"):
        raise ValueError("需要 age 公钥和未占用的 .age 输出路径")
    for path in sources.values():
        if dest.resolve().is_relative_to(path.resolve(strict=True)):
            raise ValueError("备份输出必须放在源目录之外")
    with tempfile.TemporaryDirectory(dir=home) as tmp, tempfile.TemporaryDirectory(dir=dest.parent) as staging:
        options = ("--format=custom", "--no-acl", "--no-owner", "--no-large-objects")
        for filename, flags in (
            ("schema.dump", ("--schema-only",)),
            ("accounts.dump", ("--data-only", "--strict-names", *("--table=" + t for t in ACCOUNT_TABLES))),
        ):
            sources[filename] = Path(tmp) / filename
            with sources[filename].open("xb") as db_file:
                postgres("pg_dump", *options, *flags, db, stdout=db_file)
        sealed = Path(staging) / "sealed"
        with sealed.open("xb") as target:
            with subprocess.Popen(["age", "-r", args.recipient], stdin=subprocess.PIPE, stdout=target) as proc:
                with proc.stdin, tarfile.open(fileobj=proc.stdin, mode="w|") as tar:
                    for filename, source in sources.items():
                        tar.add(source, filename, recursive=False, filter=regular)
                if proc.wait():
                    raise RuntimeError("加密备份失败")
            target.flush()
            os.fsync(target.fileno())
        os.link(sealed, dest)
    print(f"账号与配置已加密保存至 {dest}，不含聊天记录或附件。")


def restore(args):
    dest = args.directory.absolute()
    database = name(args.database)
    owner = name(args.owner)
    if dest.exists():
        raise ValueError("请使用新的恢复目录，禁止覆盖原目录")
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        stage = Path(tmp)
        with subprocess.Popen(["age", "-d", "-i", args.identity, args.input], stdout=subprocess.PIPE) as proc:
            with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
                for item in tar:
                    tar.extract(regular(item), stage, filter="data")
            # 校验整个密文成功以前，禁止创建数据库或启用恢复内容。
            while proc.stdout.read(65536):
                pass
            if proc.wait():
                raise RuntimeError("解密或备份完整性校验失败")
        required = {"homeserver.yaml", "signing.key", "log.config", "screen.key"}
        accounts_only = (stage / "accounts.dump").is_file()
        if accounts_only:
            required.update({"accounts.dump", "schema.dump"})
        else:
            required.update({"database.dump", "files", "media_store"})
        cfg = yaml.safe_load((stage / "homeserver.yaml").read_text())
        if any(m.get("config", {}).get("training_key_file") for m in cfg.get("modules", [])):
            required.add("training.key")
            if not re.fullmatch("[a-f0-9]{64}", (stage / "training.key").read_text().strip()):
                raise ValueError("培训账号状态查询密钥无效")
        if {f.name for f in stage.iterdir()} != required or (stage / "screen.key").stat().st_size != 32:
            raise ValueError("备份不完整")
        # createdb 对已有同名库必定失败，整个恢复只写新库，不做 DROP 或覆盖。
        postgres("createdb", "-T", "template0", "--locale=C", "-E", "UTF8", "-O", owner, database)
        def load(filename, *flags):
            with (stage / filename).open("rb") as dump:
                postgres("pg_restore", "--exit-on-error", "--single-transaction", "--no-owner", "--no-acl",
                         "--role", owner, "--dbname", database, *flags, stdin=dump)

        if accounts_only:
            # 先导入原数字用户名，再安装自动分配用户名的触发器。
            load("schema.dump", "--section=pre-data")
            load("accounts.dump", "--data-only")
            postgres("psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-1", "-d", database,
                     "-c", f"SET ROLE {owner};" + EMPTY_STREAMS)
            load("schema.dump", "--section=post-data")
            for folder in ("files", "media_store"):
                (stage / folder).mkdir(mode=0o700)
        else:
            load("database.dump")
        for dump in stage.glob("*.dump"):
            dump.unlink()
        dest.mkdir(mode=0o700)
        for item in stage.iterdir():
            shutil.move(item, dest / item.name)
    print(f"已还原到 {database} 和 {dest}。未启动服务，启用前须核对原域名、角色、目录、证书与密钥。")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(required=True)
    save = actions.add_parser("backup")
    save.add_argument("home", type=Path)
    save.add_argument("recipient")
    save.add_argument("output", type=Path)
    save.set_defaults(run=backup)
    read = actions.add_parser("restore")
    read.add_argument("input", type=Path)
    read.add_argument("identity", type=Path)
    read.add_argument("database")
    read.add_argument("owner")
    read.add_argument("directory", type=Path)
    read.set_defaults(run=restore)
    args = parser.parse_args()
    args.run(args)


if __name__ == "__main__":
    main()
