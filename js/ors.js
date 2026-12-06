const ORS_URL = "https://api.heigit.org/openrouteservice/v2/directions/foot-hiking/geojson";
const POIS_URL = "https://api.heigit.org/openpoiservice/v0/pois";
const TRAILHEAD_CATEGORY_IDS = [601, 597, 604, 610]; // parking, railway halt, railway station, public_transport station
const WATER_CATEGORY_IDS = [340, 332, 338, 277]; // water, beach, spring, marina
const TRAILHEAD_TIMEOUT_MS = 5000;
const trailheadCache = [];
const ROUTE_COLORS = ["#ef6c3e", "#35a878", "#4c7fe8", "#b66de0", "#e5aa2f"];
const RAD = Math.PI / 180;

function focusWeightings(focus) {
  switch (focus) {
    case "forest": return { green: 1.0, quiet: 0.9 };
    case "water": return { green: 0.5, quiet: 0.6 };
    case "hills": return { green: 0.5, quiet: 0.5 };
    case "flat": return { green: 0.5, quiet: 0.7 };
    default: return { green: 0.6, quiet: 0.6 };
  }
}

function haversineM(a, b) {
  const dLat = (b.lat - a.lat) * RAD;
  const dLng = (b.lng - a.lng) * RAD;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(s));
}

function offsetPoint(pt, northM, eastM) {
  const dLat = northM / 111320;
  const dLng = eastM / (111320 * Math.max(Math.cos(pt.lat * RAD), 0.2));
  return { lat: pt.lat + dLat, lng: pt.lng + dLng };
}

function pruneSpurs(inputPts, protectedPts = [], maxSpurM = 500) {
  let pts = inputPts;
  for (let pass = 0; pass < 16; pass += 1) {
    if (pts.length < 5) break;
    const cum = [0];
    for (let i = 1; i < pts.length; i += 1) {
      cum.push(
        cum[i - 1] +
          haversineM(
            { lat: pts[i - 1][0], lng: pts[i - 1][1] },
            { lat: pts[i][0], lng: pts[i][1] },
          ),
      );
    }
    const total = cum[cum.length - 1];
    let best = null;
    for (let i = 0; i < pts.length - 2; i += 1) {
      const pi = { lat: pts[i][0], lng: pts[i][1] };
      for (let j = i + 2; j < pts.length; j += 1) {
        const arc = cum[j] - cum[i];
        if (arc > maxSpurM || arc > total * 0.22) break;
        if (arc < 10) continue;
        // Real dead-end spurs / knopskud return to the exact same OSM junction (<6 m)
        if (haversineM(pi, { lat: pts[j][0], lng: pts[j][1] }) > 6) continue;
        // Never prune if the user explicitly placed a via-point inside this spur
        const hasVia = protectedPts.some((vp) => {
          for (let k = i + 1; k < j; k += 1) {
            if (haversineM({ lat: pts[k][0], lng: pts[k][1] }, vp) < 60) return true;
          }
          return false;
        });
        if (hasVia) continue;
        if (!best || arc > best.arc) best = { i, j, arc };
      }
    }
    if (!best) break;
    pts = [...pts.slice(0, best.i + 1), ...pts.slice(best.j + 1)];
  }
  return pts;
}

function routeCellSet(pts) {
  const set = new Set();
  for (let i = 0; i < pts.length; i += 2) {
    const p = pts[i];
    set.add(`${Math.round(p[0] * 1800)},${Math.round(p[1] * 1000)}`);
  }
  return set;
}

function similarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let shared = 0;
  for (const k of setA) if (setB.has(k)) shared += 1;
  return shared / Math.min(setA.size, setB.size);
}

async function requestOrsRoute(apiKey, body, signal) {
  const res = await fetch(ORS_URL, {
    method: "POST",
    headers: {
      Authorization: apiKey,
      "Content-Type": "application/json; charset=utf-8",
      Accept: "application/json, application/geo+json",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    let detail = "";
    try {
      const err = await res.json();
      detail = err?.error?.message || err?.message || "";
    } catch {
      try { detail = (await res.text()).slice(0, 140); } catch {}
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`HeiGIT API-nøgle afvist (HTTP ${res.status})${detail ? ": " + detail : ""}`);
    }
    if (res.status === 429) {
      throw new Error("HeiGIT rate-limit ramt — vent et øjeblik og prøv igen.");
    }
    throw new Error(`OpenRouteService fejl (HTTP ${res.status})${detail ? ": " + detail : ""}`);
  }

  const data = await res.json();
  const feat = data?.features?.[0];
  const coords = feat?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) {
    throw new Error("OpenRouteService returnerede ingen rute.");
  }
  const summary = feat?.properties?.summary || {};
  const pts = coords.map((c) => [+c[1].toFixed(5), +c[0].toFixed(5)]);
  // Compute elevation gain (prefer ORS summary.ascent, fallback to 3D coords)
  let ascentM = Math.round(summary.ascent || 0);
  if (!ascentM && coords[0].length >= 3) {
    let gain = 0;
    for (let i = 1; i < coords.length; i += 1) {
      const d = coords[i][2] - coords[i - 1][2];
      if (d > 0) gain += d;
    }
    ascentM = Math.round(gain);
  }
  // Compute natural trail / path share from ORS waytype extra_info (4=Path, 5=Track, 7=Footway, 8=Steps)
  let trailPct = null;
  const wtSummary = feat?.properties?.extras?.waytype?.summary;
  if (Array.isArray(wtSummary) && wtSummary.length) {
    let totalW = 0;
    let trailW = 0;
    for (const s of wtSummary) {
      const dist = Number(s.distance) || 0;
      totalW += dist;
      if ([4, 5, 7, 8].includes(Number(s.value))) trailW += dist;
    }
    if (totalW > 0) trailPct = Math.round((100 * trailW) / totalW);
  }
  return {
    pts,
    distanceKm: (summary.distance || 0) / 1000,
    durationSec: summary.duration || 0,
    ascentM,
    trailPct,
  };
}

function buildViaBodies(start, viaPoints, targetKm) {
  const loop = [start, ...viaPoints, start];
  const bodies = [
    {
      coordinates: loop.map((p) => [p.lng, p.lat]),
      elevation: false,
      instructions: false,
    },
  ];

  // Find longest leg in the loop to insert varied detour waypoints
  let bestLeg = loop.length - 2; // default: return leg to start
  let bestDist = -1;
  let perimeter = 0;
  for (let i = 0; i < loop.length - 1; i += 1) {
    const d = haversineM(loop[i], loop[i + 1]);
    perimeter += d;
    if (d > bestDist) {
      bestDist = d;
      bestLeg = i;
    }
  }

  const a = loop[bestLeg];
  const b = loop[bestLeg + 1];
  const mid = { lat: (a.lat + b.lat) * 0.5, lng: (a.lng + b.lng) * 0.5 };
  const cosLat = Math.max(Math.cos(mid.lat * RAD), 0.2);
  const dx = (b.lng - a.lng) * 111320 * cosLat;
  const dy = (b.lat - a.lat) * 111320;
  const len = Math.hypot(dx, dy) || 1;
  const px = -dy / len;
  const py = dx / len;

  const extraNeeded = Math.max(0, targetKm * 1000 - perimeter * 1.25);
  const offsetBase = Math.max(350, Math.min(2500, extraNeeded * 0.45 + 400));

  const variants = [
    { side: 1, scale: 1.0 },
    { side: -1, scale: 1.0 },
    { side: 1, scale: 1.65 },
    { side: -1, scale: 1.65 },
  ];

  for (const v of variants) {
    const wp = offsetPoint(mid, py * offsetBase * v.scale * v.side, px * offsetBase * v.scale * v.side);
    const seq = [...loop.slice(0, bestLeg + 1), wp, ...loop.slice(bestLeg + 1)];
    bodies.push({
      coordinates: seq.map((p) => [p.lng, p.lat]),
      elevation: false,
      instructions: false,
    });
  }

  return bodies;
}

function pointToSegDistM(p, a, b) {
  const cosLat = Math.max(Math.cos(((a.lat + b.lat) * 0.5) * RAD), 0.2);
  const ax = 0, ay = 0;
  const bx = (b.lng - a.lng) * 111320 * cosLat;
  const by = (b.lat - a.lat) * 111320;
  const px = (p.lng - a.lng) * 111320 * cosLat;
  const py = (p.lat - a.lat) * 111320;
  const len2 = bx * bx + by * by;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
  return Math.hypot(px - t * bx, py - t * by);
}

function buildAvoidPolygons(avoidPts, startPt, endPt) {
  if (!Array.isArray(avoidPts) || avoidPts.length < 3) return null;
  // Pick the interior point furthest from the straight line A->B (apex of the bend/loop),
  // staying at least 18m from A and B so we block the detour without blocking the direct road!
  let best = null;
  let bestScore = -1;
  for (let i = 1; i < avoidPts.length - 1; i += 1) {
    const p = { lat: avoidPts[i][0], lng: avoidPts[i][1] };
    if (haversineM(p, startPt) < 18 || haversineM(p, endPt) < 18) continue;
    const offLine = pointToSegDistM(p, startPt, endPt);
    if (offLine > bestScore) {
      bestScore = offLine;
      best = p;
    }
  }
  if (!best) return null;
  const rM = 8;
  const dLat = rM / 111320;
  const dLng = rM / (111320 * Math.max(Math.cos(best.lat * RAD), 0.2));
  return {
    type: "Polygon",
    coordinates: [[
      [+(best.lng - dLng).toFixed(6), +(best.lat - dLat).toFixed(6)],
      [+(best.lng + dLng).toFixed(6), +(best.lat - dLat).toFixed(6)],
      [+(best.lng + dLng).toFixed(6), +(best.lat + dLat).toFixed(6)],
      [+(best.lng - dLng).toFixed(6), +(best.lat + dLat).toFixed(6)],
      [+(best.lng - dLng).toFixed(6), +(best.lat - dLat).toFixed(6)],
    ]],
  };
}

export async function routeOrsSegment(apiKey, waypoints, signal, avoidPts = null, onDebug = null, { preferShortest = true } = {}) {
  if (!apiKey) throw new Error("Mangler HeiGIT API-nøgle.");
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    throw new Error("Kræver mindst to punkter.");
  }
  const coords = waypoints.map((p) => [p.lng, p.lat]);
  const directM = haversineM(waypoints[0], waypoints[waypoints.length - 1]);
  let oldSpanM = directM;
  if (Array.isArray(avoidPts) && avoidPts.length >= 2) {
    oldSpanM = 0;
    for (let i = 1; i < avoidPts.length; i += 1) {
      oldSpanM += haversineM(
        { lat: avoidPts[i - 1][0], lng: avoidPts[i - 1][1] },
        { lat: avoidPts[i][0], lng: avoidPts[i][1] },
      );
    }
  }
  const maxSaneM = Math.max(oldSpanM * 2.5, directM * 4 + 350);
  const avoidPolys = buildAvoidPolygons(avoidPts, waypoints[0], waypoints[waypoints.length - 1]);
  if (avoidPts) onDebug?.(`ORS avoidPoly=${avoidPolys ? "1 apex box" : "none"} maxSane=${Math.round(maxSaneM)}m`);

  if (avoidPolys) {
    try {
      const route = await requestOrsRoute(
        apiKey,
        {
          coordinates: coords,
          elevation: false,
          instructions: false,
          options: { avoid_polygons: avoidPolys },
        },
        signal,
      );
      const routeM = Math.round(route.distanceKm * 1000);
      if (routeM <= maxSaneM) {
        onDebug?.(`ORS avoid OK: ${route.pts.length} pts, ${routeM}m`);
        return route.pts;
      }
      onDebug?.(`ORS avoid REJECTED (too long: ${routeM}m > ${Math.round(maxSaneM)}m), trying shortest`);
    } catch (err) {
      if (signal?.aborted) throw err;
      onDebug?.(`ORS avoid FAIL: ${err?.message || err}`);
    }
  }

  const body = {
    coordinates: coords,
    elevation: false,
    instructions: false,
    options: { avoid_features: ["ferries"] },
  };
  if (preferShortest) body.preference = "shortest";
  const route = await requestOrsRoute(apiKey, body, signal);
  onDebug?.(`ORS ${preferShortest ? "shortest" : "hiking"} OK: ${route.pts.length} pts, ${Math.round(route.distanceKm * 1000)}m`);
  return route.pts;
}

export async function generateOrsHikes(
  { apiKey, start, viaPoints = [], targetDistanceKm = 8, candidateCount = 5, focus = "balanced" },
  onProgress,
  signal,
) {
  if (!apiKey) throw new Error("Mangler HeiGIT API-nøgle.");
  const targetM = Math.max(1000, Math.min(50000, Math.round(targetDistanceKm * 1000)));
  const count = Math.max(2, Math.min(6, candidateCount));
  const weightings = focusWeightings(focus);

  let waterPois = [];
  if (focus === "water") {
    const rM = Math.max(1000, Math.min(4500, targetM * 0.45));
    const dLat = rM / 111320;
    const dLng = rM / (111320 * Math.max(Math.cos(start.lat * RAD), 0.2));
    onProgress?.("Søger efter søer & kyst i nærheden…", { percent: 12 });
    waterPois = await fetchWaterPois(
      { south: start.lat - dLat, north: start.lat + dLat, west: start.lng - dLng, east: start.lng + dLng },
      apiKey,
      signal,
    );
  }

  let bodies;
  if (viaPoints.length === 0) {
    const baseSeed = Math.floor(Math.random() * 900000) + 1;
    const pointCounts = [3, 4, 4, 5, 5, 3];
    bodies = Array.from({ length: count }, (_, i) => ({
      coordinates: [[start.lng, start.lat]],
      elevation: true,
      extra_info: ["waytype"],
      instructions: false,
      options: {
        avoid_features: ["ferries"],
        profile_params: { weightings },
        round_trip: {
          length: targetM,
          points: pointCounts[i % pointCounts.length],
          seed: baseSeed + i * 7919,
        },
      },
    }));

    // When focus is "water" and we found lakes/beaches at a good distance, steer up to 3 candidates via water!
    if (focus === "water" && waterPois.length) {
      const minD = targetM * 0.12;
      const maxD = targetM * 0.44;
      const goodWater = waterPois
        .map((wp) => ({ wp, d: haversineM(start, wp) }))
        .filter((x) => x.d >= minD && x.d <= maxD)
        .sort((a, b) => Math.abs(a.d - targetM * 0.28) - Math.abs(b.d - targetM * 0.28));
      const picked = [];
      for (const item of goodWater) {
        if (picked.length >= 3) break;
        if (picked.every((p) => haversineM(p.wp, item.wp) > 350)) picked.push(item);
      }
      picked.forEach((item, idx) => {
        const wp = item.wp;
        const mid = { lat: (start.lat + wp.lat) * 0.5, lng: (start.lng + wp.lng) * 0.5 };
        const cosLat = Math.max(Math.cos(mid.lat * RAD), 0.2);
        const dx = (wp.lng - start.lng) * 111320 * cosLat;
        const dy = (wp.lat - start.lat) * 111320;
        const len = Math.hypot(dx, dy) || 1;
        const side = idx % 2 === 0 ? 1 : -1;
        const off = Math.max(250, Math.min(1200, len * 0.35));
        const returnWp = offsetPoint(mid, (dx / len) * off * side, (-dy / len) * off * side);
        bodies[idx] = {
          coordinates: [
            [start.lng, start.lat],
            [wp.lng, wp.lat],
            [returnWp.lng, returnWp.lat],
            [start.lng, start.lat],
          ],
          elevation: true,
          extra_info: ["waytype"],
          instructions: false,
          options: {
            avoid_features: ["ferries"],
            profile_params: { weightings },
          },
        };
      });
    }
  } else {
    bodies = buildViaBodies(start, viaPoints, targetDistanceKm)
      .slice(0, count)
      .map((b) => ({
        ...b,
        elevation: true,
        extra_info: ["waytype"],
        options: { avoid_features: ["ferries"], profile_params: { weightings } },
      }));
  }

  onProgress?.("Beregner vandreruter via OpenRouteService…", { percent: 25 });
  let completed = 0;

  const settled = await Promise.allSettled(
    bodies.map(async (body) => {
      const route = await requestOrsRoute(apiKey, body, signal);
      completed += 1;
      onProgress?.(`Beregner forslag (${completed}/${bodies.length})…`, {
        percent: 25 + Math.round((completed / bodies.length) * 65),
      });
      return route;
    }),
  );

  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Annulleret", "AbortError");
  }

  const rawRoutes = [];
  let firstError = null;
  for (const r of settled) {
    if (r.status === "fulfilled") {
      const cleanedPts = pruneSpurs(r.value.pts, viaPoints);
      rawRoutes.push({
        ...r.value,
        pts: cleanedPts,
        waterHits: waterPois.length ? countWaterHits(cleanedPts, waterPois) : 0,
      });
    } else if (!firstError) firstError = r.reason;
  }

  if (!rawRoutes.length) {
    throw firstError || new Error("Ingen ruter fundet via OpenRouteService.");
  }

  // Discard absurdly off-length routes (e.g. ferry/island detours) unless all routes are outside bounds
  const sane = rawRoutes.filter(
    (r) => r.distanceKm >= targetDistanceKm * 0.35 && r.distanceKm <= targetDistanceKm * 1.85,
  );
  const pool = sane.length ? sane : rawRoutes;

  // Deduplicate near-identical routes
  const unique = [];
  const cellSets = [];
  for (const r of pool) {
    const cells = routeCellSet(r.pts);
    const isDup = cellSets.some((prev) => similarity(prev, cells) > 0.85);
    if (!isDup) {
      cellSets.push(cells);
      unique.push(r);
    }
  }

  onProgress?.("Sammenligner med dine tidligere ture…", { percent: 95 });

  return {
    engine: "ors",
    routes: unique.map((r, idx) => ({
      ...r,
      color: ROUTE_COLORS[idx % ROUTE_COLORS.length],
    })),
  };
}

function boundsContains(outer, inner) {
  return (
    outer.south <= inner.south &&
    outer.west <= inner.west &&
    outer.north >= inner.north &&
    outer.east >= inner.east
  );
}

function parsePoiFeatures(raw) {
  const items = [];
  for (const f of raw?.features || []) {
    const coords = f?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const [lng, lat] = coords;
    const cats = f?.properties?.category_ids || {};
    const tags = f?.properties?.osm_tags || {};
    const isStation = Boolean(cats["597"] || cats["604"] || cats["610"]);
    const kind = isStation ? "station" : "parking";
    const name = (tags.name || "").trim();
    const label = isStation
      ? (name ? (/\bst\.?$|station$/i.test(name) ? name : `${name} St.`) : "Station")
      : (name ? `P · ${name}` : "P-plads");
    items.push({ lat, lng, kind, label });
  }
  return items;
}

async function queryOpenPoi(geometry, apiKey, signal, timeoutMs = TRAILHEAD_TIMEOUT_MS, limit = 250, categoryIds = TRAILHEAD_CATEGORY_IDS) {
  if (!apiKey) return [];
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal?.reason ?? new DOMException("Annulleret", "AbortError"));
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(new DOMException("POI timeout", "TimeoutError")), timeoutMs);
  try {
    const res = await fetch(POIS_URL, {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json, application/geo+json",
      },
      body: JSON.stringify({
        request: "pois",
        geometry,
        filters: { category_ids: categoryIds },
        limit,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return [];
    const raw = await res.json();
    return parsePoiFeatures(raw);
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err;
    return [];
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function capMercatorBounds(bounds, maxMercKm2 = 42) {
  // OpenPoiService enforces its 50 km² limit in EPSG:3857 (Web Mercator),
  // where area scales as dLat * dLng * 111.32^2 / cos(lat) (~3.2x larger at Denmark's lat 56°).
  const midLat = (bounds.south + bounds.north) * 0.5;
  const cosLat = Math.max(Math.cos(midLat * RAD), 0.2);
  const mercAreaKm2 =
    ((bounds.north - bounds.south) * 111.32 * (bounds.east - bounds.west) * 111.32) / cosLat;
  if (mercAreaKm2 <= maxMercKm2) return bounds;
  const scale = Math.sqrt(maxMercKm2 / mercAreaKm2);
  const halfLat = (bounds.north - bounds.south) * 0.5 * scale;
  const halfLng = (bounds.east - bounds.west) * 0.5 * scale;
  const midLng = (bounds.west + bounds.east) * 0.5;
  return {
    south: midLat - halfLat,
    north: midLat + halfLat,
    west: midLng - halfLng,
    east: midLng + halfLng,
  };
}

async function fetchWaterPois(bounds, apiKey, signal) {
  const qBounds = capMercatorBounds(bounds, 42);
  return queryOpenPoi(
    {
      bbox: [
        [+qBounds.west.toFixed(5), +qBounds.south.toFixed(5)],
        [+qBounds.east.toFixed(5), +qBounds.north.toFixed(5)],
      ],
    },
    apiKey,
    signal,
    4000,
    120,
    WATER_CATEGORY_IDS,
  );
}

function countWaterHits(pts, waterPois) {
  if (!waterPois.length || !pts.length) return 0;
  let hits = 0;
  const step = Math.max(1, Math.floor(pts.length / 60));
  for (const wp of waterPois) {
    for (let i = 0; i < pts.length; i += step) {
      if (haversineM({ lat: pts[i][0], lng: pts[i][1] }, wp) <= 300) {
        hits += 1;
        break;
      }
    }
  }
  return hits;
}

async function fetchTrailheads(bounds, signal, apiKey, timeoutMs = TRAILHEAD_TIMEOUT_MS, bypassCache = false) {
  const qBounds = capMercatorBounds(bounds, 42);

  if (!bypassCache) {
    const hit = trailheadCache.find((c) => boundsContains(c.bounds, qBounds));
    if (hit) {
      return hit.items.filter(
        (p) =>
          p.lat >= qBounds.south &&
          p.lat <= qBounds.north &&
          p.lng >= qBounds.west &&
          p.lng <= qBounds.east,
      );
    }
  }

  const items = await queryOpenPoi(
    {
      bbox: [
        [+qBounds.west.toFixed(5), +qBounds.south.toFixed(5)],
        [+qBounds.east.toFixed(5), +qBounds.north.toFixed(5)],
      ],
    },
    apiKey,
    signal,
    timeoutMs,
    250,
  );
  if (items.length && items.length < 250) {
    trailheadCache.unshift({ bounds: { ...qBounds }, items });
    if (trailheadCache.length > 10) trailheadCache.pop();
  }
  return items;
}

function snapLoopStartToTrailhead(pts, trailheads, maxDistM = 80, preferParking = false) {
  if (!trailheads.length || pts.length < 4) return null;
  const first = { lat: pts[0][0], lng: pts[0][1] };
  const last = { lat: pts[pts.length - 1][0], lng: pts[pts.length - 1][1] };
  if (haversineM(first, last) > 150) return null;

  let best = null;
  for (const th of trailheads) {
    let minD = Infinity;
    let bestIdx = -1;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const d = haversineM({ lat: pts[i][0], lng: pts[i][1] }, th);
      if (d < minD) {
        minD = d;
        bestIdx = i;
      }
    }
    if (minD <= maxDistM && bestIdx >= 0) {
      const bonus = preferParking
        ? (th.kind === "parking" ? 0 : 60)
        : (th.kind === "station" ? 0 : 40);
      const rank = bonus + minD;
      if (!best || rank < best.rank) best = { idx: bestIdx, th, distM: Math.round(minD), rank };
    }
  }
  if (!best) return null;
  const rotated = best.idx === 0 ? pts : [...pts.slice(best.idx), ...pts.slice(1, best.idx + 1)];
  return { pts: rotated, idx: best.idx, distM: best.distM, startLabel: best.th.label, startKind: best.th.kind };
}

export async function findNearestParkingStart(pts, apiKey, signal) {
  if (!Array.isArray(pts) || pts.length < 4) return null;
  // Query along the route LineString with a 250 m buffer (stays tiny in area even for 20-40 km hikes!)
  const step = Math.max(1, Math.floor(pts.length / 45));
  const line = [];
  for (let i = 0; i < pts.length; i += step) line.push([pts[i][1], pts[i][0]]);
  const last = pts[pts.length - 1];
  if (line[line.length - 1][0] !== last[1] || line[line.length - 1][1] !== last[0]) {
    line.push([last[1], last[0]]);
  }
  const trailheads = await queryOpenPoi(
    { geojson: { type: "LineString", coordinates: line }, buffer: 250 },
    apiKey,
    signal,
    6500,
    200,
  );
  if (!trailheads.length) return null;
  return snapLoopStartToTrailhead(pts, trailheads, 250, true);
}

export async function generateAreaOrsHikes(
  { apiKey, bounds, targetDistanceKm = 8, candidateCount = 5, scoreStart, focus = "balanced" },
  onProgress,
  signal,
) {
  if (!apiKey) throw new Error("Mangler HeiGIT API-nøgle.");
  const targetM = Math.max(1000, Math.min(50000, Math.round(targetDistanceKm * 1000)));
  const desired = Math.max(2, Math.min(6, candidateCount));
  const weightings = focusWeightings(focus);

  // Focus on inner ~72% of visible map so generated loops stay inside the viewed area
  const dLat = bounds.north - bounds.south;
  const dLng = bounds.east - bounds.west;
  const inner = {
    south: bounds.south + dLat * 0.14,
    north: bounds.north - dLat * 0.14,
    west: bounds.west + dLng * 0.14,
    east: bounds.east - dLng * 0.14,
  };

  onProgress?.("Søger efter stationer & P-pladser i området…", { percent: 12 });
  const [trailheads, waterPois] = await Promise.all([
    fetchTrailheads(inner, signal, apiKey),
    focus === "water" ? fetchWaterPois(inner, apiKey, signal) : Promise.resolve([]),
  ]);
  signal?.throwIfAborted();

  // Build candidate start points: prioritize trailheads (parking & stations) first,
  // and only fall back to the 5x5 grid if there aren't enough well-spaced trailheads.
  const thCandidates = trailheads.map((th) => ({
    lat: th.lat,
    lng: th.lng,
    kind: th.kind,
    label: th.label,
    bonus: th.kind === "station" ? 0.20 : 0.15,
  }));

  const gridCandidates = [];
  const rows = 5;
  const cols = 5;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const fracLat = (r + 0.25 + Math.random() * 0.5) / rows;
      const fracLng = (c + 0.25 + Math.random() * 0.5) / cols;
      gridCandidates.push({
        lat: inner.south + fracLat * (inner.north - inner.south),
        lng: inner.west + fracLng * (inner.east - inner.west),
        kind: "grid",
        label: null,
        bonus: 0,
      });
    }
  }

  for (const cand of [...thCandidates, ...gridCandidates]) {
    const novelty = typeof scoreStart === "function" ? scoreStart(cand) : 0.5;
    let waterBonus = 0;
    if (waterPois.length) {
      for (const wp of waterPois) {
        if (haversineM(cand, wp) <= Math.max(600, targetM * 0.25)) {
          waterBonus = 0.35;
          break;
        }
      }
    }
    cand.score = novelty + cand.bonus + waterBonus + Math.random() * 0.08;
  }
  thCandidates.sort((a, b) => b.score - a.score);
  gridCandidates.sort((a, b) => b.score - a.score);

  // Pick up to 7 well-spaced start points: fill from trailheads FIRST, then grid only if needed
  const diagM = haversineM(
    { lat: inner.south, lng: inner.west },
    { lat: inner.north, lng: inner.east },
  );
  const minSepM = Math.max(350, Math.min(2500, diagM * 0.18));
  const starts = [];
  const attemptCount = Math.min(7, desired + 2);

  for (const pool of [thCandidates, gridCandidates]) {
    for (const cand of pool) {
      if (starts.length >= attemptCount) break;
      if (starts.every((s) => haversineM(s, cand) >= minSepM)) {
        starts.push(cand);
      }
    }
  }
  // Fill remaining slots with relaxed spacing if viewport is small
  if (starts.length < desired) {
    for (const pool of [thCandidates, gridCandidates]) {
      for (const cand of pool) {
        if (starts.length >= attemptCount) break;
        if (!starts.includes(cand) && starts.every((s) => haversineM(s, cand) >= 120)) {
          starts.push(cand);
        }
      }
    }
  }

  const thPicked = starts.filter((s) => s.kind !== "grid").length;
  onProgress?.(
    thPicked
      ? `Beregner ruter fra ${starts.length} steder (${thPicked} stationer/P-pladser)…`
      : `Beregner ruter fra ${starts.length} steder i området…`,
    { percent: 25 },
  );

  const baseSeed = Math.floor(Math.random() * 900000) + 1;
  const pointCounts = [4, 4, 5, 3, 5, 4, 3];
  let completed = 0;

  const settled = await Promise.allSettled(
    starts.map(async (st, i) => {
      const body = {
        coordinates: [[st.lng, st.lat]],
        elevation: true,
        extra_info: ["waytype"],
        instructions: false,
        options: {
          avoid_features: ["ferries"],
          profile_params: { weightings },
          round_trip: {
            length: targetM,
            points: pointCounts[i % pointCounts.length],
            seed: baseSeed + i * 7919,
          },
        },
      };
      const route = await requestOrsRoute(apiKey, body, signal);
      completed += 1;
      onProgress?.(`Beregner områdeforslag (${completed}/${starts.length})…`, {
        percent: 25 + Math.round((completed / starts.length) * 65),
      });
      return {
        ...route,
        startLabel: st.label,
        startKind: st.kind,
      };
    }),
  );

  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Annulleret", "AbortError");
  }

  const rawRoutes = [];
  let firstError = null;
  for (const r of settled) {
    if (r.status === "fulfilled") {
      let cleanedPts = pruneSpurs(r.value.pts, []);
      let startLabel = r.value.startLabel;
      let startKind = r.value.startKind;
      if (!startLabel && trailheads.length) {
        const snapped = snapLoopStartToTrailhead(cleanedPts, trailheads, 150, true);
        if (snapped) {
          cleanedPts = snapped.pts;
          startLabel = snapped.startLabel;
          startKind = snapped.startKind;
        }
      }
      rawRoutes.push({
        ...r.value,
        pts: cleanedPts,
        startLabel,
        startKind,
        waterHits: waterPois.length ? countWaterHits(cleanedPts, waterPois) : 0,
      });
    } else if (!firstError) firstError = r.reason;
  }

  if (!rawRoutes.length) {
    throw firstError || new Error("Ingen vandreruter fundet i dette kortudsnit. Prøv at zoome ind på land.");
  }

  const sane = rawRoutes.filter(
    (r) => r.distanceKm >= targetDistanceKm * 0.35 && r.distanceKm <= targetDistanceKm * 1.85,
  );
  const pool = sane.length ? sane : rawRoutes;

  const unique = [];
  const cellSets = [];
  for (const r of pool) {
    const cells = routeCellSet(r.pts);
    const isDup = cellSets.some((prev) => similarity(prev, cells) > 0.80);
    if (!isDup) {
      cellSets.push(cells);
      unique.push(r);
    }
  }

  const topRoutes = unique.slice(0, desired);

  // Best-effort parallel snap of each finished route to the closest parking/station along its own tight bbox
  onProgress?.("Tjekker nærmeste P-pladser langs ruterne…", { percent: 91 });
  await Promise.allSettled(
    topRoutes.map(async (r) => {
      try {
        const hit = await findNearestParkingStart(r.pts, apiKey, signal);
        if (hit) {
          r.pts = hit.pts;
          r.startLabel = hit.startLabel;
          r.startKind = hit.startKind;
        }
      } catch {
        // Best-effort only: keep original route if POI lookup fails
      }
    }),
  );

  onProgress?.("Sammenligner med dine tidligere ture…", { percent: 96 });

  return {
    engine: "ors-area",
    routes: topRoutes.map((r, idx) => ({
      ...r,
      color: ROUTE_COLORS[idx % ROUTE_COLORS.length],
    })),
  };
}
