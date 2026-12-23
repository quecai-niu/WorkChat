#!/usr/bin/env bash
# 解开服务器包后从 workchat 目录执行。仅适用于 Ubuntu 24.04 首次安装。
set -euo pipefail
umask 022
cd "$(dirname "$0")/.."
app=/opt/workchat
home=/var/lib/workchat
unit=/etc/systemd/system/workchat.service
site=/etc/nginx/conf.d/workchat.conf
test "$EUID" -eq 0 || { echo "请使用 sudo"; exit 1; }
sha256sum --quiet --check SHA256SUMS
host=$(python3 -c 'import json; print(json.load(open("site.json"))["domain"])')
[[ $host =~ ^[a-z0-9][a-z0-9.-]*\.[a-z]+$ ]] || exit 1
chain=/etc/letsencrypt/live/$host/fullchain.pem
private=/etc/letsencrypt/live/$host/privkey.pem

start_local() {
    cmp site.json "$app/site.json"
    cmp deploy/workchat.service "$unit"
    systemctl daemon-reload
    systemctl enable --now workchat
    curl -fsS --noproxy '*' --retry 20 --retry-delay 1 --retry-connrefused \
        http://127.0.0.1:18018/_matrix/client/versions -o /dev/null
}

if [[ ${1:-} = start-caddy ]]; then
    test -s "$app/site.caddy"
    start_local
    echo "本机服务已启动。请先验证已有入口配置，再引入 $app/site.caddy 并热加载。"
    exit 0
fi

if [[ ${1:-} = activate ]]; then
    test -s "$app/site.nginx"
    test -s "$chain" && test -s "$private" || { echo "需要站点证书 $chain 及其私钥"; exit 1; }
    openssl x509 -in "$chain" -noout -checkend 0
    openssl x509 -in "$chain" -noout -checkhost "$host" | grep -F 'does match certificate'
    if [[ -e $site || -L $site ]]; then cmp "$app/site.nginx" "$site"; fi
    nginx -t
    start_local
    if [[ ! -e $site ]]; then ln -s "$app/site.nginx" "$site"; fi
    nginx -t
    systemctl reload nginx
    curl -fsS --noproxy '*' --resolve "$host:443:127.0.0.1" "https://$host/_matrix/client/versions" -o /dev/null
    echo "HTTPS 已就绪。请通过 register_new_matrix_user 在服务器本机创建授权账号。"
    exit 0
fi

case ${1:-} in
    prepare) proxy=nginx ;;
    prepare-caddy) proxy=${CADDY_BIN:-caddy} ;;
    *) echo "Nginx 使用 prepare 和 activate，已有 Caddy 使用 prepare-caddy 和 start-caddy"; exit 1 ;;
esac
for tool in python3 psql pg_isready "$proxy" age curl openssl; do command -v "$tool" >/dev/null; done
python3 -c 'import sys; assert sys.version_info[:2] == (3, 12), "需要 Python 3.12"'
pg_isready -q
for target in "$app" "$home" "$unit" "$site"; do
    if [[ -e $target || -L $target ]]; then echo "已存在 $target，停止以免覆盖"; exit 1; fi
done
if id -u workchat 2>/dev/null || getent group workchat >/dev/null; then echo "系统账号或组已存在"; exit 1; fi
existing=$(runuser -u postgres -- psql -XAtqc \
    "SELECT 1 FROM pg_roles WHERE rolname='workchat' UNION SELECT 1 FROM pg_database WHERE datname='workchat'")
[[ -z $existing ]] || { echo "数据库或角色已存在"; exit 1; }
python3 - <<'PY'
import socket
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 18018))
PY

# 将应用代码放在 root 管理的只读位置。密钥、配置、媒体与归档目录仅服务用户可读。
stage=$(mktemp -d /opt/workchat-stage.XXXXXXXX)
chmod 755 "$stage"
install -d -m 755 "$stage/deploy" "$stage/company_chat" "$stage/admin" "$stage/updates"
install -m 644 site.json requirements.txt LICENSE LICENSE-MITNC-1.0 "$stage/"
install -m 644 company_chat/*.py company_chat/schema.sql "$stage/company_chat/"
install -m 644 admin/index.html admin/app.js admin/style.css LICENSE-MITNC-1.0 "$stage/admin/"
install -d -m 755 "$stage/admin/join"
install -m 644 join/index.html join/page.js join/page.css LICENSE-MITNC-1.0 "$stage/admin/join/"
install -m 644 deploy/configure-server.py deploy/snapshot.py "$stage/deploy/"
install -m 644 synapse/LICENSE-AGPL-3.0 "$stage/"
if [[ $1 = prepare-caddy ]]; then
    sed -e "s|__HOST__|$host|g" -e "s|__ADMIN__|$app/admin|g" -e "s|__PORT__|18018|g" \
        deploy/chat.caddy > "$stage/site.caddy"
    "$proxy" adapt --config "$stage/site.caddy" --adapter caddyfile >/dev/null
else
    install -m 644 deploy/chat.nginx "$stage/deploy/"
    sed -e "s|__LISTEN__|443|g" -e "s|__HOST__|$host|g" -e "s|__CHAIN__|$chain|g" \
        -e "s|__PRIVATE_KEY__|$private|g" -e "s|__ADMIN__|$app/admin|g" \
        -e "s|__BASE_URL__|https://$host|g" -e "s|__PORT__|18018|g" deploy/chat.nginx > "$stage/site.nginx"
fi
mv -T "$stage" "$app"
python3 -m venv "$app/venv"
"$app/venv/bin/python" -m pip install --disable-pip-version-check --only-binary=:all: \
    -r requirements.txt matrix-synapse==1.167.1 psycopg2-binary==2.9.13 PyYAML==6.0.5
packages=$app/venv/lib/python3.12/site-packages
while IFS= read -r file; do
    dest="$packages/${file#synapse/}"
    test -f "$dest"
    install -m 644 "$file" "$dest"
done < <(find synapse/synapse -type f -name '*.py' -print)
"$app/venv/bin/python" -m pip check
useradd --system --user-group --home-dir "$home" --no-create-home --shell /usr/sbin/nologin workchat
install -d -o workchat -g workchat -m 700 "$home"
runuser -u postgres -- createuser --no-createdb --no-createrole --no-superuser workchat
runuser -u postgres -- createdb -O workchat -T template0 -E UTF8 --locale=C workchat
(
    cd "$home"
    runuser -u workchat -- env PYTHONPATH="$app" "$app/venv/bin/python" "$app/deploy/configure-server.py"
    runuser -u workchat -- env PYTHONPATH="$app" "$app/venv/bin/python" -m synapse._scripts.update_synapse_database \
        --database-config "$home/homeserver.yaml"
    runuser -u workchat -- psql -X -v ON_ERROR_STOP=1 -d workchat -f "$app/company_chat/schema.sql"
)
install -m 644 deploy/workchat.service "$unit"
if [[ $1 = prepare-caddy ]]; then
    echo "准备完成。使用 start-caddy 启动本机服务，现有公网入口未变更。"
else
    echo "准备完成。尚未启用公网访问。取得 $chain 后再运行 activate。"
fi
