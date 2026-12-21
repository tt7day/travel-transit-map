import sys
import json
from pathlib import Path
from reference_cities import find_reference_cities

root = Path(sys.argv[1])
groups = '''河北 石家庄 ZHP SXP GNP GUP
河北 定州 DOP
河北 辛集 IJP
河北 保定 BMP GMP ZAP BDP
河北 雄安新区 FWP FEP
河北 邢台 EDP XTP QQI
河北 邯郸 HPP HDP
河北 衡水 IHP HOI JEP ZQI
河北 廊坊 FOP SUP LJP GQP IWP
河北 沧州 CBP
河北 唐山 TSP UDP
北京 北京 BXP FTP BJP IFP
天津 天津 TXP TJP FHP JMP FCP
山西 阳泉 YPP
山西 太原 TYV TNV IQV
山西 晋中 JZV TIV TEV JDV QGV UDV AXV PDV
山西 长治 WUV CUF EAF
山西 忻州 IXV IPV RDV
山西 临汾 HWV LXV HTV
山西 朔州 OZV
山西 大同 DMV
河南 安阳 ADF AYF
河南 鹤壁 HFF
河南 新乡 EGF XXF
河南 郑州 ZAF ZZF GYF
河南 许昌 XVF CGF EBF YZF
河南 洛阳 LLF
河南 驻马店 ZLN
河南 漯河 LBN
河南 信阳 OYN
河南 三门峡 SCF MNF
河南 开封 KBF
河南 南阳 NOF
河南 平顶山 JXF PDF
河南 周口 FGF EHF ZKF
山东 德州 DIP PUK YSK QIK
山东 济南 JGK MDK ZVK ZTK JNK
山东 泰安 TMK
山东 淄博 ZRK ZBK
山东 济宁 QAK
山东 潍坊 QOK WJK
山东 枣庄 ZEK
安徽 蚌埠 BMH
湖北 武汉 WHN HKN
湖北 襄阳 EKN'''
train_data = json.loads((root/'trains.json').read_text())
dates = [f'2026-12-{i}' for i in range(19,28)]
city_list = []
label_priority = ('北京 天津 太原 郑州 济南 武汉 保定 定州 雄安新区 辛集 邢台 邯郸 衡水 阳泉 德州 安阳 新乡 唐山 大同 潍坊 洛阳 三门峡 南阳 襄阳 蚌埠 信阳 长治 临汾 朔州 周口 枣庄 许昌 淄博 泰安 鹤壁 驻马店 漯河 沧州 晋中 忻州 廊坊 济宁 开封 平顶山').split()
coord_corrections = {
    'HOI': [115.63430, 37.69744],
    'ZQI': [115.66601, 37.32453],
    'QQI': [115.60528, 37.07240],
}
verified_counties = {
    'FWP': '容城县',
    'FEP': '雄县',
    'IWP': '广阳区',
    'PDV': '平遥县',
    'FOP': '霸州市',
    'SUP': '霸州市',
    'HOI': '桃城区',
    'ZQI': '枣强县',
    'QQI': '清河县',
}
train_aliases = {
    'G2096': 'G2093',
    'D1670': 'D1667',
    'G3386': 'G3387',
    'G1954': 'G1951',
    'D1152': 'D1153',
}
# The Beijing West–Xi'an G659 runs through 2026-12-27. The GTFS snapshot
# only includes the later train with that number from Yan'an to Shanghai.
# https://huoche.qunar.com/train/timetable/G659
verified_g659_arrivals = {
    'HPP': '18:20',
    'EGF': '19:16',
    'ZAF': '19:39',
    'GYF': '20:09',
    'MNF': '20:40',
}

def to_minutes(clock):
    hours, minutes = map(int, clock.split(':'))
    return hours * 60 + minutes

for row in groups.splitlines():
    region, name, *station_ids = row.split()
    stations = []
    for station_id in station_ids:
        entry = train_data.pop(station_id, None)
        if entry is None:
            continue
        coords = coord_corrections.get(station_id, [round(float(entry[k]),5) for k in ('lon','lat')])
        schedules = {}
        for train, departure, elapsed, days in entry['trains']:
            if (train,departure,elapsed) not in schedules:
                schedules[train,departure,elapsed] = 0
            schedules[train,departure,elapsed] |= sum(1 << dates.index(day) for day in days)
        if station_id in verified_g659_arrivals:
            departure = to_minutes('17:41')
            elapsed = to_minutes(verified_g659_arrivals[station_id]) - departure
            assert 0 < elapsed <= 180
            schedules['G659',departure,elapsed] = (1 << len(dates)) - 1
        trips = [list(key)+[days] for key, days in sorted(schedules.items(),key=lambda item:(item[0][2],item[0][1],item[0][0]))]
        station = {'id':station_id,'name':entry['name'],'coords':coords,'trips':trips}
        if station_id in verified_counties:
            station['county'] = verified_counties[station_id]
        stations.append(station)
    if stations:
        city_list.append({'name':name,'region':region,'priority':label_priority.index(name) if name in label_priority else 99,'stations':stations})
assert not train_data, train_data.keys()
assert sum(len(c['stations']) for c in city_list) == len(json.loads((root/'trains.json').read_text()))
dataset = {
    'snapshot': dates[0],
    'dates': dates,
    'source': 'https://github.com/wensimehrp/chinese-railway-gtfs/releases/tag/gtfs-20261219-060701',
    'train_aliases': train_aliases,
    'origin': [114.47850,38.00974],
    'cities':city_list,
    'map':json.loads((root/'basemap.json').read_text())
}
reachable_cities = {(city['region'],city['name']) for city in city_list}
dataset['reference_cities'] = find_reference_cities(root,dataset['map']['bounds'],dates,reachable_cities)
(root/'dataset.json').write_text(json.dumps(dataset,ensure_ascii=False,separators=(',',':')))
print(len(city_list),sum(len(c['stations']) for c in city_list),sum(len(s['trips']) for c in city_list for s in c['stations']))
for c in city_list:
    print(c['region'],c['name'],min(s['trips'][0][2] for s in c['stations']),'/'.join(s['name'] for s in c['stations']))
