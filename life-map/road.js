// 查每段「陸路」的道路距離，寫回 journey.json（roadKm / roadKey）
// 用法：node road.js [journey.json]
// 用 OSRM 公開路線服務（開車路線）。查不到的（例如跨海）保留直線 ×1.3 估計。
const fs = require('fs');
const path = require('path');
const { resolve, roadKey } = require('./places.js');

const file = process.argv[2] || path.join(__dirname, 'journey.json');
const data = JSON.parse(fs.readFileSync(file, 'utf8'));

async function road(a, b) {
  const u = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(u);
      const j = await r.json();
      if (j.code === 'Ok' && j.routes?.[0]) return j.routes[0].distance / 1000;
      return null; // 沒有道路可到（例如跨海）
    } catch (e) {
      await new Promise(r => setTimeout(r, 1500 * (i + 1)));
    }
  }
  return null;
}

(async () => {
  const s = data.stops;
  for (let i = 1; i < s.length; i++) {
    const a = s[i - 1], b = s[i];
    if (b.mode === 'fly') { delete b.roadKm; delete b.roadKey; continue; }
    const key = roadKey(a, b);
    if (b.roadKm != null && b.roadKey === key) { console.log(`${key}　已有 ${b.roadKm} 公里`); continue; }
    const ga = resolve(a), gb = resolve(b);
    if (!ga || !gb) { console.log(`${key}　找不到地點，略過`); continue; }
    const km = await road(ga, gb);
    if (km == null) { delete b.roadKm; delete b.roadKey; console.log(`${key}　查不到道路，用估計值`); continue; }
    b.roadKm = Math.round(km * 10) / 10;
    b.roadKey = key;
    console.log(`${key}　道路 ${b.roadKm} 公里`);
    await new Promise(r => setTimeout(r, 1100)); // 公開服務請慢慢查
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
})();
