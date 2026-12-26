![WorkChat · 自托管的 Windows 团队聊天](docs/assets/workchat.svg)

<p align="center">
  <strong>Windows x64　·　WorkChat 1.12.52　·　Ubuntu 24.04　·　PostgreSQL 16</strong>
</p>

<p align="center">
  <a href="#界面预览">界面预览</a>　·　
  <a href="#快速验证">快速验证</a>　·　
  <a href="#部署服务器">部署服务器</a>　·　
  <a href="#构建客户端">构建客户端</a>　·　
  <a href="#发布更新">发布更新</a>　·　
  <a href="#源码与许可">源码与许可</a>
</p>

WorkChat 是一套基于 Matrix 的自托管团队聊天系统。成员使用 Windows 客户端收发消息，群主在客户端管理邀请，管理员通过浏览器查询记录和控制客户端更新。你可以用自己的域名、数据库和发布密钥运行整套服务。

> [!IMPORTANT]
> 默认部署使用 HTTPS 传输加密，**关闭端到端加密**。服务器能处理消息明文，在全员清空或会话保留期结束前，授权管理员还能查阅消息。部署前请向成员说明记录范围、保留时间、已读回执、水印与截图事件的用途。

## 界面预览

<table>
  <tr>
    <td width="65%" valign="top">
      <strong>逐条阅读</strong>
      <p>鼠标悬停只显示提示。左击收到的消息后，正文和倒计时一起出现，其他消息仍然遮挡。</p>
      <img src="docs/assets/hover.png" alt="测试会话中一条收到的消息显示正文与五秒倒计时，其他消息显示点击查看" width="100%">
      <br><br>
      <strong>管理台</strong>
      <p>查看已发布的版本，选择普通更新或强制更新。</p>
      <img src="docs/assets/admin.png" alt="管理台中的 Windows 客户端更新策略" width="100%">
    </td>
    <td width="35%" valign="top">
      <strong>群聊邀请</strong>
      <p>先看群资料和入群条件，再打开客户端确认。</p>
      <img src="docs/assets/invite.png" alt="示例群邀请页，默认需要审核，可复制群号、打开客户端或下载 Windows 版" width="100%">
      <br><br>
      <strong>已读名单</strong>
      <p>昵称配合数字用户名，便于区分同名成员。</p>
      <img src="docs/assets/readers.png" alt="两名测试用户的昵称及十位数字用户名" width="100%">
    </td>
  </tr>
</table>

以上为测试会话和示例数据。邀请页与管理台在浏览器中运行，聊天需要 Windows 客户端。

| 使用场景 | 实际行为 |
| --- | --- |
| 找人和入群 | 用 10 位数字用户名查找联系人。按 `Ctrl + K` 搜索 9 位群号或粘贴邀请链接。默认由群主或管理员审核，群主可以改为直接加入或仅限邀请。 |
| 群聊提及 | 输入 `@` 可查看群成员头像和昵称。继续输入昵称或 10 位账号筛选，点击或用方向键和回车选人。可连续选择多人，按 `Esc` 退出选择。 |
| 开机自启 | Windows 正式版首次安装或从旧版首次升级到 1.12.52 时，默认在当前 Windows 用户登录后打开主窗口。可在「设置 → 偏好 → 开机自启」选择「开启」「关闭」或「启动后最小化」。后续更新保留选择，实验版不默认注册。 |
| 使用前提示 | 本机按账号记住确认。刷新、重启、同一账号重新登录和常规升级无需重复确认。换新账号、换电脑、清理本机确认记录或说明修订后需再确认。旧版未保存记录，升级后首次需点一次。 |
| 逐条阅读 | 左击收到的消息后记录该条已读，5 秒后显示“已销毁”。图片加载成功才开始倒计时，放大的图片也会到时关闭。自己发的消息在右侧，可重复展开和收起。 |
| 消息提醒 | 会话列表、话题摘要和 Windows 通知都隐藏正文。保留未读数、托盘闪烁和任务栏提醒。 |
| 清理会话 | 任一成员都能为全员清空当前会话，或修改整个会话共用的保留时间。服务器按清理范围移除正文、检索数据及无其他引用的附件。 |
| 排查内容来源 | 复制文本可携带账号标记。管理台可分析文本、字距、背景或气泡纹理。照片裁切、压缩和屏幕反光都会影响结果，证据不足时可能无法识别。 |
| 管理更新 | 客户端校验签名后安装并重启。可用时优先增量下载，失败时回退到完整安装包。管理员可设置最低可用版本。 |

**5 秒按接收账号单独计算。** 群里有人读完，不影响其他成员。重复点击、编辑原消息、换设备和重新登录都不会重新计时。升级前的悬停记录不启动倒计时。收到的正文也不会出现在搜索结果中。已复制的文字、截图和另存的文件无法撤回。

<details>
<summary><strong>管理员能看到什么？</strong></summary>

- 独立账号模式需要同时具备 Synapse 管理员权限，并列入 `archive_admins`。管理员可按发送账号、会话和时间筛选可查记录。归档查询、附件下载和识别操作也会留痕。
- 个人阅读的 5 秒结束后，授权管理员仍可查阅归档。全员清空或会话保留期结束后，管理台无法继续查阅对应正文。已经导出的文件、独立备份和其他设备留存的副本需要分别管理。
- 内置截图保存与疑似外部截图分别记录。快捷键只提供线索，事件不包含截图图片、输入草稿或当时屏幕上的消息清单。
- 水印匹配结果指向显示或复制内容的账号，不能证明是谁拍照、截屏或转发。应结合其他记录复核。

</details>

## 快速验证

准备 Git、Node.js 24 和 Python 3.12。在空目录执行以下命令即可验证增量更新算法并生成一个示例服务器包。这一步无需启动数据库、登录账号或配置域名。

```powershell
git clone -c core.longpaths=true -c core.autocrlf=false https://github.com/quecai-niu/WorkChat.git
cd WorkChat
node --test tests/windows-delta.cjs
python deploy/server-package.py chat.example.org
```

预期看到 4 项测试通过，随后生成 `dist/WorkChat-Server-chat.example.org.tar.gz`。该文件包含服务端扩展、Synapse 修改文件、两个网页、安装脚本和校验清单。安装脚本会从软件源获取固定版本的依赖。

<details>
<summary>在本地运行文字和图像回归测试</summary>

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt pytest
.\.venv\Scripts\python.exe -m pytest -q tests/test_textmark.py tests/test_spacing.py tests/test_screenmark.py tests/test_screenmark_tiles.py tests/test_bubblemark.py
```

图像测试使用合成画面。实际部署时，应另用目标显示器和手机测试不同的缩放、拍摄角度和转发压缩条件。[服务端集成测试](tests/test_server.py)需要独立的测试实例和测试账号，会创建会话并清空测试数据。

</details>

## 部署服务器

适用于**首次部署的单节点 Ubuntu 24.04**。准备一个指向服务器的域名和相应的 TLS 证书。下文的 `chat.example.org` 都是占位符，打包前请统一替换为自己的小写域名，不带协议、端口和路径。该域名会成为 Matrix 账号的一部分。

### 1. 生成站点包

在仓库根目录指定域名和首个归档管理员的本地账号名。这里用 `auditor` 作为示例。

```powershell
python deploy/server-package.py chat.example.org --admin auditor
```

将生成的压缩包传到服务器。下面的命令在 Ubuntu 上执行，假设当前目录里已有该压缩包。

### 2. 初始化数据库和服务

```bash
sudo apt update
sudo apt install -y python3.12-venv postgresql-16 nginx age curl openssl
sudo systemctl enable --now postgresql nginx
tar -xzf WorkChat-Server-chat.example.org.tar.gz
cd workchat
sha256sum --check SHA256SUMS
sudo bash deploy/install-server.sh prepare
```

[安装脚本](deploy/install-server.sh)会创建 `workchat` 系统用户、同名数据库、`/opt/workchat` 应用目录和 `/var/lib/workchat` 数据目录。它会检查同名资源以避免覆盖既有部署。**现有实例升级请勿再次执行 `prepare`。**

### 3. 启用 HTTPS 并创建账号

Nginx 模板读取 `/etc/letsencrypt/live/<域名>/fullchain.pem` 和同目录下的 `privkey.pem`。准备好证书后执行下列命令，按终端提示分别设置密码。

```bash
sudo bash deploy/install-server.sh activate
curl -fsS https://chat.example.org/_matrix/client/versions

sudo -u workchat env PYTHONPATH=/opt/workchat \
  /opt/workchat/venv/bin/register_new_matrix_user -c /var/lib/workchat/homeserver.yaml \
  -u auditor -a http://127.0.0.1:18018

sudo -u workchat env PYTHONPATH=/opt/workchat \
  /opt/workchat/venv/bin/register_new_matrix_user -c /var/lib/workchat/homeserver.yaml \
  -u alice --no-admin http://127.0.0.1:18018
```

- 用 `auditor` 访问 `https://chat.example.org/admin/`，用 `alice` 登录对应域名的客户端。公开注册、访客和跨服务器联合默认关闭。
- Synapse 只监听 `127.0.0.1:18018`，公网入口由反向代理处理。检查服务可用 `sudo systemctl status workchat` 和 `sudo journalctl -u workchat -n 50`。
- 已有 Caddy 的站点可改用 `prepare-caddy` 和 `start-caddy`，再从已有配置引入生成的 `/opt/workchat/site.caddy`。详见 [Caddy 模板](deploy/chat.caddy)。两种入口选其一。

## 构建客户端

在 Windows x64 上用 PowerShell 进入仓库根目录。准备 Node.js 24 和 npm，建议使用较短的目录路径。首次安装依赖需要访问 npm 和 Electron 下载站点。

```powershell
$env:WORKCHAT_DOMAIN = "chat.example.org"
npm.cmd install --prefix .local/tools pnpm@12.25.1
node deploy/windows-release.cjs init production
node deploy/build-windows.cjs $env:WORKCHAT_DOMAIN
node deploy/windows-release.cjs sign production
```

| 输出 | 用途 |
| --- | --- |
| `dist/WorkChat/WorkChat-1.12.52-x64.exe` | Windows 首次安装包，预先绑定本站域名与更新公钥 |
| `dist/releases/WorkChat/1.12.52/` | 经过核对的安装包、发布清单、公钥、块表及可用时的增量包 |
| `.local/production/windows-release.dpapi` | 由当前 Windows 账号保护的发布私钥材料，仅留在受控发布机 |
| `deploy/windows-public.pem` | 编译时嵌入客户端的公钥，来自本次初始化 |

**每个发布站点只初始化一次。** 妥善保护并规划恢复发布机及其 Windows 用户配置。后续版本使用同一对密钥，重新设置 `WORKCHAT_DOMAIN` 后运行构建和签名两条命令。域名不匹配会拒绝签名。Ed25519 用于校验应用更新，Windows 的 Authenticode 发布者签名需另行配置。

## 发布更新

已部署 1.12.50 或 1.12.51 的站点可直接发布 Windows 1.12.52，本次更新不需要重启服务端。更早的站点需先同步部署 1.12.50 引入的服务端扩展、Synapse 修改和数据库结构，再发布 Windows 更新。旧客户端收到的新消息只显示升级提示，升级后可点击查看。

1. 在 [打包配置](deploy/package.cjs) 中递增 WorkChat 的 `version`，保留本地前一版的发布目录。重新构建并签名，同一版本不能覆盖成另一份内容。
2. 将新版本目录内的 `.exe`、同名版本的 `.json`、可用时的 `.delta` 和 `public.der` 放入服务器的 `/opt/workchat/updates/`。确认安装包和清单都已到位，再以原子替换方式更新 `release.json`。保留本地 `.blockmap` 供下次生成增量包。
3. 查询 `https://chat.example.org/_synapse/client/company/windows`，确认 `release.version` 正确。进入管理台的「客户端更新」，先用普通更新验证下载和重启，再按需启用强制更新。低于最低版本的客户端拒绝更新后无法继续聊天。

<details>
<summary>增量更新、独立下载站和可选登录集成</summary>

- 已生成服务器包并签名后，可用 `python deploy/stage-release.py 1.12.52 chat.example.org ubuntu@chat.example.org --base 1.12.51` 上传到 SSH 用户主目录下的 `workchat-stage-1.12.52/`。脚本跳过校验一致的文件，尝试在原站用上一版合成整包，并核对 SHA-256。它只准备文件，仍需按上面的步骤切换版本。
- 有可用的旧安装包和块表、且能节省超过 10% 时才考虑生成增量包。客户端最终校验完整安装包。首次安装或缺少可用基准时会下载全包。
- 默认从聊天站点下载。如需使用 R2 等独立存储，请在构建前将 [发布工具](deploy/windows-delta.cjs) 和 [客户端校验逻辑](element-web/apps/desktop/src/windows-delta.ts) 的 `downloads.example.org` 换成自己的 HTTPS 下载域名，并同步测试样例。先签名生成文件，将版本化的安装包及增量包上传到独立下载域名的根路径（例如 `https://downloads.example.org/WorkChat-1.12.52-x64.exe`），再执行 `node deploy/windows-release.cjs sign production --r2` 回读校验。最后将新生成的版本化清单发布到原站，并保留原站文件。
- 自建域名默认使用本站账号。仓库保留了可选的 [CAS 配置](deploy/configure-server.py) 和 [账号状态校验](company_chat/training.py) 示例。预留的 `sso-chat.example.org`、`learn.example.org` 和 `admin.example.org` 需要配套的外部身份服务，普通部署无需启用。
- 根目录的两个 `.cmd` 是已初始化 WSL 实验环境的快捷入口，需要独立证书和测试配置。首次部署请使用上面的站点包。

</details>

## 源码与许可

本仓库直接包含三个上游项目的源码，不需要再拉取子模块。[首个提交](https://github.com/quecai-niu/WorkChat/commit/6d86ce66d47325d45b6e1755647d2d91b3dd1435)保留了原始文件树，可[对比 WorkChat 的全部改动](https://github.com/quecai-niu/WorkChat/compare/6d86ce66d47325d45b6e1755647d2d91b3dd1435...main)。

| 位置 | 主要内容 | 适用许可 |
| --- | --- | --- |
| [element-web](element-web/) | [Element Web v1.12.38](https://github.com/element-hq/element-web/tree/v1.12.38)，包含 [Windows 桌面端](element-web/apps/desktop/)与[聊天界面](element-web/apps/web/) | WorkChat 修改按 [AGPL-3.0](element-web/LICENSE-AGPL-3.0) 发布，保留上游文件许可 |
| [synapse](synapse/) | [Synapse v1.167.1](https://github.com/element-hq/synapse/tree/v1.167.1)，含登录、会话、消息可见性及媒体处理改动 | [AGPL-3.0-or-later](synapse/LICENSE-AGPL-3.0) |
| [company_chat](company_chat/) | [扩展入口](company_chat/module.py)、[清理机制](company_chat/purge.py)、[群邀请](company_chat/invites.py)、[逐条已读](company_chat/message_reads.py)、[版本策略](company_chat/updates.py) | [AGPL-3.0-only](synapse/LICENSE-AGPL-3.0) |
| [matrix-js-sdk](matrix-js-sdk/) | [Matrix JS SDK v45.4.0](https://github.com/matrix-org/matrix-js-sdk/tree/v45.4.0)，含保留时间模型修改 | [Apache-2.0](matrix-js-sdk/LICENSE) |
| [admin](admin/) · [join](join/) | 独立管理网页与群邀请网页 | [MITNC-1.0](LICENSE-MITNC-1.0) |
| [deploy](deploy/) · [tests](tests/) | 构建、部署、独立发布工具与测试 | [按文件划分](LICENSE) |
| [README](README.md) · [docs](docs/) | WorkChat 原创文档、示意图与测试界面截图 | 原创部分用 [MITNC-1.0](LICENSE-MITNC-1.0)，上游素材保留原许可 |

**本项目按组件授权。** [MIT + NO CLAUDE 1.0](https://github.com/the-shop/mitnc) 含针对特定主体的排除条款，仅适用于[许可清单](LICENSE)所列的独立作品。该限制不扩展到 AGPL、GPL 或 Apache 许可覆盖的文件。分发客户端或提供修改后的网络服务时，请按适用许可向用户提供所用版本的对应源码。

WorkChat 是独立的二次开发项目。感谢 [Element](https://github.com/element-hq/element-web)、[Matrix](https://matrix.org/) 和 [Synapse](https://github.com/element-hq/synapse) 社区。

[反馈问题](https://github.com/quecai-niu/WorkChat/issues)时，请附上版本、系统和可复现步骤。请勿提交真实聊天内容、可用的邀请链接、令牌、数据库或发布密钥。
