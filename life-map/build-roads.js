// 建台灣道路路網（roadnet.json）＋鄉鎮地名表（寫進 places.js 的 TOWNS 區塊）
// 做法：取各鄉鎮市區中心當「節點」，相鄰節點之間用 OSRM 查開車路線，存成簡化後的路線。
// 網頁在手機上沒辦法連網查路，就在這張路網上自己找最短路，讓紅線沿道路走。
// 用法：NODE_PATH=…/node_modules node build-roads.js <towns-10t.json>
//   需要的套件：topojson-client d3-geo d3-delaunay（taiwan-atlas 的 towns-10t.json）
const fs = require('fs');
const path = require('path');
const tj = require('topojson-client');
const geo = require('d3-geo');
const { Delaunay } = require('d3-delaunay');

const townsFile = process.argv[2];
const OUT = path.join(__dirname, 'roadnet.json');
const CACHE = path.join(__dirname, '.roadnet-cache.json');

const R = 6371, rad = Math.PI / 180;
const hav = (a, b) => { const dl = (b[1] - a[1]) * rad, dn = (b[0] - a[0]) * rad; const h = Math.sin(dl / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dn / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };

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

async function route(a, b) {
  const u = `https://router.project-osrm.org/route/v1/driving/${a[0]},${a[1]};${b[0]},${b[1]}?overview=full&geometries=geojson`;
  for (let i = 0; i < 4; i++) {
    try {
      const j = await (await fetch(u)).json();
      if (j.code === 'Ok' && j.routes?.[0]) return { km: j.routes[0].distance / 1000, path: simplify(j.routes[0].geometry.coordinates, 0.0025) };
      return null;
    } catch { await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
  }
  return null;
}

(async () => {
  const t = JSON.parse(fs.readFileSync(townsFile, 'utf8'));
  const feats = tj.feature(t, t.objects.towns).features;
  // 鄉鎮地名（含離島），給地點輸入用
  const towns = feats.map(f => { const c = geo.geoCentroid(f); return [f.properties.COUNTYNAME, f.properties.TOWNNAME, +c[1].toFixed(4), +c[0].toFixed(4)]; });
  // 路網節點：本島鄉鎮中心，彼此至少相隔 9 公里（縣市政府所在地優先）
  const seats = ['中正區', '板橋區', '桃園區', '東區', '竹北市', '苗栗市', '西屯區', '彰化市', '南投市', '斗六市', '太保市', '安平區', '苓雅區', '屏東市', '宜蘭市', '花蓮市', '台東市', '仁愛區'];
  const main = towns.filter(x => x[3] > 119.95 && x[3] < 122.1 && x[2] > 21.85 && x[2] < 25.35 && !['澎湖縣', '金門縣', '連江縣'].includes(x[0]))
    .filter(x => !(x[1] === '綠島鄉' || x[1] === '蘭嶼鄉' || x[1] === '琉球鄉'));
  main.sort((a, b) => (seats.includes(b[1]) - seats.includes(a[1])));
  const nodes = [];
  for (const x of main) { const p = [x[3], x[2]]; if (nodes.every(n => hav(n, p) > 9)) nodes.push(p); }
  // 相鄰節點：Delaunay 三角網的邊，太長的不要
  const dl = Delaunay.from(nodes);
  const pairs = new Set();
  for (let i = 0; i < nodes.length; i++) for (const j of dl.neighbors(i)) if (i < j && hav(nodes[i], nodes[j]) < 70) pairs.add(i + ',' + j);
  console.log(`節點 ${nodes.length}，要查 ${pairs.size} 段`);
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch {}
  const edges = []; let n = 0;
  for (const k of pairs) {
    const [i, j] = k.split(',').map(Number); const ck = nodes[i].join() + ';' + nodes[j].join();
    let r = cache[ck];
    if (r === undefined) { r = await route(nodes[i], nodes[j]); cache[ck] = r; await new Promise(s => setTimeout(s, 900)); if (++n % 20 === 0) { fs.writeFileSync(CACHE, JSON.stringify(cache)); console.log(`已查 ${n}`); } }
    // 繞太遠的（例如要翻山繞一大圈）不當成相鄰
    if (r && r.km < hav(nodes[i], nodes[j]) * 2.6) edges.push([i, j, Math.round(r.km * 10) / 10, r.path]);
  }
  fs.writeFileSync(CACHE, JSON.stringify(cache));
  fs.writeFileSync(OUT, JSON.stringify({ note: '台灣主要道路路網（OSRM / OpenStreetMap 資料，ODbL）', nodes, edges }));
  // 地名表寫進 places.js
  const pf = path.join(__dirname, 'places.js');
  const block = 'const TOWNS=`' + towns.map(x => x.join(',')).join('|') + '`;';
  const src = fs.readFileSync(pf, 'utf8').replace(/\/\/ TOWNS-BEGIN[\s\S]*?\/\/ TOWNS-END/, `// TOWNS-BEGIN（build-roads.js 產生）\n${block}\n// TOWNS-END`);
  fs.writeFileSync(pf, src);
  console.log(`完成：${edges.length} 段，${(fs.statSync(OUT).size / 1024) | 0} KB`);
})();
