import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const targets = await (await fetch("http://127.0.0.1:" + process.env.RAIL_TEST_PORT + "/json/list")).json();
const tab = targets.find((target) => target.type === "page");
assert(tab, "Expected a Chrome page target");
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((resolve) => ws.addEventListener("open",resolve,{once:true}));
let id=0;
const calls = new Map();
const exceptions = [];
ws.addEventListener("message",({data}) => {
  const msg = JSON.parse(data);
  if (msg.method === "Runtime.exceptionThrown") exceptions.push(msg.params.exceptionDetails.text);
  calls.get(msg.id)?.(msg);
});
function send(method,params={}) {
  return new Promise((resolve,reject) => {
    const current = ++id;
    calls.set(current,(msg) => {
      calls.delete(current);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    });
    ws.send(JSON.stringify({id:current,method,params}));
  });
}
async function evaluate(expression) {
  const evaluation = await send("Runtime.evaluate",{expression,returnByValue:true});
  assert.equal(evaluation.exceptionDetails,undefined, JSON.stringify(evaluation));
  return evaluation.result.value;
}
async function waitFor(expression) {
  for (let retry=0;retry<40;retry++) {
    if (await evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve,80));
  }
  throw new Error("Timed out: "+expression);
}
async function screenshot(filename) {
  if (process.env.RAIL_CAPTURE !== "1") return;
  const image = await send("Page.captureScreenshot",{format:"png",captureBeyondViewport:false});
  await writeFile(filename,Buffer.from(image.data,"base64"));
}
await send("Page.enable");
await send("Runtime.enable");
const url = pathToFileURL(resolve("dist/shijiazhuang-rail.html")).href;
await send("Emulation.setDeviceMetricsOverride",{width:1440,height:920,deviceScaleFactor:1,mobile:false});
await send("Page.navigate",{url});
await waitFor('document.readyState === "complete" && document.querySelectorAll(".city-row").length === 105 && document.querySelectorAll(".map-pin").length >= 13');
assert.deepEqual(await evaluate('[byId("city-count").textContent, byId("station-count").textContent, document.documentElement.scrollWidth === document.documentElement.clientWidth]'),["43","105",true]);
const referenceCheck = `(() => {
  const rendered = new Map();
  const original = ctx.fillText;
  ctx.fillText = function(text,x,y) {
    rendered.set(text,{x,y,alpha:this.globalAlpha,font:this.font});
    return original.call(this,text,x,y);
  };
  drawMap();
  ctx.fillText = original;
  const visible = visibleReferenceCities();
  return visible.length > 5 && visible.every(city => {
    const label = rendered.get(city.name);
    const size = camera.width < 480 ? "5px" : "5.5px";
    return label?.x === city.x+5 && label.y === city.y && label.alpha === .5 && label.font.includes(size);
  }) &&
    state.destinations.length === 105 && document.querySelectorAll(".city-row").length === 105 &&
    !visible.some(city=>[...document.querySelectorAll(".map-pin")].some(pin=>pin.title.includes(city.name)));
})()`;
assert(await evaluate(referenceCheck));
assert(await evaluate(`(() => {
  const valid = ["山西","内蒙古","辽宁","山东","河南"];
  const referenced = data.reference_cities;
  const eligible = new Set(data.cities.map(city=>city.region + city.name));
  return referenced.length === 36 && referenced.every(city=>valid.includes(city.region) &&
    (city.fastest === null || city.fastest > 180) && !eligible.has(city.region + city.name)) &&
    referenced.find(city=>city.name === "晋城").fastest === 185 &&
    referenced.find(city=>city.name === "菏泽").fastest === null;
})()`));
const grayClick = await evaluate(`(() => {
  const city = visibleReferenceCities().find(item=>item.name === "临沂");
  const rect = canvas.getBoundingClientRect();
  return {x: city.x+rect.left,y: city.y+rect.top};
})()`);
await send("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,...grayClick});
await send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,...grayClick});
assert(await evaluate("!dialog.open"));
await screenshot("ui/desktop.png");
const overviewValidity = `(() => {
  const pins = [...document.querySelectorAll(".map-pin[data-destination]")];
  return pins.length >= 8 && pins.length <= 17 &&
    pins.every(pin => mainMapCities.includes(pin.dataset.destination)) &&
    !document.querySelector(".map-callout") &&
    camera.height < 700;
})()`;
assert(await evaluate(overviewValidity));
assert(await evaluate('document.querySelector(".map-pin[data-destination=北京] .pin-caption") !== null'));
await evaluate('document.querySelector(".map-pin[data-destination=北京]").click()');
assert(await evaluate('dialog.open && byId("city-station").options.length >= 4'));
await evaluate('dialog.close()');
const startingPins = await evaluate('document.querySelectorAll(".map-pin").length');
await evaluate('byId("zoom-in").click()');
assert((await evaluate('document.querySelectorAll(".map-pin").length')) > startingPins);
await evaluate('byId("zoom-in").click()');
assert(await evaluate('document.querySelectorAll(".map-pin.station-pin").length > 10'));
await screenshot("ui/desktop-zoom.png");
await evaluate('byId("map-reset").click()');
assert(await evaluate(overviewValidity));

const stations = [["DOP","定州东",23],["FWP","白洋淀",46],["PDV","平遥古城",139]];
for (const [code,name,minutes] of stations) {
  assert.deepEqual(await evaluate(`state.destinations.filter(item=>item.id === "${code}").map(item=>[item.name,item.fastest])`), [[name,minutes]]);
}
for (const [code,name] of stations) {
  const query = name === "定州东" ? "定州" : name;
  await evaluate(`search.value=${JSON.stringify(query)};search.dispatchEvent(new Event("input"))`);
  assert.deepEqual(await evaluate('state.destinations.map(item=>item.id)'),[code]);
  assert(await evaluate(`document.querySelector(".map-pin[data-destination=${code}] .pin-caption") !== null`));
}
await evaluate('search.value="白洋淀";search.dispatchEvent(new Event("input"));document.querySelector(".map-pin[data-destination=FWP]").click()');
assert(await evaluate('dialog.open && byId("city-title").textContent.includes("白洋淀")'));
await evaluate('dialog.close(); byId("clear").click();view.value="city";view.dispatchEvent(new Event("change"))');
assert.equal(await evaluate("state.destinations.length"),44);
assert.deepEqual(await evaluate('state.destinations.find(item=>item.id==="雄安新区").stations.map(s=>s.name)'),["白洋淀","白沟"]);
assert(await evaluate('state.destinations.some(item=>item.id==="定州") && state.destinations.some(item=>item.id==="辛集")'));
assert(await evaluate('state.destinations.find(item=>item.id==="廊坊").stations.some(s=>s.id==="IWP") && !state.destinations.find(item=>item.id==="北京").stations.some(s=>s.id==="IWP")'));
assert(await evaluate('state.destinations.find((city) => city.name === "武汉").fastest === 172'));
await evaluate('search.value="北京西"; search.dispatchEvent(new Event("input"))');
assert.deepEqual(await evaluate('state.destinations.map(city => [city.name,city.stations.length,city.fastest])'),[["北京",1,60]]);
await evaluate('document.querySelector(".city-row").click()');
assert(await evaluate('dialog.open && byId("city-title").textContent.includes("北京") && document.querySelectorAll("#trip-rows tr").length > 25'));
await evaluate('dialog.close(); byId("clear").click(); Array.from(document.querySelectorAll("[data-limit]")).find(b=>b.dataset.limit==="60").click()');
assert(await evaluate('state.destinations.length > 4 && state.destinations.every((city) => city.fastest <= 60)'));
await evaluate('Array.from(document.querySelectorAll("[data-limit]")).find(b=>b.dataset.limit==="180-only").click(); byId("g-only").click()');
assert(await evaluate('state.destinations.length > 8 && state.destinations.every((city) => city.fastest > 120 && city.stations.every((station) => station.trips.every((trip) => trip[0].startsWith("G"))))'));
await evaluate('date.value="2";date.dispatchEvent(new Event("change"))');
assert(await evaluate('state.destinations.length > 8 && state.destinations.every((city) => city.stations.every((station) => station.trips.every((trip) => trip[3] & 4)))'));
await evaluate('resetFilters();search.value="g309";search.dispatchEvent(new Event("input"))');
assert(await evaluate('state.destinations.some(city=> city.name === "武汉") && state.destinations.every((city)=>city.stations.every((station)=>station.trips.every((trip)=>trip[0] === "G309")))'));
await evaluate('search.value="不存在";search.dispatchEvent(new Event("input"));byId("reset-filters").click()');
assert.equal(await evaluate('state.destinations.length'),44);
await evaluate('byId("zoom-in").click()');
assert(await evaluate('camera.zoom > 1'));
await evaluate('byId("map-reset").click();byId("about").click()');
assert(await evaluate('byId("about-dialog").open && byId("source-link").href.includes("gtfs-20261219")'));
await evaluate('byId("about-dialog").close(); scrollTo(0,0)');
await send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
await waitFor("camera.width === 360");
assert(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"));
await evaluate('view.value="station";view.dispatchEvent(new Event("change"))');
assert(await evaluate(overviewValidity));
await evaluate('byId("zoom-out").click()');
assert(await evaluate(overviewValidity));
assert(await evaluate(referenceCheck));
await screenshot("ui/mobile.png");
assert(await evaluate('byId("map-layer").textContent.includes("城市层") && !document.querySelector(".map-pin[data-destination=SUP]")'));
await evaluate('byId("zoom-in").click()');
assert(await evaluate('byId("map-layer").textContent.includes("车站层") && document.querySelector(".map-pin[data-destination=SUP] .pin-caption")?.textContent === "胜芳84′"'));
await evaluate('document.querySelector(".map-pin[data-destination=SUP] .pin-caption").click()');
assert(await evaluate('dialog.open && byId("city-title").textContent.includes("胜芳")'));
await evaluate('dialog.close(); view.value="city"; view.dispatchEvent(new Event("change")); document.querySelector(".map-pin[data-destination=SUP] .pin-caption").click()');
assert(await evaluate('dialog.open && byId("city-title").textContent.includes("胜芳")'));
await evaluate('dialog.close(); view.value="station"; view.dispatchEvent(new Event("change"))');
assert(await evaluate('document.querySelector(".map-pin[data-destination=FOP] .pin-caption")?.textContent === "霸州西65′"'));
assert(await evaluate(`(() => {
  const rect = mapStage.getBoundingClientRect();
  const labels = [...document.querySelectorAll(".pin-caption")].map((label) => {
    const box = label.getBoundingClientRect();
    return [box.left-rect.left,box.top-rect.top,box.right-rect.left,box.bottom-rect.top];
  });
  const routes = railPaths.map((route) => route.map(project));
  const segments = routes.flatMap((route) => route.slice(1).map((point,index) => [route[index],point]));
  const pins = [...document.querySelectorAll(".map-pin")].map((pin) => {
    const x=parseFloat(pin.style.left);
    const y=parseFloat(pin.style.top);
    return [x-4,y-4,x+4,y+4];
  });
  return labels.every((box,index) => !labels.slice(index+1).some(other=>boxesOverlap(box,other)) &&
    !pins.some(pin=>boxesOverlap(box,pin)) && !segments.some(segment=>railCrossesBox(segment,box)));
})()`));
assert(await evaluate(referenceCheck));
await screenshot("ui/mobile-station-layer.png");
await evaluate('byId("zoom-in").click()');
assert(await evaluate('document.querySelectorAll(".map-pin.station-pin .pin-caption").length > 8'));
await screenshot("ui/mobile-zoom.png");
await evaluate('byId("map-reset").click()');
await evaluate('search.value="平遥县";search.dispatchEvent(new Event("input"))');
assert.deepEqual(await evaluate('state.destinations.map(item=>item.id)'),["PDV"]);
await evaluate('byId("clear").click();view.value="city";view.dispatchEvent(new Event("change"));openDestination("武汉")');
assert(await evaluate('dialog.open && byId("city-station").options.length === 2'));
await evaluate('byId("city-station").value = "HKN"; byId("city-station").dispatchEvent(new Event("change"))');
assert(await evaluate('byId("trip-rows").textContent.includes("G343")'));
await screenshot("ui/mobile-detail.png");
const audit = await evaluate(`(() => {
  const initial = {...state};
  let checked = 0;
  for (const view of ["station","city"]) {
    for (const limit of ["60","120","180","180-only"]) {
      for (const kind of [false,true]) {
        for (let date=-1;date<data.dates.length;date++) {
          Object.assign(state,{query:"",view,limit,kind,date});
          for (const item of filteredDestinations()) {
            const best = item.stations[0];
            const times = item.stations.flatMap(station => station.trips.map(trip => trip[2]));
            if (item.coords !== best.coords || item.fastest !== Math.min(...times) || item.fastest !== best.trips[0][2]) {
              return {checked, error:item.name};
            }
            checked++;
          }
        }
      }
    }
  }
  Object.assign(state,initial);
  return {checked};
})()`);
assert.equal(audit.error,undefined);
assert(audit.checked > 4000);
await evaluate('dialog.close(); byId("map-reset").click()');
for (const [area,station] of [["廊坊","霸州西"],["长治","武乡"],["临汾","霍州东"],["平顶山","郏县"],["周口","扶沟南"],["潍坊","青州市北"]]) {
  const check = await evaluate(`(() => {
    search.value = "${area}";
    search.dispatchEvent(new Event("input"));
    const result = state.destinations.find(item=>item.name === "${area}");
    const pin = [...document.querySelectorAll(".map-pin")].find(pin => pin.dataset.destination === result.id);
    openDestination(result.id);
    const selected = byId("city-station").selectedOptions[0].textContent;
    dialog.close();
    return [pin.title, selected, [parseFloat(pin.style.left),parseFloat(pin.style.top)], project(result.stations[0].coords)];
  })()`);
  assert(check[0].includes(station) && check[1].startsWith(station));
  assert(check[2].every((value,i)=>Math.abs(value-check[3][i])<0.01));
}
await evaluate('resetFilters(); view.value="station";view.dispatchEvent(new Event("change"))');
for (const [alias,canonical,id] of [["G2093","G2096","IHP"],["D1667","D1670","YSK"],["G3387","G3386","TMK"],["G1951","G1954","ZKF"],["D1153","D1152","DMV"]]) {
  assert(await evaluate(`(() => {
    search.value="${alias}";
    search.dispatchEvent(new Event("input"));
    const item = state.destinations.find(item=>item.id === "${id}");
    if (!item || !item.stations[0].trips.every(trip=>trip[0] === "${canonical}")) return false;
    openDestination(item.id);
    const row = document.querySelector("#trip-rows tr");
    const correct = row.textContent.includes("${alias}") && row.textContent.includes("${canonical}");
    dialog.close();
    return correct;
  })()`));
}
await evaluate('search.value="G659";search.dispatchEvent(new Event("input"))');
assert.deepEqual(await evaluate('state.destinations.map(item=>[item.name,item.fastest])'),[["邯郸东",39],["新乡东",95],["郑州东",118],["巩义南",148],["渑池南",179]]);
await evaluate('date.value="0";date.dispatchEvent(new Event("change"))');
assert.equal(await evaluate("state.destinations.length"),5);
await evaluate('date.value="8";date.dispatchEvent(new Event("change"));openDestination("GYF")');
assert(await evaluate('byId("trip-rows").textContent.includes("17:41") && byId("trip-rows").textContent.includes("20:09")'));
await evaluate('dialog.close(); resetFilters(); byId("map-reset").click()');
await send("Emulation.setDeviceMetricsOverride",{width:320,height:640,deviceScaleFactor:1,mobile:true});
await waitFor("camera.width === 290");
assert(await evaluate(overviewValidity));
const overviewScale = await evaluate("layoutScale()");
await evaluate('byId("zoom-in").click()');
assert((await evaluate("layoutScale()")) > overviewScale);
await evaluate('byId("zoom-out").click()');
assert(await evaluate(overviewValidity));
await evaluate('search.value="平遥古城";search.dispatchEvent(new Event("input")); const caption = document.querySelector(".map-pin[data-destination=PDV] .pin-caption"); caption.scrollIntoView({block:"center"});');
const hit = await evaluate(`(() => {
  const box = caption.getBoundingClientRect();
  const x = (box.left + box.right) / 2;
  const y = (box.top + box.bottom) / 2;
  return {x,y, hit:document.elementFromPoint(x,y) === caption};
})()`);
assert(hit.hit);
await send("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,x:hit.x,y:hit.y});
await send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,x:hit.x,y:hit.y});
assert(await evaluate('dialog.open && byId("city-title").textContent.includes("平遥古城")'));
await evaluate('dialog.close(); search.value="霸州";search.dispatchEvent(new Event("input"))');
assert.deepEqual(await evaluate('state.destinations.map(item=>[item.name,item.fastest])'),[["霸州西",65],["胜芳",84]]);
await evaluate('for (let i=0;i<10;i++) byId("zoom-in").click()');
assert.equal(await evaluate("camera.zoom"),8);
assert(await evaluate('document.querySelector(".map-pin[data-destination=FOP] .pin-caption")?.textContent === "霸州西65′"'));

assert.deepEqual(exceptions,[]);
console.log(audit.checked,"destination results verified across dates and filters");
console.log("Desktop and mobile passed. Verified offline load, city/station/train search, time filters, G-only, dated schedules, dialog and station selection, zoom and data source.");
ws.close();
