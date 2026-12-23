"""Read the upstream China Railway GTFS feed for a given date window."""
from __future__ import annotations

import csv
import io
import zipfile
from collections import defaultdict
from datetime import datetime, timedelta


def _rows(archive: zipfile.ZipFile, name: str):
    with archive.open(name) as fh:
        text = io.TextIOWrapper(fh, encoding="utf-8-sig", newline="")
        yield from csv.DictReader(text)


def to_minutes(clock: str) -> int:
    h, m, *_ = clock.split(":")
    return int(h) * 60 + int(m)


def read_window(gtfs_zip, today=None, window_days=14, prefixes="GDC", max_hop=300):
    """Read the feed restricted to `today .. today+window_days-1`.

    Returns {window, feed_info, stops, trips} where trips is a list of
    {route, depart, day_offset, stops:[(stop_id, offset)], days:[iso date]}.
    `depart` is the departure minute-of-day from the first stop; `days` are the
    actual departure calendar dates at the first stop (feed service date plus
    the day offset of the first stop's departure).
    """
    today = (today or datetime.now()).replace(hour=0, minute=0, second=0, microsecond=0)
    with zipfile.ZipFile(gtfs_zip) as archive:
        feed_info = next(_rows(archive, "feed_info.txt"), {})
        window = _window(feed_info, today, window_days)
        want = set(window)
        win_index = {d: i for i, d in enumerate(window)}

        stops = {}
        for r in _rows(archive, "stops.txt"):
            try:
                stops[r["stop_id"]] = [r["stop_name"], round(float(r["stop_lon"]), 5), round(float(r["stop_lat"]), 5)]
            except (KeyError, ValueError):
                continue

        # service dates -> list of YYYY-MM-DD strings (raw feed dates)
        service_days = defaultdict(list)
        for r in _rows(archive, "calendar_dates.txt"):
            if r.get("exception_type") == "1" and len(r["date"]) == 8:
                service_days[r["service_id"]].append(r["date"])

        trip_meta = {}
        for r in _rows(archive, "trips.txt"):
            rid = r.get("route_id") or ""
            if not rid or rid[0] not in prefixes:
                continue
            days = service_days.get(r["service_id"])
            if days:
                trip_meta[r["trip_id"]] = (rid, days)

        per_trip = defaultdict(list)
        for r in _rows(archive, "stop_times.txt"):
            if r["trip_id"] in trip_meta:
                per_trip[r["trip_id"]].append(r)

    def iso(yyyymmdd, add_days=0):
        d = datetime.strptime(yyyymmdd, "%Y%m%d") + timedelta(days=add_days)
        return d.strftime("%Y-%m-%d")

    trips = []
    for trip_id, (route, days) in trip_meta.items():
        rows = per_trip[trip_id]
        if len(rows) < 2:
            continue
        rows.sort(key=lambda r: int(r["stop_sequence"]))
        first = rows[0]
        if first["stop_id"] not in stops:
            continue
        dep_raw = to_minutes(first["departure_time"])
        day_offset, depart = divmod(dep_raw, 1440)
        # full stop chain (for drawing the train's route on the map)
        chain = []
        for r in rows:
            if r["stop_id"] not in stops:
                continue
            arr = to_minutes(r["arrival_time"])
            if arr < dep_raw:
                continue
            chain.append([r["stop_id"], arr - dep_raw])
        if not chain:
            continue
        seq = [(sid, off) for sid, off in chain[1:] if 0 < off <= max_hop]
        if not seq:
            continue
        run_days = sorted({iso(d, day_offset) for d in days})
        run_days = [d for d in run_days if d in want]
        if not run_days:
            continue
        trips.append({"route": route, "origin_stop": first["stop_id"], "depart": depart, "stops": seq,
                      "chain": chain, "days": run_days})
    return {"window": window, "feed_info": feed_info, "stops": stops, "trips": trips, "win_index": win_index}


def _window(feed_info, today, window_days):
    from datetime import timedelta
    start = today
    end = today + timedelta(days=window_days - 1)
    try:
        fs = datetime.strptime(feed_info.get("feed_start_date", ""), "%Y%m%d")
        fe = datetime.strptime(feed_info.get("feed_end_date", ""), "%Y%m%d")
        if fe > start:
            end = min(end, fe)
        if fs > start:
            start = fs
    except ValueError:
        pass
    days = []
    cur = start
    while cur <= end:
        days.append(cur.strftime("%Y-%m-%d"))
        cur += timedelta(days=1)
    return days or [today.strftime("%Y-%m-%d")]
