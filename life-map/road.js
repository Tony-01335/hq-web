// 查每段「陸路」的道路距離和路線，寫回 journey.json（roadKm / roadPath / roadKey）
// roadPath 是簡化過的 [經度,緯度] 點列，紅線會沿著它走
// 用法：node road.js [journey.json]
// 用 OSRM 公開路線服務（開車路線）。查不到的（例如跨海）保留直線 ×1.3 估計。
const fs = require('fs');
const path = require('path');
const { resolve, roadKey } = require('./places.js');

const file = process.argv[2] || path.join(__dirname, 'journey.json');
const data = JSON.parse(fs.readFileSync(file, 'utf8'));

// Douglas-Peucker 簡化（容差單位：度，0.002 度約 200 公尺）
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [i, j] = st.pop(); const [ax, ay] = pts[i], [bx, by] = pts[j];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1e-12;
    let m = -1, md = 0;
    for (let k = i + 1; k < j; k++) { const d = Math.abs(dy * pts[k][0] - dx * pts[k][1] + bx * ay - by * ax) / L; if (d > md) { md = d; m = k; } }
    if (md > tol) { keep[m] = 1; st.push([i, m], [m, j]); }
  }
  return pts.filter((_, k) => keep[k]).map(([x, y]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4]);
}

async function road(a, b) {
  const u = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(u);
      const j = await r.json();
      if (j.code === 'Ok' && j.routes?.[0]) return { km: j.routes[0].distance / 1000, path: simplify(j.routes[0].geometry.coordinates, 0.002) };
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
    if (b.mode === 'fly') { delete b.roadKm; delete b.roadKey; delete b.roadPath; continue; }
    const key = roadKey(a, b);
    if (b.roadKm != null && b.roadPath && b.roadKey === key) { console.log(`${key}　已有 ${b.roadKm} 公里`); continue; }
    const ga = resolve(a), gb = resolve(b);
    if (!ga || !gb) { console.log(`${key}　找不到地點，略過`); continue; }
    const r = await road(ga, gb);
    if (r == null) { delete b.roadKm; delete b.roadKey; delete b.roadPath; console.log(`${key}　查不到道路，用估計值`); continue; }
    b.roadKm = Math.round(r.km * 10) / 10;
    b.roadPath = r.path;
    b.roadKey = key;
    console.log(`${key}　道路 ${b.roadKm} 公里，路線 ${r.path.length} 點`);
    await new Promise(r => setTimeout(r, 1100)); // 公開服務請慢慢查
  }
  // roadPath 一段寫成一行，檔案比較好讀
  fs.writeFileSync(file, JSON.stringify(data, null, 2).replace(/"roadPath": \[[\s\S]*?\n      \]/g, m => '"roadPath": ' + JSON.stringify(JSON.parse(m.slice(12)))) + '\n');
})();
