"""Find neighboring prefecture cities without a 180-minute direct G/D/C trip."""
import csv
import json
import sys
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

from shapely.geometry import Point, shape

NEIGHBOR_PROVINCES = {
    '140000': '山西',
    '150000': '内蒙古',
    '210000': '辽宁',
    '370000': '山东',
    '410000': '河南',
}

def read_table(root, name):
    with (root / f'{name}.txt').open(encoding='utf-8-sig', newline='') as source:
        yield from csv.DictReader(source)

def minute(clock):
    hour, mins, _ = map(int, clock.split(':'))
    return hour*60 + mins

def find_reference_cities(root, bounds, date_strings, reachable_cities):
    west, south, east, north = bounds
    prefectures = {}
    for code, region in NEIGHBOR_PROVINCES.items():
        geojson = json.loads((root/'admin'/f'{code}.json').read_text())
        for feature in geojson['features']:
            props = feature['properties']
            code = int(props['adcode'])
            if props.get('level') != 'city' or not props['name'].endswith('市') or code % 100 != 0:
                continue
            lon, lat = props['center']
            if not west <= lon <= east or not south <= lat <= north:
                continue
            name = props['name'].removesuffix('市')
            if (region,name) in reachable_cities:
                continue
            prefectures[code] = {
                'name':name, 'region':region, 'coords':[round(lon,5),round(lat,5)],
                'shape':shape(feature['geometry']).buffer(0), 'fastest':None,
            }

    stop_areas = {}
    for station in read_table(root, 'stops'):
        try:
            point = Point(float(station['stop_lon']), float(station['stop_lat']))
        except ValueError:
            continue
        for code,prefecture in prefectures.items():
            if prefecture['shape'].covers(point):
                stop_areas[station['stop_id']] = code
                break

    check_dates = {date.fromisoformat(day) for day in date_strings}
    earliest = min(check_dates) - timedelta(days=2)
    latest = max(check_dates)
    calendar = defaultdict(set)
    for row in read_table(root, 'calendar_dates'):
        raw = row['date']
        day = date(int(raw[:4]),int(raw[4:6]),int(raw[6:8]))
        if row['exception_type']=='1' and earliest <= day <= latest:
            calendar[row['service_id']].add(day)
    schedules = {
        row['trip_id']:calendar[row['service_id']] for row in read_table(root, 'trips')
        if row['trip_short_name'].startswith(('G','D','C')) and calendar[row['service_id']]
    }
    stops_by_trip = defaultdict(list)
    for row in read_table(root, 'stop_times'):
        if row['trip_id'] in schedules and (row['stop_id']=='SJP' or row['stop_id'] in stop_areas):
            stops_by_trip[row['trip_id']].append(row)

    for trip_id, stops in stops_by_trip.items():
        origin_departure = None
        for station in sorted(stops,key=lambda row:int(row['stop_sequence'])):
            if station['stop_id']=='SJP':
                departure = minute(station['departure_time'])
                day_offset = timedelta(days=departure//1440)
                if any(day+day_offset in check_dates for day in schedules[trip_id]):
                    origin_departure = departure
                continue
            if origin_departure is None:
                continue
            elapsed = minute(station['arrival_time']) - origin_departure
            if elapsed <= 0:
                continue
            prefecture = prefectures[stop_areas[station['stop_id']]]
            if prefecture['fastest'] is None or elapsed < prefecture['fastest']:
                prefecture['fastest'] = elapsed

    return [
        {key:value for key,value in city.items() if key != 'shape'}
        for city in prefectures.values()
        if city['fastest'] is None or city['fastest'] > 180
    ]

if __name__ == '__main__':
    root = Path(sys.argv[1])
    data = json.loads((root/'dataset.json').read_text())
    reachable = {(city['region'],city['name']) for city in data['cities']}
    for city in find_reference_cities(root,data['map']['bounds'],data['dates'],reachable):
        print(city['region'],city['name'],city['fastest'],city['coords'])
