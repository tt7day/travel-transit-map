# 快照与底图来源

## 时刻表

- `rail-inputs.zip` 含 [中国铁路 GTFS 20261219-060701](https://github.com/wensimehrp/chinese-railway-gtfs/releases/tag/gtfs-20261219-060701) 中的 `trips.txt`、`stops.txt`、`stop_times.txt`、`calendar_dates.txt` 和 `feed_info.txt`。发布者为 wensimehrp（Jeremy Gao）。发布仓库标注 CC BY 4.0，站点数据源列为 OpenStreetMap。此处提取相关表、筛选窗口、匹配地级市并补充已核验记录。 [GTFS 源仓库及许可](https://github.com/wensimehrp/chinese-railway-gtfs) · [OpenStreetMap 署名](https://www.openstreetmap.org/copyright)
- 手工核验的旧版 G659 区段来自带开行日的公开列车时刻表。 [G659 时刻与开行日期](https://huoche.qunar.com/train/timetable/G659)
- 调图和实际开行应通过铁路官方渠道核对。 [12306 调图公告](https://www.12306.cn/mormhweb/zxdt/202611/t20261105_46591.html?tab=t2) · [铁路 12306](https://kyfw.12306.cn/otn/leftTicket/init)

## 地理与底图

- `rail-inputs.zip` 的 `admin/` 中保留山西、内蒙古、辽宁、山东、河南五个省级范围下的地级行政区 JSON，用于参考城市的中心坐标和车站归属。 `basemap-originals.zip` 的 `provinces.json` 同来源。 [DataV GeoAtlas](https://datav.aliyun.com/portal/school/atlas/atlas_publish)
- `basemap-originals.zip` 的 `countries.json` 为 Natural Earth 1:50m 国家级边界数据，项目用于制作陆地与水域遮罩。 [原始 GeoJSON](https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_50m_admin_0_countries.geojson)
- `basemap-originals.zip` 的 `nasa.jpg` 是 NASA Earth Observatory Blue Marble Next Generation with Topography 的 2004 年 8 月全景图。底图截取并重新着色以突出铁路，最终成品保留地形影像署名。 [影像系列来源](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-topography/) · [原始影像文件](https://assets.science.nasa.gov/content/dam/science/esd/eo/images/bmng/bmng-topography/august/world.topo.200408.3x21600x10800.jpg)
- 定州、辛集和雄安新区的地区显示口径采用地方公开资料。 [定州概况](https://www.dzs.gov.cn/col/1598682388236/2024/05/28/1716859655464.html) · [石家庄市政府辛集说明](https://www.sjz.gov.cn/columns/605800bc-8f44-4a43-bef3-a0184c995c90/202504/10/56491ad5-99cd-4b93-a4f4-f0b75c770d67.html) · [中国雄安车站信息](https://www.xiongan.gov.cn/2018-04/10/c_129847190.htm)

内部交接包保留当前开发所需的素材及引用。正式对外发布时请依据发布场景复核第三方资料的许可、署名及适用要求。
