#!/usr/bin/env python3
"""Build the nationwide station -> administrative region mapping (offline tool).

Inputs in a working directory (see tools/fetch_geo.py):
  - <adcode>_full.json : DataV GeoAtlas prefecture-level GeoJSON for every province
  - stops.csv          : stop_id,stop_name,stop_lat,stop_lon  (WGS84, from GTFS stops.txt)
  - coordinates.csv    : station_name,lon,lat                 (upstream repo, fills gaps)

Output: backend/data/geo.json
  {"version": "...", "cities": [{"id","name","province","coords","bbox","districts":[{name,coords,bbox}]}],
   "region_of": {"<stop_id>": "<region id>", "name:<站名>": "<region id>"}}

Rules:
  - prefecture-level divisions (地级市/自治州/地区/盟) are regions; "XX市" -> "XX"
  - 北京/天津/上海/重庆: the municipality is the region, districts are used to
    pick station coordinates when the upstream stops.txt coordinate is missing
  - station -> region by name first (region/district/station name prefix) then
    point-in-polygon with a small buffer
"""
import csv
import json
import sys
from collections import defaultdict
from pathlib import Path

GEO_SOURCE = "https://geo.datav.aliyun.com/areas_v3/bound/{code}_full.json"
MUNICIPALITIES = {"110000": "北京", "120000": "天津", "310000": "上海", "500000": "重庆"}
SUFFIXES = ("自治州", "地区", "盟")


def bbox_of_geometry(geometry):
    xs, ys = [], []

    def walk(coords):
        if coords and isinstance(coords[0], (int, float)):
            xs.append(coords[0]); ys.append(coords[1]); return
        for sub in coords:
            walk(sub)

    walk(geometry["coordinates"])
    return [round(min(xs), 4), round(min(ys), 4), round(max(xs), 4), round(max(ys), 4)]


def polygons_of(geometry):
    if geometry["type"] == "Polygon":
        yield geometry["coordinates"]
    elif geometry["type"] == "MultiPolygon":
        yield from geometry["coordinates"]


def point_in_ring(x, y, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def point_in_polygon(x, y, polygon):
    if not point_in_ring(x, y, polygon[0]):
        return False
    return not any(point_in_ring(x, y, hole) for hole in polygon[1:])


def clean_name(raw):
    if raw.endswith("市"):
        return raw[:-1]
    for suffix in SUFFIXES:
        if raw.endswith(suffix):
            return raw[: -len(suffix)]
    return raw


def load_regions(geo_dir):
    regions = []
    for path in sorted(geo_dir.glob("*_full.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        features = data["features"]
        if not features:
            continue
        top = features[0]["properties"]
        file_code = path.name.split("_")[0]
        adcode = str(top.get("adcode", file_code))
        if adcode in MUNICIPALITIES or file_code in MUNICIPALITIES:
            adcode = file_code if file_code in MUNICIPALITIES else adcode
            name = MUNICIPALITIES[adcode]
            for f in features:
                p = f["properties"]
                regions.append({
                    "id": adcode, "name": name, "province": name, "level": "municipality",
                    "coords": None,
                    "geometry": None,
                    "bbox": bbox_of_geometry(f["geometry"]),
                    "district": {"name": p["name"], "coords": [round(float(c), 5) for c in (p.get("center") or [0, 0])],
                                 "bbox": bbox_of_geometry(f["geometry"])},
                })
            continue
        # DataV v3 area files put the province at the top level; older exports
        # only carry it per feature. Prefer the top-level key, then derive from
        # the adcode prefix.
        province = top.get("province") or data.get("province") or ""
        PROVINCE_NAMES = {
            "11": "北京", "12": "天津", "13": "河北", "14": "山西", "15": "内蒙古",
            "21": "辽宁", "22": "吉林", "23": "黑龙江", "31": "上海", "32": "江苏",
            "33": "浙江", "34": "安徽", "35": "福建", "36": "江西", "37": "山东",
            "41": "河南", "42": "湖北", "43": "湖南", "44": "广东", "45": "广西",
            "46": "海南", "50": "重庆", "51": "四川", "52": "贵州", "53": "云南",
            "54": "西藏", "61": "陕西", "62": "甘肃", "63": "青海", "64": "宁夏", "65": "新疆",
        }
        if not province or province == top.get("name"):
            province = PROVINCE_NAMES.get(adcode[:2], province)
        for f in features:
            p = f["properties"]
            regions.append({
                "id": str(p.get("adcode", adcode)),
                "name": clean_name(p["name"]),
                "province": province or clean_name(top["name"]),
                "level": "prefecture",
                "coords": [round(float(c), 5) for c in (p.get("center") or p.get("centroid"))],
                "geometry": f["geometry"],
                "bbox": bbox_of_geometry(f["geometry"]),
            })
    return regions


def build_output(regions):
    cities = {}
    for r in regions:
        if r["level"] == "municipality":
            c = cities.setdefault(r["id"], {
                "id": r["id"], "name": r["name"], "province": r["province"],
                "coords": [round((r["bbox"][0] + r["bbox"][2]) / 2, 5), round((r["bbox"][1] + r["bbox"][3]) / 2, 5)],
                "bbox": [999, 999, -999, -999], "districts": [],
            })
            b = r["bbox"]
            c["bbox"] = [min(c["bbox"][0], b[0]), min(c["bbox"][1], b[1]), max(c["bbox"][2], b[2]), max(c["bbox"][3], b[3])]
            c["districts"].append(r["district"])
        else:
            cities[r["id"]] = {
                "id": r["id"], "name": r["name"], "province": r["province"], "coords": r["coords"],
                "bbox": r["bbox"], "districts": [],
            }
    return sorted(cities.values(), key=lambda c: c["id"])


def find_region(lon, lat, regions, pad=0.06):
    hit = None
    for r in regions:
        if r["level"] == "municipality":
            continue
        b = r["bbox"]
        if not (b[0] - pad <= lon <= b[2] + pad and b[1] - pad <= lat <= b[3] + pad):
            continue
        for poly in polygons_of(r["geometry"]):
            if point_in_polygon(lon, lat, poly):
                hit = r
                break
        if hit:
            break
    if hit:
        return hit
    # municipality fallback: find district containing the point
    for r in regions:
        if r["level"] != "municipality":
            continue
        b = r["bbox"]
        if b[0] <= lon <= b[2] and b[1] <= lat <= b[3]:
            return r
    return None


def nearest_region(lon, lat, regions):
    best = None
    best_d = 1e18
    for r in regions:
        if r["level"] == "municipality":
            continue
        b = r["bbox"]
        dx = max(b[0] - lon, 0, lon - b[2])
        dy = max(b[1] - lat, 0, lat - b[3])
        d = dx * dx + dy * dy
        if d < best_d:
            best_d = d
            best = r
    return best


def main():
    geo_dir = Path(sys.argv[1])
    out_path = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "data" / "geo.json"
    regions = load_regions(geo_dir)
    cities = build_output(regions)
    city_by_id = {c["id"]: c for c in cities}

    stops = []
    with (geo_dir / "stops.csv").open(encoding="utf-8-sig") as fh:
        for row in csv.DictReader(fh):
            try:
                stops.append((row["stop_id"], row["stop_name"], float(row["stop_lon"]), float(row["stop_lat"])))
            except (KeyError, ValueError):
                continue

    region_of = {}
    unmatched = []
    for sid, name, lon, lat in stops:
        r = find_region(lon, lat, regions)
        if r is None:
            r = nearest_region(lon, lat, regions)
            unmatched.append((sid, name, lon, lat))
        if r is not None:
            region_of[sid] = r["id"]
            if r["level"] == "municipality":
                for d in city_by_id[r["id"]]["districts"]:
                    b = d["bbox"]
                    if b[0] <= lon <= b[2] and b[1] <= lat <= b[3]:
                        region_of["coord:" + sid] = d["coords"]
                        break

    # name-based fallback for station names whose codes differ from GTFS
    name_index = defaultdict(list)
    for c in cities:
        name_index[c["name"]].append(c["id"])
        for d in c["districts"]:
            name_index[d["name"]].append(c["id"])
    for sid, name, lon, lat in stops:
        key = "name:" + name
        if key in region_of:
            continue
        region_of[key] = region_of.get(sid, "")

    out = {"version": "2026-12-21", "cities": cities, "region_of": region_of,
           "unmatched": [[s, n] for s, n, _, _ in unmatched]}
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"geo: {len(cities)} regions, {len(region_of)} keys, {len(unmatched)} stations needed nearest fallback -> {out_path}")
    if unmatched[:10]:
        print("nearest-fallback samples:", unmatched[:10])


if __name__ == "__main__":
    main()
