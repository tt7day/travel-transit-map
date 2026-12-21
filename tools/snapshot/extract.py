import sys
import csv
import json
from collections import defaultdict, Counter
from datetime import datetime, timedelta
from pathlib import Path

root = Path(sys.argv[1])
def data(table):
    with (root/f'{table}.txt').open(encoding='utf-8-sig',newline='') as source:
        yield from csv.DictReader(source)

trips = {r['trip_id']:r for r in data('trips') if r['route_id'][0] in 'GDC'}
stops = {r['stop_id']:r for r in data('stops')}
departures = defaultdict(list)
for row in data('stop_times'):
    if row['trip_id'] in trips:
        departures[row['trip_id']].append(row)

snapshot = '20261219'
calendar = defaultdict(set)
for row in data('calendar_dates'):
    if row['date'] >= '20261218' and row['date'] <= '20261227' and row['exception_type']=='1':
        calendar[row['service_id']].add(row['date'])

def minutes(time):
    hour, minute, second = map(int, time.split(':'))
    assert second == 0
    return hour*60 + minute

def local_date(service_date, offset):
    return (datetime.strptime(service_date, '%Y%m%d')+timedelta(days=offset)).strftime('%Y-%m-%d')

found = defaultdict(list)
counts = Counter()
for trip_id, rows in departures.items():
    trip = trips[trip_id]
    dates = calendar[trip['service_id']]
    if not dates:
        continue
    rows.sort(key=lambda r:int(r['stop_sequence']))
    for index, row in enumerate(rows):
        if row['stop_id'] != 'SJP':
            continue
        departure = minutes(row['departure_time'])
        run_dates = sorted(d for d in (local_date(d,departure//1440) for d in dates) if '2026-12-19' <= d <= '2026-12-27')
        if not run_dates:
            continue
        counts.update(run_dates)
        for next_row in rows[index+1:]:
            arrival = minutes(next_row['arrival_time'])
            elapsed = arrival-departure
            if 0 < elapsed <= 180 and next_row['stop_id'] != 'SJP':
                found[next_row['stop_id']].append([trip['trip_short_name'],departure%1440,elapsed,run_dates])
print('trips/day',sorted(counts.items()))
print('stations',len(found))
for id,rows in sorted(found.items(),key=lambda kv: min(r[2] for r in kv[1])):
    stop = stops[id]
    best = min(rows,key=lambda r:r[2])
    print(id,stop['stop_name'],stop['stop_lon'],stop['stop_lat'],best[:3],len(rows))
(root/'trains.json').write_text(json.dumps({k:{'name':stops[k]['stop_name'],'lon':stops[k]['stop_lon'],'lat':stops[k]['stop_lat'],'trains':v} for k,v in found.items()},ensure_ascii=False))
