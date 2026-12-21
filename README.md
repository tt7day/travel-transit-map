# 直达圈 · 全国城市高铁 3 小时直达圈

从任意城市出发，查询 180 分钟内无需换乘的 G/D/C 车次直达目的地。包含 **H5 网页**、**后端 API**、**每日时刻表自动更新** 与 **微信小程序**。

> 原「石家庄高铁 3 小时圈」单文件版保留在 `src/`、`dist/`、`docs/00-原石家庄交接说明.md`、`tools/`，作为历史参考；当前正式版本以本文为准。

## 目录

| 目录 | 内容 |
| --- | --- |
| `backend/` | Node.js API 服务（查询、元数据、管理接口）+ 每日数据更新任务 |
| `backend/lib/snapshot.py`、`gtfs_reader.py` | Python 标准库实现的 GTFS → 快照构建（不依赖第三方包） |
| `backend/lib/query_core.js` | 查询核心（车站/地区聚合、车程/日期/车型/搜索/排序），后端与小程序共用 |
| `web/` | H5 页面（原生 JS + Canvas，由后端同域托管） |
| `miniprogram/` | 微信小程序工程（脚手架生成，位于工作区目录；见下文） |
| `data/`、`src/`、`dist/`、`docs/`、`tools/`、`tests/` | 原石家庄交接包 |

## 快速开始（本地）

需要 Node.js 18+、Python 3.9+ 与 Chrome（仅浏览器回归用）。

```bash
cd backend
npm install                                             # 仅 pg 一个依赖（不接数据库时可跳过）
node jobs/update.js --gtfs=/path/to/output_gtfs.zip     # 本地用已有的 GTFS 包构建快照
node server.js                                          # 打开 http://127.0.0.1:8787
```

日常更新（真实网络）：

```bash
node jobs/update.js        # 抓取 GitHub 最新 release + 构建 + 发布
node jobs/scheduler.js     # 常驻：每天 05:40（北京时间）自动执行
```

生产环境推荐用 cron / systemd timer 调用 `node jobs/update.js`（见 `docs/deploy.md`）。

## 数据更新逻辑

1. 每日任务向 GitHub `wensimehrp/chinese-railway-gtfs` 取最新 release 的 `output_gtfs.zip`（国内服务器可设 `GTFS_MIRROR=https://gh-proxy.com/` 走镜像）。
2. `lib/snapshot.py` 读取 GTFS：对每趟 G/D/C 列车，截取「任一停站出发 → 后续停站到达，用时 ≤180 分钟」的区段；按（出发站、到达站、车次、发车时刻）聚合开行日期位掩码。
3. 发布 `snapshots/<日期>.json.gz`（及供小程序用的明文 `.json`）到对象存储，元数据写入数据库（无数据库时写入 `data/runtime/meta.json`）。
4. 快照窗口默认 **14 天**（`SNAPSHOT_DAYS` 可调）。

数据口径：出发站可为列车途经的任意停站（不要求始发）；跨午夜按实际分钟差计算；日期按出发日归属；G/D/C 默认全部纳入，筛选支持「仅 G」。

## API

| 接口 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查 + 当前快照 |
| `GET /api/meta` | 快照日期、窗口、统计、数据源 |
| `GET /api/geo` | 全国地级行政区列表（含直辖市） |
| `GET /api/origins?q=上海` | 出发城市搜索（城市名/省份/车站名） |
| `GET /api/origin?city=130100&station=SJP&limit=180&date=-1&kind=g&sort=fast&view=station&q=` | 查询某城市出发的可达车站/地区 |
| `GET /api/stations/:stopId` | 某站到达车次 |
| `POST /api/admin/update` | 触发一次数据更新（需 `X-Admin-Token`） |
| `GET /api/admin/status` | 更新历史与最近错误（需 `X-Admin-Token`） |

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | 否 | 监听，默认 `8787` / `0.0.0.0` |
| `DATA_DIR` | 否 | 本地存储目录（未配置 COS 时使用） |
| `COS_SECRET_ID` `COS_SECRET_KEY` `COS_BUCKET` `COS_REGION` | 否 | 腾讯云对象存储；设置后快照存 COS |
| `COS_PREFIX` `COS_PUBLIC_BASE` | 否 | 对象前缀与公开访问域名 |
| `DATABASE_URL` 或 `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE` | 否 | PostgreSQL 元数据；不设则用 JSON 文件 |
| `ADMIN_TOKEN` | 否 | 开启管理接口的令牌 |
| `SNAPSHOT_DAYS` | 否 | 窗口天数，默认 14 |
| `GTFS_MIRROR` `GTFS_TOKEN` | 否 | 下载镜像前缀 / GitHub Token（提高 API 限额） |
| `UPDATE_HOUR` | 否 | `scheduler.js` 的每日执行时刻（北京时间），默认 `05:40` |
| `CORS_ORIGIN` | 否 | 允许的跨域来源，默认 `*` |

## H5 部署

H5 由后端同域托管：把 `web/` 与 `backend/` 放在同一台服务器即可，`http://host/` 直接访问。若 H5 单独放静态托管，建议用同域反向代理把 `/api` 转发到后端（推荐），或设置 `CORS_ORIGIN` 并在 `web/index.html` 里加上 `<meta name="api-base" content="https://api.example.com">`。

## 微信小程序

小程序工程位于工作区 `miniprogram/`（`project.config.json` + `pages/index|origin|detail`）。
- `utils/query_core.js` 与后端 **同一份查询核心**，结果一致；数据来源为 `/api/meta` + `/api/geo` + 快照明文 JSON（本机缓存，断网可查）。
- 把 `miniprogram/utils/api.js` 的 `API_BASE` 改为你的 HTTPS 域名，并在小程序后台「开发设置 → 服务器域名」配置 request 合法域名。
- 快照明文 JSON（约 3.4MB）较大，首次进入会下载并缓存；建议把快照放到 COS 绑定 CDN 并开启 gzip/br 压缩。

## 云资源评估

一台 2 核 4G 云服务器 + 按量 PostgreSQL + COS 足够支撑：快照约 2.5MB（gz），每日一次下载 100MB+ GTFS 并构建，查询为内存中的线性扫描（单次 ~20ms）。详细规格、部署步骤、Cron 配置与备份建议见 [docs/deploy.md](docs/deploy.md)。
