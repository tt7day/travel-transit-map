"""Build a nationwide timetable snapshot from the upstream China Railway GTFS feed.

Daily job entry: `build_snapshot(gtfs_zip_path, geo, today, source_url)`.

Rule (same as the handover version's "直达"):
  A trip that stops at station A and later at station C, departing A at t0 and
  arriving at C at t1 with 0 < t1 - t0 <= max_minutes, is a direct ride from A
  to C — the origin does not have to be the train's first station.

Stored layout (compact JSON, gzip'ed and stored in object storage; metadata in DB):

{
  "snapshot": "2026-12-21",
  "dates": ["2026-12-21", ...],          # published window
  "source": "https://github.com/.../releases/tag/gtfs-...",
  "feed_version": "20261221",
  "window": {"days": 14, "max_minutes": 180, "train_types": "GDC"},
  "stations": {"<stop_id>": ["<name>", lon, lat]},
  "station_city": {"<stop_id>": "<region id>"},
  "cities": {"<region id>": ["<name>", "<province>", [lon, lat]]},
  "departures": [[origin, arrival, elapsed, route, depart, mask], ...],
  "arrivals":   [[origin, arrival, elapsed, route, depart, mask], ...]   # sorted by arrival
}

`elapsed` = minutes from origin departure to arrival (may pass midnight).
`depart` = minute-of-day of the origin departure. `mask` bit i means the
trip runs when departing on dates[i].
"""
from __future__ import annotations

import gzip
import json
from collections import defaultdict
from datetime import datetime

from gtfs_reader import read_window

# In-feed train-number prefixes that are real G/D/C passengers after the
# 2026-12-28 timetable change (S = intercity "市域/城际" trains that run as
# D-numbered services can appear with prefix S; V = 普速 -> excluded).
PREFIXES = "GDC"


def _mask(days, index):
    m = 0
    for d in days:
        i = index.get(d)
        if i is not None:
            m |= 1 << i
    return m


def build_snapshot(gtfs_zip, geo: dict, today=None, source_url: str = "",
                   window_days: int = 14, max_minutes: int = 180, prefixes: str = PREFIXES):
    today = today or datetime.now()
    reading = read_window(gtfs_zip, today=today, window_days=window_days, prefixes=prefixes)
    window = reading["window"]
    if not window:
        raise ValueError("empty date window")
    index = {d: i for i, d in enumerate(window)}
    stops_all = reading["stops"]
    region_of = geo.get("region_of", {})
    city_index = {c["id"]: c for c in geo.get("cities", [])}

    rows = defaultdict(int)  # (origin, arrival, elapsed, route, depart) -> mask
    stations = {}
    station_city = {}

    def city_for(stop_id, name):
        return region_of.get(stop_id) or region_of.get("name:" + name, "")

    for trip in reading["trips"]:
        mask = _mask(trip["days"], index)
        if not mask:
            continue
        route = trip["route"]
        origin = trip["origin_stop"]
        base = trip["depart"]
        hops = [(sid, off) for sid, off in trip["stops"] if 0 < off <= max_minutes]
        if not hops:
            continue
        # A direct ride may start at ANY stop of the train (not only its first
        # stop): use the full stop chain and every later stop within max_minutes.
        chain = [(origin, 0)] + [(sid, off) for sid, off in trip["stops"]]
        for i, (start_stop, start_off) in enumerate(chain):
            for sid, off in chain[i + 1:]:
                elapsed = off - start_off
                if elapsed <= 0:
                    continue
                if elapsed > max_minutes:
                    break
                if sid == start_stop:
                    continue
                rows[(start_stop, sid, elapsed, route, base + start_off)] |= mask
                if sid not in stations:
                    s = stops_all.get(sid)
                    if s:
                        stations[sid] = s
                        station_city[sid] = city_for(sid, s[0])
            if start_stop not in stations:
                s = stops_all.get(start_stop)
                if s:
                    stations[start_stop] = s
                    station_city[start_stop] = city_for(start_stop, s[0])

    # full stop chains per (route, depart) for drawing the route on the map
    chains = {}
    for trip in reading["trips"]:
        key = (trip["route"], trip["depart"])
        ch = tuple((sid, off) for sid, off in trip["chain"])
        if key not in chains:
            chains[key] = ch
    lines = [[r, d, [[sid, off] for sid, off in ch]] for (r, d), ch in sorted(chains.items())]

    departures = [[o, a, el, r, d, m] for (o, a, el, r, d), m in rows.items()]
    departures.sort(key=lambda r: (r[0], r[2], r[4], r[3]))
    arrivals = sorted(departures, key=lambda r: (r[1], r[2], r[4], r[3]))

    cities = {}
    for cid in sorted({c for c in station_city.values() if c}):
        c = city_index.get(cid)
        if c:
            cities[cid] = [c["name"], c["province"], c["coords"]]

    feed = reading["feed_info"]
    version = feed.get("feed_version") or ""
    snapshot_date = window[0]
    return {
        "snapshot": snapshot_date,
        "feed_version": version,
        "dates": window,
        "source": source_url,
        "window": {"days": window_days, "max_minutes": max_minutes, "train_types": prefixes},
        "stations": stations,
        "station_city": station_city,
        "cities": cities,
        "departures": departures,
        "arrivals": arrivals,
        "lines": lines,
    }


def compress(snapshot: dict, out_path=None) -> bytes:
    raw = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    data = gzip.compress(raw, compresslevel=9, mtime=0)
    if out_path:
        with open(out_path, "wb") as fh:
            fh.write(data)
    return data
