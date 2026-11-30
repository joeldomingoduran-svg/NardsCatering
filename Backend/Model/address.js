// Offline check that an event venue is a plausible address inside the Philippines.
const PH_PLACES = `
abra|agusan del norte|agusan del sur|aklan|albay|antique|apayao|aurora|basilan|bataan|batanes|batangas|benguet|biliran|bohol|bukidnon|bulacan|cagayan|camarines norte|camarines sur|camiguin|capiz|catanduanes|cavite|cebu|cotabato|davao de oro|davao del norte|davao del sur|davao occidental|davao oriental|dinagat islands|eastern samar|guimaras|ifugao|ilocos norte|ilocos sur|iloilo|isabela|kalinga|la union|laguna|lanao del norte|lanao del sur|leyte|maguindanao|marinduque|masbate|misamis occidental|misamis oriental|mountain province|negros occidental|negros oriental|northern samar|nueva ecija|nueva vizcaya|occidental mindoro|oriental mindoro|palawan|pampanga|pangasinan|quezon|quirino|rizal|romblon|samar|sarangani|siquijor|sorsogon|south cotabato|southern leyte|sultan kudarat|sulu|surigao del norte|surigao del sur|tarlac|tawi-tawi|zambales|zamboanga del norte|zamboanga del sur|zamboanga sibugay|
metro manila|ncr|national capital region|calabarzon|mimaropa|bicol|ilocos region|cagayan valley|central luzon|western visayas|central visayas|eastern visayas|soccsksargen|caraga|barmm|davao region|northern mindanao|
manila|quezon city|caloocan|las pinas|makati|malabon|mandaluyong|marikina|muntinlupa|navotas|paranaque|pasay|pasig|san juan|taguig|valenzuela|pateros|
antipolo|bacoor|imus|dasmarinas|general trias|tagaytay|trece martires|kawit|rosario|silang|carmona|cavite city|noveleta|tanza|naic|indang|alfonso|amadeo|mendez|magallanes|maragondon|ternate|general mariano alvarez|gma|calamba|santa rosa|binan|san pedro|cabuyao|los banos|san pablo|bay|calauan|santa cruz|pagsanjan|lucena|batangas city|lipa|tanauan|santo tomas|nasugbu|balayan|cainta|taytay|angono|binangonan|cardona|morong|rodriguez|san mateo|tanay|teresa|baras|jala-jala|pililla|malolos|meycauayan|san jose del monte|marilao|bocaue|balagtas|guiguinto|plaridel|pulilan|baliuag|hagonoy|paombong|calumpit|bulakan|obando|norzagaray|angeles|san fernando|mabalacat|apalit|guagua|lubao|porac|arayat|magalang|floridablanca|san simon|olongapo|subic|iba|tarlac city|capas|concepcion|cabanatuan|palayan|gapan|science city of munoz|baguio|la trinidad|dagupan|alaminos|san carlos|urdaneta|laoag|vigan|candon|tuguegarao|santiago|ilagan|cauayan|bayombong|balanga|mariveles|cebu city|mandaue|lapu-lapu|talisay|danao|toledo|carcar|naga|bogo|consolacion|liloan|minglanilla|tagbilaran|dumaguete|bacolod|silay|bago|kabankalan|iloilo city|roxas|kalibo|boracay|puerto princesa|tacloban|ormoc|baybay|maasin|catbalogan|calbayog|borongan|davao city|tagum|digos|panabo|mati|general santos|koronadal|kidapawan|cotabato city|zamboanga city|pagadian|dipolog|dapitan|cagayan de oro|iligan|ozamiz|oroquieta|tangub|gingoog|butuan|cabadbaran|bayugan|surigao city|tandag|bislig|valencia|malaybalay|marawi|lamitan|jolo|legazpi|iriga|ligao|tabaco|virac|lucban|tayabas|candelaria|sariaya|mauban|infanta|boac|calapan|mamburao
`;

const FOREIGN = ['japan', 'usa', 'united states', 'america', 'china', 'korea', 'singapore', 'canada', 'australia', 'india', 'malaysia', 'thailand', 'vietnam', 'indonesia', 'england', 'united kingdom', 'dubai', 'taiwan', 'hong kong', 'new zealand', 'germany', 'france', 'italy', 'spain', 'saudi', 'qatar', 'kuwait', 'tokyo', 'seoul', 'bangkok', 'london', 'new york', 'california'];

const DETAIL_WORDS = new Set('st street ave avenue road rd blvd boulevard barangay purok sitio zone subdivision subd village phase blk block lot unit floor bldg building tower condominium condo residences compound highway hiway drive dr lane extension ext hall resort hotel church chapel plaza mall park garden gardens center centre gym clubhouse covered court pavilion function farm restaurant school cathedral parish hospital university college campus gymnasium arena stadium beach heights hills estate townhouse homes apartment'.split(' '));
const FAKE_WORDS = new Set('test testing sample lorem ipsum dolor abc abcd xyz qwe qwerty asd asdf zxc none wala basta dito address venue here home bahay street1 sample1 na nothing random sdf dfg'.split(' '));

const ABBREVIATIONS = [[/\bsta\b/g, 'santa'], [/\bsto\b/g, 'santo'], [/\bgen\b/g, 'general'], [/\bbrgy\b/g, 'barangay']];

// Road-distance estimates (in km) from Nard's Catering base location:
// 09 Track n Field, New St. Francis Village, Brgy. San Juan, Cainta, Rizal.
// Van transport pricing (nationwide, based on PH fuel benchmark ~₱65/L @ 9 km/L round-trip):
// - Within 20 km base: ₱500 flat (covers local dispatch & round-trip van fuel)
// - Exceeding 20 km nationwide: ₱25 / excess km (₱15 round-trip gas + ₱10 van/driver/toll logistics)
const CAINTA_BASE_FEE = 500;
const CAINTA_FREE_KM = 20;
const VAN_FUEL_PRICE_PHP_L = 65;
const VAN_KM_PER_LITER = 9;
const VAN_FUEL_PER_EXCESS_KM = 15;
const VAN_LOGISTICS_PER_EXCESS_KM = 10;
const EXCESS_KM_RATE = VAN_FUEL_PER_EXCESS_KM + VAN_LOGISTICS_PER_EXCESS_KM;
const CAINTA_ORIGIN_LABEL = '09 Track n Field, New St. Francis Village, Brgy. San Juan, Cainta, Rizal';
const CAINTA_COORDS = { lat: 14.5762, lon: 121.1165 };

const BROAD_PLACES = new Set(
  'abra|agusan del norte|agusan del sur|aklan|albay|antique|apayao|aurora|basilan|bataan|batanes|batangas|benguet|biliran|bohol|bukidnon|bulacan|cagayan|camarines norte|camarines sur|camiguin|capiz|catanduanes|cavite|cebu|cotabato|davao de oro|davao del norte|davao del sur|davao occidental|davao oriental|dinagat islands|eastern samar|guimaras|ifugao|ilocos norte|ilocos sur|iloilo|isabela|kalinga|la union|laguna|lanao del norte|lanao del sur|leyte|maguindanao|marinduque|masbate|misamis occidental|misamis oriental|mountain province|negros occidental|negros oriental|northern samar|nueva ecija|nueva vizcaya|occidental mindoro|oriental mindoro|palawan|pampanga|pangasinan|quezon|quirino|rizal|romblon|samar|sarangani|siquijor|sorsogon|south cotabato|southern leyte|sultan kudarat|sulu|surigao del norte|surigao del sur|tarlac|tawi-tawi|zambales|zamboanga del norte|zamboanga del sur|zamboanga sibugay|metro manila|ncr|national capital region|calabarzon|mimaropa|bicol|ilocos region|cagayan valley|central luzon|western visayas|central visayas|eastern visayas|soccsksargen|caraga|barmm|davao region|northern mindanao'.split('|')
);

const PLACE_DISTANCES_KM = {
  cainta: 0, taytay: 4, pasig: 7, angono: 9, antipolo: 10, marikina: 10, pateros: 10,
  mandaluyong: 12, taguig: 13, binangonan: 14, 'san juan': 14, makati: 15, 'san mateo': 15,
  'quezon city': 16, teresa: 16, cardona: 18, manila: 19, paranaque: 20, pasay: 20,
  rodriguez: 21, morong: 22, caloocan: 23, muntinlupa: 24, 'las pinas': 25, baras: 26,
  malabon: 26, navotas: 27, valenzuela: 27, 'san pedro': 29, tanay: 30,
  rizal: 18, 'metro manila': 18, ncr: 18, 'national capital region': 18,
  bacoor: 31, 'san jose del monte': 32, obando: 33, meycauayan: 33, binan: 34, pililla: 36,
  marilao: 36, imus: 37, carmona: 38, 'general mariano alvarez': 39, gma: 39,
  kawit: 40, 'santa rosa': 40, bocaue: 40, 'cavite city': 42, 'jala jala': 44, noveleta: 44,
  cabuyao: 45, dasmarinas: 46, balagtas: 46, rosario: 47, guiguinto: 48, bulakan: 49,
  norzagaray: 50, malolos: 52, 'general trias': 52, silang: 53, calamba: 54, plaridel: 54,
  paombong: 56, pulilan: 58, tanza: 58, 'trece martires': 59, baliuag: 60, hagonoy: 60,
  calumpit: 62, tagaytay: 65, 'los banos': 66, naic: 67, amadeo: 68, indang: 70, bay: 71,
  apalit: 72, mendez: 73, calauan: 74, 'santo tomas': 74, tanauan: 78, 'san simon': 78,
  'san pablo': 84, alfonso: 84, 'santa cruz': 90, lipa: 92, maragondon: 92, ternate: 94,
  'san fernando': 95, pagsanjan: 96, magallanes: 98, infanta: 105, guagua: 108, angeles: 112,
  'batangas city': 115, mabalacat: 118, lubao: 118, arayat: 118, candelaria: 122, lucban: 122,
  floridablanca: 126, porac: 126, tayabas: 128, sariaya: 130, lucena: 135, balanga: 135,
  mauban: 145, mariveles: 155, gapan: 115, cabanatuan: 140, palayan: 150, 'science city of munoz': 165,
  capas: 132, concepcion: 136, 'tarlac city': 150, subic: 155, olongapo: 165, iba: 215,
  nasugbu: 105, balayan: 120, baguio: 265, 'la trinidad': 272, dagupan: 230, urdaneta: 205,
  'san carlos': 220, alaminos: 265, santiago: 335, cauayan: 365, ilagan: 395, tuguegarao: 480,
  bayombong: 280, vigan: 405, candon: 350, laoag: 485,
  cavite: 48, laguna: 54, bulacan: 50, batangas: 115, pampanga: 105, quezon: 135,
  bataan: 145, tarlac: 150, 'nueva ecija': 140, zambales: 165, pangasinan: 215,
  benguet: 265, 'la union': 275, aurora: 245, calabarzon: 50, 'central luzon': 110,
  legazpi: 495, naga: 380, 'puerto princesa': 590, 'iloilo city': 470, bacolod: 495,
  'cebu city': 575, mandaue: 575, 'lapu-lapu': 580, tacloban: 580,
  'cagayan de oro': 790, 'davao city': 980, 'general santos': 1060, 'zamboanga city': 860,
  cebu: 575, davao: 980, iloilo: 470, aklan: 350, boracay: 360, palawan: 590, bohol: 630
};

function isPhilippineCoord(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  return Number.isFinite(la) && Number.isFinite(lo) && la >= 4.2 && la <= 21.6 && lo >= 116.2 && lo <= 127.4;
}

function computeTransportFee(distanceKm) {
  const numeric = Number(distanceKm);
  const km = Number.isFinite(numeric) && numeric >= 0 ? Math.round(numeric * 10) / 10 : 0;
  const excessKm = Math.max(0, Math.round((km - CAINTA_FREE_KM) * 10) / 10);
  const gasEstimateFee = Math.round(excessKm * VAN_FUEL_PER_EXCESS_KM);
  const vanLogisticsFee = Math.round(excessKm * VAN_LOGISTICS_PER_EXCESS_KM);
  const excessFee = Math.round(excessKm * EXCESS_KM_RATE);
  const roundTripKm = Math.round(km * 2 * 10) / 10;
  const roundTripFuelEstimate = Math.round((roundTripKm / VAN_KM_PER_LITER) * VAN_FUEL_PRICE_PHP_L);
  return {
    distanceKm: km,
    roundTripKm,
    freeKm: CAINTA_FREE_KM,
    excessKm,
    baseFee: CAINTA_BASE_FEE,
    excessKmRate: EXCESS_KM_RATE,
    fuelBenchmarkPhpPerL: VAN_FUEL_PRICE_PHP_L,
    roundTripFuelEstimate,
    gasEstimateFee,
    vanLogisticsFee,
    excessFee,
    transportFee: CAINTA_BASE_FEE + excessFee
  };
}

function buildGoogleMapsLinks(address, lat, lng) {
  const raw = String(address || '').trim();
  const hasCoords = isPhilippineCoord(lat, lng);
  const destParam = hasCoords ? `${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}` : raw;
  if (!destParam) {
    return {
      baseLocation: CAINTA_ORIGIN_LABEL,
      baseCoords: CAINTA_COORDS,
      googleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(CAINTA_ORIGIN_LABEL),
      googleMapsPinUrl: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(CAINTA_ORIGIN_LABEL)
    };
  }
  return {
    baseLocation: CAINTA_ORIGIN_LABEL,
    baseCoords: CAINTA_COORDS,
    googleMapsUrl: `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(CAINTA_ORIGIN_LABEL)}&destination=${encodeURIComponent(destParam)}&travelmode=driving`,
    googleMapsPinUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(destParam)}`
  };
}

function haversineRoadKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * (Math.sin(dLon / 2) ** 2);
  const straightKm = 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(straightKm * 1.28 * 10) / 10;
}

async function osrmRoadKm(fromLat, fromLon, toLat, toLon) {
  if (typeof fetch === 'function' && typeof AbortController === 'function') {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2400);
      const url = `https://router.project-osrm.org/route/v1/driving/${fromLon},${fromLat};${toLon},${toLat}?overview=simplified&geometries=geojson`;
      const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'NardsCateringBookingSystem/1.0' } });
      clearTimeout(timer);
      if (res && res.ok) {
        const out = await res.json().catch(() => null);
        const route = out?.routes?.[0];
        const meters = route?.distance;
        if (Number.isFinite(meters) && meters >= 0) {
          const coords = Array.isArray(route?.geometry?.coordinates)
            ? route.geometry.coordinates.map(([lon, lat]) => [Number(lat.toFixed(5)), Number(lon.toFixed(5))])
            : null;
          const durationMinutes = Number.isFinite(route?.duration) ? Math.max(1, Math.round(route.duration / 60)) : null;
          return {
            km: Math.round((meters / 1000) * 10) / 10,
            durationMinutes,
            routeLatLngs: coords,
            source: 'map-driving-route'
          };
        }
      }
    } catch (e) {}
  }
  return { km: haversineRoadKm(fromLat, fromLon, toLat, toLon), durationMinutes: null, routeLatLngs: null, source: 'map-pin-distance' };
}

async function resolveAddressWithMaps(address, distanceKmOverride, options = {}) {
  const raw = String(address || '').trim();
  const baseCalc = calculateTransportFeeFromAddress(raw, distanceKmOverride, options);
  const pinLat = options && isPhilippineCoord(options.lat, options.lng) ? Number(options.lat) : null;
  const pinLng = options && isPhilippineCoord(options.lat, options.lng) ? Number(options.lng) : null;
  const links = buildGoogleMapsLinks(raw, pinLat, pinLng);
  const hasExplicitOverride = distanceKmOverride !== undefined && distanceKmOverride !== null && String(distanceKmOverride).trim() !== '' && Number.isFinite(Number(distanceKmOverride));

  if (pinLat !== null && pinLng !== null) {
    const routed = await osrmRoadKm(CAINTA_COORDS.lat, CAINTA_COORDS.lon, pinLat, pinLng);
    const effectiveKm = hasExplicitOverride && options.enforceFloor
      ? Math.max(routed.km, Number(distanceKmOverride))
      : (hasExplicitOverride && !options.preferPinCoords ? Number(distanceKmOverride) : routed.km);
    return {
      ...computeTransportFee(effectiveKm),
      estimatedDistanceKm: routed.km,
      durationMinutes: routed.durationMinutes,
      routeLatLngs: routed.routeLatLngs,
      ...links,
      lat: pinLat,
      lon: pinLng,
      distanceSource: routed.source
    };
  }

  if (hasExplicitOverride || !raw || typeof fetch !== 'function' || typeof AbortController !== 'function') {
    return { ...baseCalc, ...links, distanceSource: 'address-lookup' };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);
    const url = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=ph&limit=1&q=${encodeURIComponent(raw)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'NardsCateringBookingSystem/1.0' }
    });
    clearTimeout(timer);
    if (res && res.ok) {
      const hits = await res.json().catch(() => []);
      if (Array.isArray(hits) && hits[0] && hits[0].lat != null && hits[0].lon != null) {
        const hitLat = Number(hits[0].lat);
        const hitLon = Number(hits[0].lon);
        const routed = await osrmRoadKm(CAINTA_COORDS.lat, CAINTA_COORDS.lon, hitLat, hitLon);
        if (Number.isFinite(routed.km) && routed.km >= 0) {
          return {
            ...computeTransportFee(routed.km),
            estimatedDistanceKm: routed.km,
            durationMinutes: routed.durationMinutes,
            routeLatLngs: routed.routeLatLngs,
            ...buildGoogleMapsLinks(raw, hitLat, hitLon),
            lat: hitLat,
            lon: hitLon,
            distanceSource: routed.source
          };
        }
      }
    }
  } catch (e) {}
  return { ...baseCalc, ...links, distanceSource: 'address-lookup' };
}

function estimateDistanceFromCainta(address) {
  const raw = String(address || '').trim();
  if (!raw) return 0;
  const segments = raw.split(',').map(normalize).filter(Boolean);
  const placeSegments = segments.length >= 2 ? segments.slice(1) : segments;
  const nonBarangaySegments = placeSegments.filter((s) => !/^barangay\b|^brgy\b/.test(s));
  const citySegments = nonBarangaySegments.length ? nonBarangaySegments : placeSegments;
  const matchedInCity = PLACES.filter((p) => citySegments.some((s) => hasPhrase(s, p)));
  const matchedInPlace = PLACES.filter((p) => placeSegments.some((s) => hasPhrase(s, p)));
  const matched = matchedInCity.length ? matchedInCity : (matchedInPlace.length ? matchedInPlace : PLACES.filter((p) => hasPhrase(normalize(raw), p)));
  if (!matched.length) return 0;
  const specific = matched.filter((p) => !BROAD_PLACES.has(p));
  const target = (specific.length ? specific : matched).find((p) => PLACE_DISTANCES_KM[p] !== undefined);
  if (target) return PLACE_DISTANCES_KM[target];
  return matched.some((p) => ['calabarzon', 'central luzon', 'mimaropa', 'bicol'].includes(p)) ? 65 : 18;
}

function calculateTransportFeeFromAddress(address, distanceKmOverride, options = {}) {
  const estimatedKm = estimateDistanceFromCainta(address);
  const hasOverride = distanceKmOverride !== undefined && distanceKmOverride !== null && String(distanceKmOverride).trim() !== '' && Number.isFinite(Number(distanceKmOverride)) && Number(distanceKmOverride) >= 0;
  let km = estimatedKm;
  if (hasOverride) {
    const providedKm = Number(distanceKmOverride);
    km = options.enforceFloor ? Math.max(estimatedKm, providedKm) : providedKm;
  }
  return { ...computeTransportFee(km), estimatedDistanceKm: estimatedKm };
}

function normalize(text) {
  let s = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  s = s.replace(/[^a-z0-9]+/g, ' ').trim();
  for (const [re, to] of ABBREVIATIONS) s = s.replace(re, to);
  return s;
}

const PLACES = [...new Set(PH_PLACES.split('|').map((p) => normalize(p)).filter(Boolean))].sort((a, b) => b.length - a.length);

const hasPhrase = (haystack, phrase) => ` ${haystack} `.includes(` ${phrase} `);

const OK_PAIRS = new Set(('bl br ch ck cl cr ct dr dg dl dm bm bd bs bt ds sd ft fl fr gl gr gn gs gh gm hn nh ht hw ks kl kr kn kw lb lc ld lf lg lk lm ln lp lt lv ls mb mp mn ms nc nd ng nk ns nt nv nj nl nw ph pl pr ps pt rb rc rd rf rg rk rl rm rn rp rs rt rv rw rh sc sh sk sl sm sn sp sq st sw tc th tr ts tw tb tg tm wh wr wn wd ws wl wk wt xp xt dv dw tl').split(' '));
const VOWELS = 'aeiouy';
const KEYBOARD_RUNS = ['qwer', 'wert', 'erty', 'asdf', 'sdfg', 'dfgh', 'fghj', 'ghjk', 'hjkl', 'zxcv', 'xcvb', 'cvbn', 'vbnm', 'abcd', 'bcde', 'cdef', 'defg'];

function looksLikeGibberish(word) {
  if (!/^[a-z]+$/.test(word)) return false;
  if (word.length >= 3 && !/[aeiouy]/.test(word) && !DETAIL_WORDS.has(word) && !['blk', 'brgy', 'lgu', 'ncr', 'bgc', 'hwy', 'flr', 'ctr', 'pkwy', 'cpd', 'subd', 'extn'].includes(word)) return true;
  if (word.length < 5) return false;
  if (!/[aeiouy]/.test(word)) return true;
  if (/(.)\1\1/.test(word) || /(.{2,4})\1\1/.test(word) || /^(.{2,4})\1+$/.test(word)) return true;
  if (/q(?!u)/.test(word) || KEYBOARD_RUNS.some((r) => word.includes(r))) return true;
  let badPairs = 0;
  for (let i = 0; i < word.length - 1; i++) {
    const a = word[i], b = word[i + 1];
    if (VOWELS.includes(a) || VOWELS.includes(b) || a === b) continue;
    if (!OK_PAIRS.has(a + b)) badPairs++;
  }
  return badPairs >= 2;
}

function validatePhilippineAddress(value, options = {}) {
  const raw = String(value || '').trim().replace(/\s+/g, ' ');
  const fail = (message) => ({ valid: false, message });
  const hasValidMapPin = Boolean(options && isPhilippineCoord(options.lat, options.lng));

  if (raw.length < (hasValidMapPin ? 5 : 10) || raw.length > 200) {
    return fail('Enter the complete venue address (street/barangay, city, province).');
  }
  if (!/^[\p{L}\p{N}\s,.\-#/'()&]+$/u.test(raw)) return fail('The address contains invalid characters.');

  const full = normalize(raw);
  if (FOREIGN.some((f) => hasPhrase(full, f))) return fail('The venue must be located in the Philippines.');

  const fullTokens = full.split(' ').filter(Boolean);
  if (fullTokens.some((t) => FAKE_WORDS.has(t))) return fail('The address looks invalid. Please enter the real venue address.');
  if (fullTokens.some(looksLikeGibberish)) return fail('The address looks invalid. Please enter a real street, barangay or venue name.');

  if (hasValidMapPin) {
    return {
      valid: true,
      message: '',
      ...calculateTransportFeeFromAddress(raw),
      ...buildGoogleMapsLinks(raw, options.lat, options.lng)
    };
  }

  // With several comma-separated parts, the city/province cannot be only the street part.
  const segments = raw.split(',').map(normalize).filter(Boolean);
  const placeSegments = segments.length >= 2 ? segments.slice(1) : segments;
  const matched = PLACES.filter((p) => placeSegments.some((s) => hasPhrase(s, p)));
  if (!matched.length) return fail('Could not find a Philippine city or province in this address. Example: 123 Rizal St., Brgy. San Jose, Quezon City.');

  let rest = ` ${full} `;
  for (const p of matched) rest = rest.split(` ${p} `).join(' ');
  const tokens = rest.split(' ').filter((t) => t && !['philippines', 'ph', 'city', 'metro', 'barangay'].includes(t));
  if (tokens.length < 2) return fail('Add the street, subdivision or barangay together with the city/province.');
  if (!rest.split(' ').some((t) => /\d/.test(t) || DETAIL_WORDS.has(t))) {
    return fail('Include a house/lot number or a street, barangay, subdivision or venue name (e.g. 123 Rizal St., Brgy. San Jose).');
  }

  return { valid: true, message: '', ...calculateTransportFeeFromAddress(raw), ...buildGoogleMapsLinks(raw) };
}

module.exports = {
  CAINTA_ORIGIN_LABEL,
  CAINTA_COORDS,
  isPhilippineCoord,
  validatePhilippineAddress,
  computeTransportFee,
  estimateDistanceFromCainta,
  calculateTransportFeeFromAddress,
  buildGoogleMapsLinks,
  resolveAddressWithMaps
};
