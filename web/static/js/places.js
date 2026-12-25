// Where a region code is on the map, for nodes without a location in
// server.yml: [latitude, longitude]. Codes are what people write in
// `region`: a country (HK, JP), or a country and a city or state (US-LA).
// Large countries get their middle: a node there is better given a location.

const PLACES = {
  AE: [25.2, 55.3], AR: [-34.6, -58.4], AT: [48.2, 16.4], AU: [-33.9, 151.2], BE: [50.8, 4.4], BG: [42.7, 23.3],
  BR: [-23.5, -46.6], CA: [43.7, -79.4], CH: [47.4, 8.5], CL: [-33.4, -70.7], CN: [35, 105], CO: [4.7, -74.1],
  CZ: [50.1, 14.4], DE: [50.1, 8.7], DK: [55.7, 12.6], EE: [59.4, 24.8], EG: [30, 31.2], ES: [40.4, -3.7],
  FI: [60.2, 24.9], FR: [48.9, 2.4], GB: [51.5, -0.1], GR: [38, 23.7], HK: [22.3, 114.2], HU: [47.5, 19],
  ID: [-6.2, 106.8], IE: [53.3, -6.3], IL: [32.1, 34.8], IN: [19.1, 72.9], IS: [64.1, -21.9], IT: [45.5, 9.2],
  JP: [35.7, 139.7], KE: [-1.3, 36.8], KH: [11.6, 104.9], KR: [37.6, 127], KZ: [43.2, 76.9], LT: [54.7, 25.3],
  LU: [49.6, 6.1], LV: [56.9, 24.1], MD: [47, 28.9], MO: [22.2, 113.5], MX: [19.4, -99.1], MY: [3.1, 101.7],
  NG: [6.5, 3.4], NL: [52.4, 4.9], NO: [59.9, 10.8], NZ: [-36.8, 174.8], PE: [-12, -77], PH: [14.6, 121],
  PK: [24.9, 67], PL: [52.2, 21], PT: [38.7, -9.1], RO: [44.4, 26.1], RS: [44.8, 20.5], RU: [55.8, 37.6],
  SA: [24.7, 46.7], SE: [59.3, 18.1], SG: [1.35, 103.8], SK: [48.1, 17.1], TH: [13.8, 100.5], TR: [41, 29],
  TW: [25, 121.5], UA: [50.5, 30.5], UK: [51.5, -0.1], US: [39, -98], VN: [10.8, 106.7], ZA: [-26.2, 28],
  'CN-BJ': [39.9, 116.4], 'CN-SH': [31.2, 121.5], 'CN-GZ': [23.1, 113.3], 'CN-SZ': [22.5, 114.1], 'CN-CD': [30.6, 104.1],
  'JP-TYO': [35.7, 139.7], 'JP-OSA': [34.7, 135.5],
  'US-LA': [34.05, -118.2], 'US-LAX': [34.05, -118.2], 'US-SJ': [37.3, -121.9], 'US-SJC': [37.3, -121.9],
  'US-CA': [36.8, -119.8], 'US-SF': [37.8, -122.4], 'US-SEA': [47.6, -122.3], 'US-WA': [47.6, -122.3],
  'US-NY': [40.7, -74], 'US-NYC': [40.7, -74], 'US-NJ': [40.7, -74.2], 'US-CHI': [41.9, -87.6], 'US-IL': [41.9, -87.6],
  'US-DAL': [32.8, -96.8], 'US-TX': [32.8, -96.8], 'US-MIA': [25.8, -80.2], 'US-FL': [25.8, -80.2],
  'US-ATL': [33.7, -84.4], 'US-VA': [39, -77.5], 'US-PHX': [33.4, -112.1], 'US-LV': [36.2, -115.1], 'US-DEN': [39.7, -105],
};

// placeOf is a node's position, or null when nothing says where it is.
export function placeOf(node) {
  if (node.location) return node.location;
  const r = node.region || '';
  return PLACES[r] || PLACES[r.split('-')[0]] || null;
}

// Names for the codes above that say more than a country.
const CITIES = {
  'CN-BJ': '北京', 'CN-SH': '上海', 'CN-GZ': '广州', 'CN-SZ': '深圳', 'CN-CD': '成都', 'JP-TYO': '东京', 'JP-OSA': '大阪',
  'US-LA': '洛杉矶', 'US-LAX': '洛杉矶', 'US-SJ': '圣何塞', 'US-SJC': '圣何塞', 'US-CA': '加州', 'US-SF': '旧金山', 'US-SEA': '西雅图', 'US-WA': '西雅图',
  'US-NY': '纽约', 'US-NYC': '纽约', 'US-NJ': '新泽西', 'US-CHI': '芝加哥', 'US-IL': '芝加哥', 'US-DAL': '达拉斯', 'US-TX': '达拉斯', 'US-MIA': '迈阿密',
  'US-FL': '迈阿密', 'US-ATL': '亚特兰大', 'US-VA': '弗吉尼亚', 'US-PHX': '凤凰城', 'US-LV': '拉斯维加斯', 'US-DEN': '丹佛',
};

// placeName is what people call a region code; a code it doesn't know stays
// as written.
export function placeName(region) {
  if (CITIES[region]) return CITIES[region];
  if (!PLACES[region]) return region;
  try { return new Intl.DisplayNames('zh-CN', { type: 'region', style: 'short' }).of(region); } catch { return region; }
}
