#!/bin/bash
# 仅启动本机已经初始化的 WSL 实验实例，不安装软件，不修改系统信任库。
set -euo pipefail
umask 077
test "${WSL_DISTRO_NAME:-}" = WorkChatLab
test -s /opt/local-chat/homeserver.yaml
test -s company_chat/module.py
cmp .local/lab.crt /opt/local-chat/local-test.crt
export PYTHONPATH="$PWD"
export PATH="/opt/venv/bin:$PATH"
cd /opt/local-chat
exec 9>lab.lock
flock -n 9 || exit 0
pg_isready -q || pg_ctlcluster 16 main start
nginx -t
if ! pgrep -x nginx >/dev/null; then nginx 9>&-; fi
if curl --silent --fail --noproxy '*' http://127.0.0.1:18008/_matrix/client/versions >/dev/null; then exit 0; fi
exec python -m synapse.app.homeserver -c homeserver.yaml >service.log 2>&1
