// 產生 world-places.json：全世界的國家、省／州、城市、島嶼與地理區域的中文名（統一轉繁體）
// 資料：Natural Earth v5.1.2（公眾領域）
//   ne_50m_admin_0_countries、ne_10m_admin_1_label_points_details、ne_10m_populated_places、
//   ne_10m_geography_regions_polys、ne_10m_geography_regions_points
// 用法：NODE_PATH=…/node_modules node build-places.js <放 geojson 的資料夾>
//   需要的套件：opencc-js d3-geo
const fs = require('fs');
const path = require('path');
const OpenCC = require('opencc-js');
const geo = require('d3-geo');

const dir = process.argv[2];
const rd = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).features;
const s2t = OpenCC.Converter({ from: 'cn', to: 'tw' });
const t2t = OpenCC.Converter({ from: 'hk', to: 'tw' });

const seen = new Set();
const rows = []; // [緯度, 經度, "名稱1/名稱2"]
function add(names, lon, lat) {
  const out = new Set();
  for (let n of names) {
    if (!n || typeof n !== 'string') continue;
    n = n.trim().replace(/\s+/g, '');
    if (!/[一-鿿]/.test(n)) continue;
    // 只留繁體（簡體轉繁體），檔案比較小
    for (const v of [t2t(s2t(n))]) {
      out.add(v);
      const sh = v.replace(/(省|州|市|區|縣|郡|自治區|特別行政區)$/, '');
      if (sh.length >= 2 && sh !== v) out.add(sh);
    }
  }
  const fresh = [...out].filter(n => !seen.has(n) && !n.includes('/'));
  if (!fresh.length) return;
  fresh.forEach(n => seen.add(n));
  rows.push([Math.round(lat * 1e4) / 1e4, Math.round(lon * 1e4) / 1e4, fresh.join('/')]);
}

// 依重要性：國家 → 大城市 → 省／州 → 其他城市 → 島嶼與地理區域（同名先到先得）
const countries = rd('ne_50m_admin_0_countries.geojson');
for (const f of countries) { const p = f.properties; add([p.NAME_ZH, p.NAME_ZHT], p.LABEL_X, p.LABEL_Y); }
const places = rd('ne_10m_populated_places.geojson').sort((a, b) => a.properties.SCALERANK - b.properties.SCALERANK || b.properties.POP_MAX - a.properties.POP_MAX);
const big = places.filter(f => f.properties.SCALERANK <= 3), small = places.filter(f => f.properties.SCALERANK > 3);
for (const f of big) { const p = f.properties; add([p.NAME_ZH, p.NAME_ZHT], p.LONGITUDE, p.LATITUDE); }
for (const f of rd('ne_10m_admin_1_label_points_details.geojson')) { const p = f.properties; const [x, y] = f.geometry.coordinates; add([p.name_zht, p.name_zh], x, y); }
for (const f of small) { const p = f.properties; add([p.NAME_ZH, p.NAME_ZHT], p.LONGITUDE, p.LATITUDE); }
for (const f of rd('ne_10m_geography_regions_polys.geojson')) { const p = f.properties; const [x, y] = geo.geoCentroid(f); add([p.NAME_ZHT, p.NAME_ZH], x, y); }
for (const f of rd('ne_10m_geography_regions_points.geojson')) { const p = f.properties; const [x, y] = f.geometry.coordinates; add([p.name_zht, p.name_zh], x, y); }

const out = path.join(__dirname, 'world-places.json');
fs.writeFileSync(out, '[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
console.log(`${rows.length} 個地點、${seen.size} 個名稱，${(fs.statSync(out).size / 1024) | 0} KB`);
