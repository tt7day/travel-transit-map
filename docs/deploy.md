# 部署与运维（直达圈 · 全国版）

## 一、云资源评估

| 资源 | 规模建议 | 说明 |
| --- | --- | --- |
| 云服务器 | 2 核 4G（最低 2C2G 可跑） | Node API + 每日更新任务同机；磁盘 20G 足够 |
| 云数据库 PostgreSQL | 按量最小规格（1C2G） | 只存快照元数据与任务错误（几十行），约 1 张主表 |
| 云对象存储 COS | 按量，标准存储 | 每日一个 `snapshots/<日期>.json.gz`（~2.5MB）+ 明文 `.json`（~3.4MB），保留 30 天约 200MB |
| 带宽/流量 | 1~5Mbps | 页面与 API 很小；COS 走内网/CDN 出流量另外计 |

**每日更新的开销**：下载上游 GTFS 约 100MB+（由 `output_gtfs.zip` 提供，见下注），构建耗时 ~1s、内存 <500MB。国内服务器直连 GitHub 不稳定，建议设置 `GTFS_MIRROR=https://gh-proxy.com/`，或在镜像站自行同步 release。

> 注：上游 `chinese-railway-gtfs` 的 `output_gtfs.zip` 在个别日期（如 2026-12-21）可能只含部分车次；任务会优先取最新 release。若该版本异常，可在 `jobs/update.js` 中将 `latestRelease()` 改成固定 tag 或使用本地 zip（`--gtfs=`）。

## 二、服务器部署（Ubuntu 示例）

```bash
sudo apt update && sudo apt install -y python3 nodejs npm nginx
# Node 18+ 若系统自带版本过低，改用 NodeSource 或 nvm 安装

sudo mkdir -p /opt/direct-circle && cd /opt/direct-circle
git clone https://gitee.com/tt7day/travel-transit-map.git .
cd backend && npm install --omit=dev

# 1) 环境变量
cat > /etc/direct-circle.env <<'EOF'
PORT=8787
DATA_DIR=/var/lib/direct-circle/data
DATABASE_URL=postgres://user:pass@host:5432/railmaps
COS_SECRET_ID=...
COS_SECRET_KEY=...
COS_BUCKET=rabc-1250000000
COS_REGION=ap-guangzhou
COS_PREFIX=rail-data
ADMIN_TOKEN=change-me-long-random
GTFS_MIRROR=https://gh-proxy.com/
EOF
```

### systemd：API 服务

```ini
# /etc/systemd/system/direct-circle-api.service
[Unit]
Description=Direct Circle API
After=network.target

[Service]
WorkingDirectory=/opt/direct-circle/backend
EnvironmentFile=/etc/direct-circle.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

### systemd timer：每日更新

```ini
# /etc/systemd/system/direct-circle-update.service
[Unit]
Description=Direct Circle daily timetable update
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=/opt/direct-circle/backend
EnvironmentFile=/etc/direct-circle.env
ExecStart=/usr/bin/node jobs/update.js
```

```ini
# /etc/systemd/system/direct-circle-update.timer
[Unit]
Description=Run direct-circle update daily

[Timer]
OnCalendar=*-*-* 05:40:00 Asia/Shanghai
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now direct-circle-api direct-circle-update.timer
journalctl -u direct-circle-update -n 50
```

也可以不用 timer，直接 `systemctl enable --now` 一个 `node jobs/scheduler.js` 的常驻服务。

### Nginx（HTTPS + 同域 API）

小程序要求 HTTPS 域名。用 Nginx 托管 H5 并反代 `/api`：

```nginx
server {
  listen 443 ssl http2;
  server_name map.example.com;
  ssl_certificate     /etc/letsencrypt/live/map.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/map.example.com/privkey.pem;

  root /opt/direct-circle/web;
  location / { try_files $uri $uri/ /index.html; }
  location /api/ { proxy_pass http://127.0.0.1:8787; proxy_set_header Host $host; }
}
```

## 三、COS 与数据库

- **COS**：新建存储桶后创建子账号，只授予该桶 `rail-data/*` 的读写；设置 `COS_PUBLIC_BASE` 为绑定的 CDN 域名（可选）。小程序拉取快照走 `/data/snapshots/<日期>.json` 时，若把 `COS_PUBLIC_BASE` 指向 CDN，需在 CDN 回源开启 gzip 压缩，能显著降低首次加载流量。
- **PostgreSQL**：首次启动时 `lib/meta.js` 会自动建表 `rail_snapshots`（含 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS plain_key` 迁移），另建 `rail_job_errors` 记录失败。表极简，无需手动建库外的任何东西。
- 建议数据库开启每日自动备份（云厂商默认即可）。

## 四、验证

```bash
curl -s https://map.example.com/api/health
curl -s "https://map.example.com/api/origin?city=130100&limit=180&view=city" | head -c 300
# 手动触发一次更新（服务端已设 ADMIN_TOKEN）
curl -s -X POST -H "X-Admin-Token: $ADMIN_TOKEN" https://map.example.com/api/admin/update
```

## 五、小程序

1. 用微信开发者工具打开工作区的 `miniprogram/` 目录（`project.config.json` 已配好）。
2. 修改 `utils/api.js` 的 `API_BASE` 为你的 HTTPS 域名。
3. 小程序后台 → 开发设置 → 服务器域名：把该域名加入 `request` 合法域名。
4. 上传体验版 → 提交审核。小程序内不打开外部网页，12306 入口为「复制链接」提示。

## 六、上线前检查

- 地图底图为示意（无地形底图）；公开上线前按监管要求核对地图资质与审图号（见原产品需求文档）。
- 12306 实时数据与余票不可抓取，页面已注明以 12306 为准；GTFS 数据 CC BY 4.0，页面已保留署名链接。
- `ADMIN_TOKEN` 务必设置且不可提交到仓库。
