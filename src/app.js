"use strict";
const data = JSON.parse(document.getElementById("rail-data").textContent);
const byId = (id) => document.getElementById(id);
const time = (minutes) => {
  const hour = String(Math.floor(minutes / 60) % 24).padStart(2, "0");
  return hour + ":" + String(minutes % 60).padStart(2, "0");
};
const duration = (minutes) => minutes < 60
  ? minutes + " 分钟"
  : Math.floor(minutes / 60) + " 小时" + (minutes % 60 ? " " + minutes % 60 + " 分" : "");
const band = (minutes) => minutes <= 60 ? "band-one" : minutes <= 120 ? "band-two" : "band-three";
function matchesTrain(code, query) {
  const alternate = data.train_aliases[code];
  if (!alternate) return code.includes(query);
  return [code + "/" + alternate, alternate + "/" + code].some((codes) => codes.includes(query));
}
const cityStations = Object.fromEntries(data.cities.flatMap((city) => city.stations.map((station) => [station.id, station])));
const preferredStationLabels = {
  石家庄:"ZHP", 保定:"BMP", 晋中:"JZV", 长治:"CUF", 临汾:"LXV", 潍坊:"WJK",
  许昌:"XVF", 平顶山:"PDF", 周口:"ZKF", 廊坊:"LJP", 太原:"TYV"
};
const featuredStations = ["FOP","SUP","DOP","FWP","PDV"];
const mainMapCities = [
  "北京","天津","太原","郑州","济南","武汉","保定","邢台","邯郸","衡水","阳泉","德州","洛阳","安阳","唐山","大同","潍坊"
];
const stationRegion = (item) => [item.region, item.city !== item.region ? item.city : "", item.county].filter(Boolean).join(" · ");
const railPaths = [
  ["BXP","ZAP","GMP","BMP","DOP","ZHP","SJP","GNP","EDP","HPP","ADF","HFF","EGF","ZAF","CGF","XVF","LBN","ZLN","OYN","WHN"],
  ["SJP","YPP","TYV","TNV","JZV","TIV","QGV","PDV","JDV","UDV","HWV","HTV","LXV"],
  ["TYV","IQV","IXV","IPV","RDV","OZV","DMV"], ["TNV","TEV","AXV","WUV","EAF","CUF"],
  ["SJP","SXP","GUP","IJP","IHP","JEP","DIP","PUK","YSK","QIK","JGK","TMK","QAK","ZEK","BMH"],
  ["QIK","MDK","ZVK","ZRK","QOK","WJK"], ["BMP","FWP","FEP","FOP","SUP","TXP","TSP","UDP"],
  ["DIP","CBP","TXP"], ["TXP","JMP","FHP","FCP","TSP"], ["BXP","IWP","GQP","LJP","TXP"],
  ["ZAF","GYF","LLF","MNF","SCF"], ["ZAF","YZF","JXF","PDF","NOF","EKN"], ["ZAF","KBF"],
  ["ZAF","FGF","EHF","ZKF"], ["IHP","HOI","ZQI","QQI"]
].map((route) => route
  .map((station) => station === "SJP" ? data.origin : cityStations[station]?.coords)
  .filter(Boolean));
const search = byId("search");
const date = byId("date");
const list = byId("result-list");
const sort = byId("sort");
const view = byId("view");
const mapStage = byId("map-stage");
const markers = byId("map-points");
const canvas = byId("map");
const ctx = canvas.getContext("2d");
const dialog = byId("city-dialog");
const cover = new Image();
const state = {query:"", limit:"180", date:-1, kind:false, sort:"fast", view:"station", destinations:[], areas:[], mapStations:[]};
const camera = {zoom:1, x:0, y:0, width:0, height:0};
const originMarker = {name:"石家庄", coords:data.origin};
const stationLayerZoom = 1.25;

function filteredDestinations(viewMode = state.view) {
  const query = state.query.trim().toUpperCase();
  const dayMask = state.date < 0 ? 0 : 1 << state.date;
  const max = state.limit === "180-only" ? 180 : Number(state.limit);
  const matchStationBand = viewMode === "city" && state.view === "station" && state.limit === "180-only";
  const result = [];
  for (const city of data.cities) {
    const matchesCity = (city.name + " " + city.region).includes(query);
    const stations = [];
    for (const station of city.stations) {
      const matchesStation = matchesCity || station.name.includes(query) || station.county?.includes(query);
      const trips = station.trips.filter(([train, depart, elapsed, days]) =>
        (matchesStation || matchesTrain(train, query)) && (!dayMask || days & dayMask) &&
        (!state.kind || train.startsWith("G")) && elapsed <= max);
      if (trips.length && (!matchStationBand || trips[0][2] > 120)) stations.push({...station, trips});
    }
    stations.sort((a,b) => a.trips[0][2] - b.trips[0][2] || a.trips[0][1] - b.trips[0][1]);
    if (!stations.length) continue;
    const fastestStation = stations[0];
    if (viewMode === "station") {
      const preferredLabel = stations.find((station) => station.id === preferredStationLabels[city.name]) ?? fastestStation;
      for (const station of stations) {
        const priority = featuredStations.indexOf(station.id);
        result.push({
          id:station.id, name:station.name, region:city.region, city:city.name,
          coords:station.coords, county:station.county, stations:[station], fastest:station.trips[0][2],
          priority:priority >= 0 ? priority - featuredStations.length :
            station === preferredLabel ? city.priority : 100 + station.trips[0][2]
        });
      }
    } else {
      result.push({
        ...city, id:city.name, stations, fastest:fastestStation.trips[0][2], coords:fastestStation.coords
      });
    }
  }
  const eligible = state.limit === "180-only" ? result.filter((item) => item.fastest > 120) : result;
  const byName = (a,b) => a.name.localeCompare(b.name, "zh-CN");
  const ascending = (a,b) => a.fastest - b.fastest || byName(a,b);
  if (state.sort === "name") return eligible.sort(byName);
  if (state.sort === "slow") return eligible.sort((a,b) => b.fastest - a.fastest || byName(a,b));
  return eligible.sort(ascending);
}

function update() {
  state.destinations = filteredDestinations();
  state.areas = state.view === "city" ? state.destinations : filteredDestinations("city");
  const visibleAreas = new Set(state.areas.map((area) => area.id));
  state.mapStations = state.view === "station"
    ? state.destinations
    : filteredDestinations("station").filter((station) => visibleAreas.has(station.city));
  const viewLabel = state.view === "station" ? "车站" : "地区";
  const label = state.date < 0 ? viewLabel : data.dates[state.date].slice(5).replace("-", " 月 ") + " 日 · " + viewLabel;
  byId("clear").hidden = !search.value;
  byId("result-count").textContent = state.destinations.length;
  byId("results-desc").textContent = label + " · 最快直达车程";
  if (!state.destinations.length) {
    list.innerHTML = '<div class="empty">没有符合条件的目的地<br><button type="button" id="reset-filters">清除筛选</button></div>';
    byId("reset-filters").addEventListener("click", resetFilters);
  } else {
    list.innerHTML = state.destinations.map((item) => {
      const subtitle = item.city
        ? stationRegion(item)
        : (item.name === "石家庄" ? "市内" : item.region) + " · " + item.stations[0].name +
          (item.stations.length > 1 ? "等 " + item.stations.length + " 站" : "");
      return '<button type="button" class="city-row ' + band(item.fastest) + '" data-destination="' + item.id +
        '"><i class="dot" aria-hidden="true"></i><span class="city-text"><b>' + item.name + '</b><small>' +
        subtitle + '</small></span><span class="duration">' + duration(item.fastest) +
        '</span><span class="chevron" aria-hidden="true">›</span></button>';
    }).join("");
  }
  list.scrollTop = 0;
  drawMap();
}

function resetFilters() {
  search.value = "";
  state.query = "";
  state.kind = false;
  state.limit = "180";
  state.date = -1;
  date.value = "-1";
  byId("g-only").setAttribute("aria-pressed", "false");
  document.querySelectorAll("[data-limit]").forEach((button) =>
    button.setAttribute("aria-pressed", String(button.dataset.limit === "180")));
  update();
}

function stationTable(station) {
  byId("station-summary").textContent = station.trips.length + " 条直达车次记录 · 最快 " + duration(station.trips[0][2]);
  byId("trip-rows").innerHTML = station.trips.map(([code,departure,elapsed,days]) => {
    const arrival = departure + elapsed;
    const operatingDays = data.dates.filter((_, index) => days & (1 << index)).map((day) => day.slice(5).replace("-", "/"));
    const dayCell = state.date < 0
      ? '<td class="train-days" title="' + operatingDays.join("、") + '">' + (operatingDays.length === data.dates.length ? "每日" : operatingDays.length + " 天") + '</td>'
      : "";
    const alternate = data.train_aliases[code];
    const numbers = code + (alternate ? '<small class="train-alias">/ ' + alternate + '</small>' : "");
    return '<tr><th scope="row">' + numbers + '</th><td>' + time(departure) + '</td><td>' +
      time(arrival) + (arrival >= 1440 ? " 次日" : "") + '</td><td>' + duration(elapsed) + '</td>' +
      dayCell + '</tr>';
  }).join("");
}

function openDestination(id) {
  const city = state.destinations.find((item) => item.id === id) ??
    state.areas.find((item) => item.id === id) ??
    state.mapStations.find((item) => item.id === id);
  if (!city) return;
  const detailLabel = city.city
    ? stationRegion(city)
    : city.region + " · " + city.stations.length + " 个到达站";
  byId("city-detail").innerHTML =
    '<form method="dialog"><button class="close" aria-label="关闭">×</button></form>' +
    '<h2 id="city-title">石家庄 → ' + city.name + '</h2>' +
    '<div class="route-summary"><b>最快 ' + duration(city.fastest) + '</b><span>' + detailLabel + '</span></div>' +
    (city.stations.length > 1 ? '<label class="station-select">到达站<select id="city-station">' + city.stations.map((station) =>
      '<option value="' + station.id + '">' + station.name + ' · ' + duration(station.trips[0][2]) + '</option>').join("") +
    '</select></label>' : '') + '<p id="station-summary"></p><div class="train-list" tabindex="0" aria-label="直达车次">' +
    '<table><thead><tr><th scope="col">车次</th><th scope="col">石家庄发</th><th scope="col">到站</th><th scope="col">车程</th>' +
    (state.date < 0 ? '<th scope="col">快照开行</th>' : '') +
    '</tr></thead><tbody id="trip-rows"></tbody></table></div>' +
    '<p>' + (state.date < 0 ? '选择快照内的乘车日期可查看当天车次。' : '乘车日期 ' + data.dates[state.date] + '。') + ' 实际开行以铁路 12306 为准。</p>' +
    '<a class="rail-link" href="https://kyfw.12306.cn/otn/leftTicket/init" target="_blank" rel="noopener noreferrer">前往铁路 12306 核对 ↗</a>';
  const stationSelect = byId("city-station");
  stationSelect?.addEventListener("change", () => {
    stationTable(city.stations.find((station) => station.id === stationSelect.value));
    dialog.querySelector(".train-list").scrollTop = 0;
  });
  stationTable(city.stations[0]);
  dialog.showModal();
}

function layoutScale() {
  const controlsPadding = camera.width < 480 ? 88 : 68;
  const heightScale = (camera.height - controlsPadding) / (10.1 * 1.26);
  return Math.min(camera.width / 9.1, heightScale) * camera.zoom;
}

function project([lon,lat]) {
  const scale = layoutScale();
  const center = camera.width < 480 ? 114.85 : 114.8;
  return [camera.width/2 + (lon - center)*scale + camera.x,
    camera.height/2 + (35.41 - lat)*scale*1.26 + camera.y];
}

function drawLine(points) {
  if (points.length < 2) return;
  ctx.beginPath();
  points.forEach((coords,index) => {
    const [x,y] = project(coords);
    if (index === 0) ctx.moveTo(x,y);
    else ctx.lineTo(x,y);
  });
  ctx.stroke();
}

function drawRailNetwork(projectedPaths) {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  for (const route of projectedPaths) {
    route.forEach(([x,y], index) => {
      if (index === 0) ctx.moveTo(x,y);
      else ctx.lineTo(x,y);
    });
  }
  ctx.strokeStyle = "rgba(5,29,28,.92)";
  ctx.lineWidth = 4.6;
  ctx.stroke();
  ctx.strokeStyle = "#a4e8d5";
  ctx.lineWidth = 2.1;
  ctx.stroke();
  ctx.restore();
}

function drawMap() {
  if (!camera.width || !camera.height) return;
  mapStage.classList.toggle("is-zoomed", camera.zoom > 1);
  const {width,height} = camera;
  const [west,south,east,north] = data.map.bounds;
  const [left,top] = project([west,north]);
  const [right,bottom] = project([east,south]);
  ctx.fillStyle = "#0c2426";
  ctx.fillRect(0,0,width,height);
  if (cover.complete && cover.naturalWidth) ctx.drawImage(cover,left,top,right-left,bottom-top);
  const shade = ctx.createLinearGradient(0,0,width,height);
  shade.addColorStop(0,"rgba(4,20,18,.28)");
  shade.addColorStop(.55,"rgba(7,28,21,.02)");
  shade.addColorStop(1,"rgba(4,20,18,.2)");
  ctx.fillStyle = shade;
  ctx.fillRect(0,0,width,height);
  if (top > 0 || bottom < height) {
    const feather = ctx.createLinearGradient(0,top,0,bottom);
    feather.addColorStop(0,"#0c2426");
    feather.addColorStop(.1,"#0c242600");
    feather.addColorStop(.9,"#0c242600");
    feather.addColorStop(1,"#0c2426");
    ctx.fillStyle = feather;
    ctx.fillRect(0,top,width,bottom-top);
  }
  ctx.strokeStyle = "rgba(177,232,210,.09)";
  ctx.lineWidth = .65;
  for (let lon=west; lon<=east; lon++) drawLine([[lon,south],[lon,north]]);
  for (let lat=south; lat<=north; lat++) drawLine([[west,lat],[east,lat]]);
  ctx.strokeStyle = "rgba(204,239,215,.22)";
  ctx.lineWidth = .73;
  data.map.borders.forEach(drawLine);
  drawReferenceCities();
  const projectedPaths = railPaths.map((route) => route.map(project));
  drawRailNetwork(projectedPaths);
  ctx.font = "600 12px sans-serif";
  ctx.fillStyle = "rgba(214,237,214,.52)";
  for (const [name,lon,lat] of [
    ["山 西", 110.5, 38.55], ["河 北",115.4,38.45], ["山 东",118.8,36.13],
    ["河 南",111.7,33.60], ["湖 北",111.35,31.16], ["渤 海",119.3,39.08],
    ["安 徽",117.25,31.9], ["陕 西",108.7,35.17]
  ]) {
    const [x,y] = project([lon,lat]);
    ctx.fillText(name,x,y);
  }
  drawMarkers(projectedPaths);
}

function makeMarker(item, x, y) {
  const isOrigin = item === originMarker;
  const marker = document.createElement("button");
  marker.type = "button";
  marker.className = "map-pin " + (isOrigin ? "origin-point" : band(item.fastest));
  marker.style.left = x + "px";
  marker.style.top = y + "px";
  if (!isOrigin) marker.dataset.destination = item.id;
  if (item.city) marker.classList.add("station-pin");
  const name = item.name === "石家庄" && !isOrigin ? "石家庄市内" : item.name;
  const targetStation = !isOrigin && !item.city ? " · " + item.stations[0].name + "站" : "";
  marker.title = isOrigin ? "回到起点全览 · 石家庄站" : name + targetStation + " · 最快 " + duration(item.fastest);
  marker.setAttribute("aria-label", marker.title);
  marker.innerHTML = '<i class="dot" aria-hidden="true"></i><span class="pin-caption">' +
    (isOrigin ? "石家庄站 · 起点" : name + "<em>" + item.fastest + "′</em>") + '</span>';
  return {marker, caption:marker.lastElementChild, x, y, isOrigin};
}

function mapDestinations() {
  if (camera.zoom >= stationLayerZoom || state.query.trim()) {
    const results = camera.zoom >= stationLayerZoom ? state.mapStations : state.destinations;
    return [...results].sort((a,b) => a.priority-b.priority);
  }
  const areas = state.areas.filter((item) => item.name !== "石家庄");
  const order = (item) => mainMapCities.includes(item.name)
    ? mainMapCities.indexOf(item.name) : mainMapCities.length + item.priority;
  areas.sort((a,b) => order(a)-order(b));
  if (camera.zoom > 1) return areas;
  return areas.slice(0, camera.width < 480 ? 13 : 17);
}

function boxesOverlap([left,top,right,bottom], [a,b,c,d]) {
  return left < c && right > a && top < d && bottom > b;
}

function railCrossesBox([a,b], [left,top,right,bottom]) {
  const [start,end] = a[0] <= b[0] ? [a,b] : [b,a];
  const lowX = Math.max(left,start[0]);
  const highX = Math.min(right,end[0]);
  if (lowX > highX) return false;
  if (start[0] === end[0]) return Math.max(start[1],end[1]) >= top && Math.min(start[1],end[1]) <= bottom;
  const slope = (end[1]-start[1])/(end[0]-start[0]);
  const lowY = start[1] + (lowX-start[0])*slope;
  const highY = start[1] + (highX-start[0])*slope;
  return Math.max(lowY,highY) >= top && Math.min(lowY,highY) <= bottom;
}

function labelPositions(x,y,labelWidth,labelHeight) {
  const positions = [];
  for (const gap of [12,23,36,52,69]) {
    const left = x-gap-labelWidth;
    const right = x+gap;
    const above = y-gap-labelHeight;
    const below = y+gap;
    const centerX = x-labelWidth/2;
    const centerY = y-labelHeight/2;
    positions.push(
      [right,centerY],[left,centerY],[centerX,above],[centerX,below],
      [right,above],[left,above],[right,below],[left,below]
    );
  }
  return positions;
}

function placeMapLabel(x,y,labelWidth,labelHeight,occupied,segments) {
  const {width,height} = camera;
  return labelPositions(x,y,labelWidth,labelHeight)
    .map(([left,top]) => [left-2,top-2,left+labelWidth+2,top+labelHeight+2])
    .find((box) => box[0] >= 3 && box[1] >= 3 && box[2] <= width-3 && box[3] <= height-3 &&
      !occupied.some((other) => boxesOverlap(box,other)) &&
      !segments.some((segment) => railCrossesBox(segment,box)));
}

function visibleReferenceCities() {
  const {width,height} = camera;
  return data.reference_cities.map((city) => {
    const [x,y] = project(city.coords);
    return {name:city.name,x,y};
  }).filter(({x,y}) => x >= 5 && x <= width-5 && y >= 5 && y <= height-5);
}

function drawMapLeader(x,y,[left,top,right,bottom]) {
  const targetX = Math.max(left+2,Math.min(x,right-2));
  const targetY = Math.max(top+2,Math.min(y,bottom-2));
  ctx.beginPath();
  ctx.moveTo(x,y);
  ctx.lineTo(targetX,targetY);
  ctx.stroke();
}

function drawReferenceCities() {
  ctx.save();
  ctx.globalAlpha = .5;
  ctx.fillStyle = "#c1cfca";
  ctx.font = camera.width < 480 ? "500 5px sans-serif" : "500 5.5px sans-serif";
  ctx.textBaseline = "middle";
  for (const {name,x,y} of visibleReferenceCities()) {
    ctx.beginPath();
    ctx.arc(x,y,3,0,Math.PI*2);
    ctx.fill();
    ctx.fillText(name,x+5,y);
  }
  ctx.restore();
}

function drawMarkers(projectedPaths) {
  const {width,height} = camera;
  const layerHint = byId("map-layer");
  const status = camera.zoom >= stationLayerZoom ? "车站层 · 放大看更多站名" : "城市层 · 放大看车站";
  if (layerHint.textContent !== status) layerHint.textContent = status;
  const stageBounds = mapStage.getBoundingClientRect();
  const controls = Array.from(mapStage.querySelectorAll(".map-title,.map-list-link,.map-legend,.zoom,.north,.map-credit"));
  const occupied = controls.map((element) => element.getBoundingClientRect())
    .filter((rect) => rect.width && rect.height)
    .map((rect) => [rect.left-stageBounds.left-4,rect.top-stageBounds.top-4,
      rect.right-stageBounds.left+4,rect.bottom-stageBounds.top+4]);

  const points = [];
  for (const item of [originMarker,...mapDestinations()]) {
    const [x,y] = project(item.coords);
    if (x >= 8 && x <= width-8 && y >= 8 && y <= height-8) points.push(makeMarker(item,x,y));
  }
  markers.replaceChildren(...points.map(({marker}) => marker));
  const labels = points.map((point) => ({
    ...point, labelWidth:point.caption.offsetWidth, labelHeight:point.caption.offsetHeight
  }));
  for (const {x,y,isOrigin} of points) {
    const gap = isOrigin ? 9 : 7;
    occupied.push([x-gap,y-gap,x+gap,y+gap]);
  }
  const segments = projectedPaths.flatMap((route) => route.slice(1).map((end,index) => [route[index],end]));
  ctx.save();
  ctx.lineWidth = .85;
  ctx.strokeStyle = "rgba(192,228,215,.73)";
  for (const {marker,caption,x,y,labelWidth,labelHeight} of labels) {
    // Reserve extra space around captions for their border and the railway stroke.
    const box = placeMapLabel(x,y,labelWidth,labelHeight,occupied,segments);
    if (!box) {
      caption.remove();
      marker.classList.add("simple");
      continue;
    }
    const [left,top] = box;
    caption.style.left = left+2-x + "px";
    caption.style.top = top+2-y + "px";
    drawMapLeader(x,y,box);
    occupied.push(box);
  }
  ctx.restore();
}

function resizeMap() {
  camera.width = mapStage.clientWidth;
  camera.height = mapStage.clientHeight;
  const scale = Math.min(window.devicePixelRatio || 1,2);
  canvas.width = Math.round(camera.width*scale);
  canvas.height = Math.round(camera.height*scale);
  ctx.setTransform(scale,0,0,scale,0,0);
  drawMap();
}

function zoomMap(multiplier, x=camera.width/2, y=camera.height/2) {
  const before = camera.zoom;
  camera.zoom = Math.max(1,Math.min(8,camera.zoom*multiplier));
  if (camera.zoom <= 1) {
    camera.x = 0;
    camera.y = 0;
    drawMap();
    return;
  }
  const ratio = camera.zoom / before;
  camera.x = (camera.x + camera.width/2 - x)*ratio - camera.width/2 + x;
  camera.y = (camera.y + camera.height/2 - y)*ratio - camera.height/2 + y;
  drawMap();
}

search.addEventListener("input", () => {
  state.query = search.value;
  camera.x = 0;
  camera.y = 0;
  camera.zoom = 1;
  update();
});
search.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing || !matchMedia("(max-width: 730px)").matches) return;
  search.blur();
  byId("results").scrollIntoView({block:"start"});
});
byId("clear").addEventListener("click", () => {
  search.value = "";
  state.query = "";
  update();
  search.focus();
});
date.addEventListener("change", () => {
  state.date = Number(date.value);
  update();
});
sort.addEventListener("change", () => {
  state.sort = sort.value;
  update();
});
view.addEventListener("change", () => {
  state.view = view.value;
  update();
});
for (const button of document.querySelectorAll("[data-limit]")) {
  button.addEventListener("click", () => {
    document.querySelector('[data-limit][aria-pressed="true"]').setAttribute("aria-pressed","false");
    button.setAttribute("aria-pressed","true");
    state.limit = button.dataset.limit;
    update();
  });
}
byId("g-only").addEventListener("click",(event) => {
  state.kind = !state.kind;
  event.currentTarget.setAttribute("aria-pressed",String(state.kind));
  update();
});
list.addEventListener("click",(event) => {
  const row = event.target.closest("[data-destination]");
  if (row) openDestination(row.dataset.destination);
});
markers.addEventListener("click",(event) => {
  const marker = event.target.closest(".map-pin");
  if (!marker) return;
  if (marker.classList.contains("origin-point")) {
    byId("map-reset").click();
    return;
  }
  openDestination(marker.dataset.destination);
});
byId("about").addEventListener("click",() => byId("about-dialog").showModal());
for (const pane of document.querySelectorAll("dialog")) {
  pane.addEventListener("click",(event) => {
    if (event.target === pane) pane.close();
  });
}
byId("zoom-in").addEventListener("click",() => {
  const match = state.query.trim() && state.destinations.length <= 5 && state.destinations[0];
  if (match) {
    const [x,y] = project(match.coords);
    zoomMap(1.28,x,y);
    return;
  }
  zoomMap(1.28);
});
byId("zoom-out").addEventListener("click",() => zoomMap(1/1.28));
byId("map-reset").addEventListener("click",() => {
  camera.x = 0;
  camera.y = 0;
  camera.zoom = 1;
  drawMap();
});
let drag;
mapStage.addEventListener("pointerdown",(event) => {
  if (event.target !== canvas || event.button !== 0) return;
  drag = {id:event.pointerId, x:event.clientX, y:event.clientY, ox:camera.x, oy:camera.y};
  canvas.setPointerCapture(event.pointerId);
  mapStage.classList.add("dragging");
});
mapStage.addEventListener("pointermove",(event) => {
  if (!drag || drag.id !== event.pointerId) return;
  const xLimit = camera.width * camera.zoom;
  const yLimit = camera.height * camera.zoom;
  camera.x = Math.max(-xLimit,Math.min(xLimit,drag.ox + event.clientX - drag.x));
  camera.y = Math.max(-yLimit,Math.min(yLimit,drag.oy + event.clientY - drag.y));
  drawMap();
});
for (const eventName of ["pointerup","pointercancel","lostpointercapture"]) {
  canvas.addEventListener(eventName,() => {
    drag = undefined;
    mapStage.classList.remove("dragging");
  });
}
mapStage.addEventListener("wheel",(event) => {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  const bounds = canvas.getBoundingClientRect();
  zoomMap(event.deltaY < 0 ? 1.14 : 1/1.14,event.clientX-bounds.left,event.clientY-bounds.top);
},{passive:false});

byId("city-count").textContent = data.cities.filter((city) => city.name !== "石家庄").length;
byId("station-count").textContent = Object.keys(cityStations).length;
byId("snapshot-date").textContent = data.snapshot;
byId("about-snapshot").textContent = "快照发布于 " + data.snapshot + "，覆盖 " + data.dates[0] + " 至 " +
  data.dates.at(-1) + " 的开行记录。";
byId("source-link").href = data.source;
data.dates.forEach((day,index) => {
  const option = new Option(day.slice(5).replace("-", " 月 ") + " 日",String(index));
  date.add(option);
});
cover.addEventListener("load",drawMap);
cover.src = data.map.image;
new ResizeObserver(resizeMap).observe(mapStage);
update();
