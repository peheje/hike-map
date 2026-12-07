#!/usr/bin/env node
/**
 * Headless golden-GPX benchmark harness for js/gentrail.
 *
 * Evaluates the route generator against real "golden" GPX hikes on two axes:
 *   1. Scorer alignment: how DefaultRouteScorer ranks the real golden GPX vs.
 *      the generated candidates from the same start & target distance.
 *   2. Spatial similarity: 100m F1 overlap (recall/precision) and 100m cell IoU
 *      between the golden GPX and the generated candidates.
 *
 * Overpass OSM responses are cached on disk under .cache/overpass/ so repeated
 * benchmark runs take seconds with zero network calls.
 *
 * Usage:
 *   node tools/benchmark_golden.mjs gpx/hike1.gpx gpx/hike2.gpx
 *   node tools/benchmark_golden.mjs --config tools/golden.local.json
 *   node tools/benchmark_golden.mjs --config tools/golden.local.json --seed 42 --out .cache/baseline.json
 */

import "./esm_shims.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const { generateHikes } = await import("../js/gentrail/generateHikes.js");
const { fetchOsmFeatures, setPersistentCacheAdapter } = await import("../js/gentrail/overpass.js");
const { addWalkableWayToGraph } = await import("../js/gentrail/routingGraph.js");
const { haversineDistance } = await import("../js/gentrail/pathfinding.js");
const { lineFromLatLng, repetitionMetrics } = await import("../js/gentrail/geo.js");
const { DefaultRouteScorer } = await import("../js/gentrail/scoring/scoreRoute.js");
const { buildSceneryGrid } = await import("../js/gentrail/sceneryGrid.js");

const GEN_DEFAULTS = {
  forest: 7,
  trail: 8,
  water: 5,
  avoidRoads: 8,
  avoidHighways: 10,
  avoidMinorRoads: 3,
  avoidRepetitions: 9,
  beachWalking: true,
};

function printHelp() {
  console.log(`
Usage:
  node tools/benchmark_golden.mjs [options] <gpx-file> [<gpx-file> ...]
  node tools/benchmark_golden.mjs --config <golden.json> [options]

Options:
  --config <path>      JSON array of GPX paths or { file, name?, targetDistanceKm?, preferences?, viaPoints? }
  --candidates <N>     Number of routes to request (default: 5)
  --seed <N>           Deterministic PRNG seed for Math.random
  --via-mid            Also benchmark with 1 via-point at the golden track's furthest point from start
  --cache-dir <dir>    Directory for cached Overpass JSON (default: .cache/overpass)
  --out <path>         Write full JSON benchmark report to this file
  --quiet              Suppress verbose [Worker] logs during scoring
  -h, --help           Show this help
`.trim());
}

function parseArgs(argv) {
  const opts = {
    files: [],
    config: null,
    candidates: 5,
    seed: null,
    viaMid: false,
    cacheDir: path.resolve(".cache/overpass"),
    out: null,
    quiet: true,
    verbose: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--config" && argv[i + 1]) opts.config = argv[++i];
    else if (a === "--candidates" && argv[i + 1]) opts.candidates = Number(argv[++i]);
    else if (a === "--seed" && argv[i + 1]) opts.seed = Number(argv[++i]);
    else if (a === "--via-mid") opts.viaMid = true;
    else if (a === "--cache-dir" && argv[i + 1]) opts.cacheDir = path.resolve(argv[++i]);
    else if (a === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "--verbose") { opts.quiet = false; opts.verbose = true; }
    else if (!a.startsWith("-")) opts.files.push(a);
    else {
      console.error(`Unknown option: ${a}`);
      process.exit(1);
    }
  }
  return opts;
}

function installSeededRandom(seed) {
  let state = (seed >>> 0) || 1;
  Math.random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function boundsContains(outer, inner) {
  return (
    outer[0] <= inner[0] &&
    outer[1] <= inner[1] &&
    outer[2] >= inner[2] &&
    outer[3] >= inner[3]
  );
}

function createDiskCacheAdapter(cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const indexCache = [];
  for (const name of fs.readdirSync(cacheDir)) {
    if (!name.endsWith(".json")) continue;
    const filePath = path.join(cacheDir, name);
    try {
      const metaPath = filePath.replace(/\.json$/, ".meta.json");
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (Array.isArray(meta.bounds)) {
          indexCache.push({ bounds: meta.bounds, filePath });
          continue;
        }
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(parsed.bounds)) {
        indexCache.push({ bounds: parsed.bounds, filePath });
      }
    } catch {
      // Ignore corrupt cache files
    }
  }

  return {
    async load(bounds) {
      const hit = indexCache.find((entry) => boundsContains(entry.bounds, bounds));
      if (!hit) return null;
      const parsed = JSON.parse(fs.readFileSync(hit.filePath, "utf8"));
      return { bounds: parsed.bounds, raw: parsed.raw };
    },
    async save(bounds, raw) {
      const key = bounds.map((v) => v.toFixed(4)).join(",");
      const hash = crypto.createHash("sha1").update(key).digest("hex").slice(0, 12);
      const filePath = path.join(cacheDir, `osm-${hash}.json`);
      const metaPath = path.join(cacheDir, `osm-${hash}.meta.json`);
      fs.writeFileSync(filePath, JSON.stringify({ bounds: [...bounds], savedAt: Date.now(), raw }), "utf8");
      fs.writeFileSync(metaPath, JSON.stringify({ bounds: [...bounds], savedAt: Date.now() }), "utf8");
      indexCache.unshift({ bounds: [...bounds], filePath });
    },
  };
}

function parseGpx(filePath) {
  const xml = fs.readFileSync(filePath, "utf8");
  const coords = [];
  const tagRe = /<trkpt\b[^>]*>/gi;
  let m;
  while ((m = tagRe.exec(xml)) !== null) {
    const tag = m[0];
    const latM = /\blat="([^"]+)"/i.exec(tag);
    const lonM = /\blon="([^"]+)"/i.exec(tag);
    if (!latM || !lonM) continue;
    const lat = Number(latM[1]);
    const lng = Number(lonM[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      coords.push({ lat, lng });
    }
  }
  if (coords.length < 2) {
    throw new Error(`GPX has fewer than 2 trackpoints: ${filePath}`);
  }

  let distanceMeters = 0;
  for (let i = 1; i < coords.length; i += 1) {
    distanceMeters += haversineDistance(coords[i - 1], coords[i]);
  }
  const start = coords[0];
  const end = coords[coords.length - 1];
  const startEndMeters = haversineDistance(start, end);

  let furthest = coords[Math.floor(coords.length / 2)];
  let maxDist = -1;
  for (const pt of coords) {
    const d = haversineDistance(start, pt);
    if (d > maxDist) {
      maxDist = d;
      furthest = pt;
    }
  }

  return { coords, distanceMeters, start, end, startEndMeters, furthest };
}

function resampleTrack(coords, stepMeters = 50) {
  if (coords.length < 2) return coords;
  const out = [coords[0]];
  let carry = 0;
  for (let i = 1; i < coords.length; i += 1) {
    const a = coords[i - 1];
    const b = coords[i];
    const segLen = haversineDistance(a, b);
    if (segLen <= 0) continue;
    let offset = stepMeters - carry;
    while (offset <= segLen) {
      const t = offset / segLen;
      out.push({
        lat: a.lat + (b.lat - a.lat) * t,
        lng: a.lng + (b.lng - a.lng) * t,
      });
      offset += stepMeters;
    }
    carry = segLen - (offset - stepMeters);
  }
  const last = coords[coords.length - 1];
  if (haversineDistance(out[out.length - 1], last) > stepMeters * 0.25) {
    out.push(last);
  }
  return out;
}

function cellKey(pt, cellSizeMeters) {
  const y = Math.floor((pt.lat * 111320) / cellSizeMeters);
  const x = Math.floor((pt.lng * 111320 * Math.cos((pt.lat * Math.PI) / 180)) / cellSizeMeters);
  return `${x},${y}`;
}

function spatialSimilarity(goldenCoords, candidateCoords, radiusMeters = 100) {
  const gPts = resampleTrack(goldenCoords, 50);
  const cPts = resampleTrack(candidateCoords, 50);

  // Grid index for fast nearest-neighbor check within radiusMeters
  const buildGrid = (pts) => {
    const grid = new Map();
    for (const pt of pts) {
      const y = Math.floor((pt.lat * 111320) / radiusMeters);
      const x = Math.floor((pt.lng * 111320 * Math.cos((pt.lat * Math.PI) / 180)) / radiusMeters);
      const k = `${x},${y}`;
      let list = grid.get(k);
      if (!list) {
        list = [];
        grid.set(k, list);
      }
      list.push(pt);
    }
    return grid;
  };

  const hasNeighborWithin = (pt, grid) => {
    const y0 = Math.floor((pt.lat * 111320) / radiusMeters);
    const x0 = Math.floor((pt.lng * 111320 * Math.cos((pt.lat * Math.PI) / 180)) / radiusMeters);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = grid.get(`${x0 + dx},${y0 + dy}`);
        if (!list) continue;
        for (const other of list) {
          if (haversineDistance(pt, other) <= radiusMeters) return true;
        }
      }
    }
    return false;
  };

  const cGrid = buildGrid(cPts);
  const gGrid = buildGrid(gPts);

  let gHit = 0;
  for (const pt of gPts) {
    if (hasNeighborWithin(pt, cGrid)) gHit += 1;
  }
  let cHit = 0;
  for (const pt of cPts) {
    if (hasNeighborWithin(pt, gGrid)) cHit += 1;
  }

  const recall = gPts.length ? gHit / gPts.length : 0;
  const precision = cPts.length ? cHit / cPts.length : 0;
  const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;

  const gCells = new Set(gPts.map((pt) => cellKey(pt, radiusMeters)));
  const cCells = new Set(cPts.map((pt) => cellKey(pt, radiusMeters)));
  let inter = 0;
  for (const k of gCells) {
    if (cCells.has(k)) inter += 1;
  }
  const union = gCells.size + cCells.size - inter;
  const cellIoU = union > 0 ? inter / union : 0;

  return { recall, precision, f1, cellIoU };
}

/**
 * Estimate OSM wayTypeMeters / surfaceMeters for a raw GPX track by matching
 * resampled segments to the nearest walkable graph edge within 35m.
 */
function inferGoldenMetadata(coords, osmElements) {
  const adjacency = new Map();
  const nodeCoords = new Map();
  for (const el of osmElements) {
    if (el.type === "way") {
      addWalkableWayToGraph(adjacency, nodeCoords, el, haversineDistance);
    }
  }

  const edgeGrid = new Map();
  const cellSize = 50;
  const seen = new Set();
  for (const [u, neighbors] of adjacency.entries()) {
    const a = nodeCoords.get(u);
    if (!a) continue;
    for (const [v, edge] of neighbors.entries()) {
      const pairKey = u < v ? `${u}:${v}` : `${v}:${u}`;
      if (seen.has(pairKey)) continue;
      seen.add(pairKey);
      const b = nodeCoords.get(v);
      if (!b) continue;
      const mid = { lat: (a.lat + b.lat) * 0.5, lng: (a.lng + b.lng) * 0.5 };
      const y = Math.floor((mid.lat * 111320) / cellSize);
      const x = Math.floor((mid.lng * 111320 * Math.cos((mid.lat * Math.PI) / 180)) / cellSize);
      const k = `${x},${y}`;
      let list = edgeGrid.get(k);
      if (!list) {
        list = [];
        edgeGrid.set(k, list);
      }
      list.push({ mid, highway: edge.highway || "unknown", surface: edge.surface || "unknown" });
    }
  }

  const surfaceMeters = {};
  const wayTypeMeters = {};
  const sampled = resampleTrack(coords, 30);
  for (let i = 1; i < sampled.length; i += 1) {
    const a = sampled[i - 1];
    const b = sampled[i];
    const dist = haversineDistance(a, b);
    const mid = { lat: (a.lat + b.lat) * 0.5, lng: (a.lng + b.lng) * 0.5 };
    const y0 = Math.floor((mid.lat * 111320) / cellSize);
    const x0 = Math.floor((mid.lng * 111320 * Math.cos((mid.lat * Math.PI) / 180)) / cellSize);

    let best = null;
    let bestDist = 40;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = edgeGrid.get(`${x0 + dx},${y0 + dy}`);
        if (!list) continue;
        for (const item of list) {
          const d = haversineDistance(mid, item.mid);
          if (d < bestDist) {
            bestDist = d;
            best = item;
          }
        }
      }
    }
    if (best) {
      wayTypeMeters[best.highway] = (wayTypeMeters[best.highway] ?? 0) + dist;
      surfaceMeters[best.surface] = (surfaceMeters[best.surface] ?? 0) + dist;
    }
  }
  return { surfaceMeters, wayTypeMeters };
}

function computeGenBbox(start, viaPoints, targetMeters) {
  const allPins = [start, ...viaPoints];
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const pin of allPins) {
    minLat = Math.min(minLat, pin.lat);
    maxLat = Math.max(maxLat, pin.lat);
    minLng = Math.min(minLng, pin.lng);
    maxLng = Math.max(maxLng, pin.lng);
  }
  let pinPerimeter = 0;
  for (let i = 0; i < allPins.length; i += 1) {
    pinPerimeter += haversineDistance(allPins[i], allPins[(i + 1) % allPins.length]);
  }
  const slackMeters = Math.max(0, targetMeters - pinPerimeter * 1.2);
  const searchRadius = viaPoints.length > 0
    ? Math.max(900, Math.min(targetMeters * 0.42, slackMeters * 0.5 + 900))
    : Math.max(1000, targetMeters * 0.45);
  const midLat = (minLat + maxLat) * 0.5;
  const latPadding = searchRadius / 111320;
  const lngPadding = searchRadius / (111320 * Math.max(Math.cos((midLat * Math.PI) / 180), 0.2));
  return [minLng - lngPadding, minLat - latPadding, maxLng + lngPadding, maxLat + latPadding];
}

function summarizeComponents(components) {
  const pick = (k) => Math.round(components?.[k]?.value ?? 0);
  return {
    dist: pick("distanceMatchScore"),
    loop: pick("loopQualityScore"),
    forest: pick("forestScore"),
    water: pick("waterScore"),
    beach: pick("beachScore"),
    trail: pick("gravelTrailScore"),
    variety: pick("varietyScore"),
    roadPen: pick("roadPenalty"),
    mwayPen: pick("motorwayPenalty"),
    minorPen: pick("minorRoadPenalty"),
    repPen: pick("repetitionPenalty"),
    urbanPen: pick("urbanPenalty"),
  };
}

function withQuietConsole(quiet, fn) {
  if (!quiet) return fn();
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("[Worker]")) return;
    origLog(...args);
  };
  console.warn = (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("[Worker]")) return;
    origWarn(...args);
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = origLog;
      console.warn = origWarn;
    });
}

async function runCase(entry, opts, viaPointsOverride = null) {
  const filePath = path.resolve(entry.file);
  const label = entry.name || path.basename(filePath, ".gpx");
  const gpx = parseGpx(filePath);
  const targetDistanceKm = entry.targetDistanceKm ?? Number((gpx.distanceMeters / 1000).toFixed(2));
  const targetMeters = targetDistanceKm * 1000;
  const start = entry.start || gpx.start;
  const viaPoints = viaPointsOverride ?? entry.viaPoints ?? [];
  const preferences = { ...GEN_DEFAULTS, ...(entry.preferences || {}) };

  const t0 = performance.now();
  const result = await withQuietConsole(opts.quiet, () =>
    generateHikes({
      start,
      viaPoints,
      targetDistanceKm,
      candidateCount: opts.candidates,
      preferences,
    }),
  );
  const elapsedMs = Math.round(performance.now() - t0);

  // Pull cached OSM features for the exact same bbox to score the golden GPX apples-to-apples
  const bbox = computeGenBbox(start, viaPoints, targetMeters);
  const osmResult = await fetchOsmFeatures(bbox);
  const sceneryGrid = buildSceneryGrid(osmResult.features, start.lat);
  const goldenMetadata = inferGoldenMetadata(gpx.coords, osmResult.raw.elements ?? []);
  const goldenRoute = {
    candidateId: "golden",
    coordinates: gpx.coords,
    geometry: lineFromLatLng(gpx.coords),
    distanceMeters: gpx.distanceMeters,
    durationSeconds: gpx.distanceMeters / 1.25,
    metadata: goldenMetadata,
  };
  const goldenRep = repetitionMetrics(goldenRoute.geometry);
  const scorer = new DefaultRouteScorer();
  const goldenScore = await scorer.score(goldenRoute, {
    targetDistanceMeters: targetMeters,
    preferences,
    osmFeatures: osmResult.features,
    featureDataAvailable: true,
    repetitionMetrics: goldenRep,
    sceneryGrid,
  });

  const candidates = (result.routes || []).map((item, idx) => {
    const sim = spatialSimilarity(gpx.coords, item.route.coordinates, 100);
    const distErrPct = ((item.route.distanceMeters - gpx.distanceMeters) / gpx.distanceMeters) * 100;
    return {
      rank: idx + 1,
      score: item.score.total,
      distanceKm: Number((item.route.distanceMeters / 1000).toFixed(2)),
      distErrPct: Number(distErrPct.toFixed(1)),
      f1_100m: Number((sim.f1 * 100).toFixed(1)),
      recall_100m: Number((sim.recall * 100).toFixed(1)),
      precision_100m: Number((sim.precision * 100).toFixed(1)),
      cellIoU_100m: Number((sim.cellIoU * 100).toFixed(1)),
      components: summarizeComponents(item.score.components),
      warnings: item.score.warnings,
    };
  });

  const bestMatch = candidates.reduce((best, c) => (!best || c.f1_100m > best.f1_100m ? c : best), null);
  const topScored = candidates[0] || null;
  const genScores = candidates.map((c) => c.score);
  const avgGenScore = genScores.length
    ? Number((genScores.reduce((s, v) => s + v, 0) / genScores.length).toFixed(1))
    : 0;
  const higherThanGolden = candidates.filter((c) => c.score > goldenScore.total).length;
  const goldenRank = higherThanGolden + 1;

  return {
    label: viaPoints.length ? `${label} (+via)` : label,
    file: entry.file,
    mode: viaPoints.length ? "via" : "free",
    golden: {
      distanceKm: Number((gpx.distanceMeters / 1000).toFixed(2)),
      startEndMeters: Math.round(gpx.startEndMeters),
      score: goldenScore.total,
      rankAmongGenerated: `${goldenRank}/${candidates.length + 1}`,
      goldenRank,
      components: summarizeComponents(goldenScore.components),
      warnings: goldenScore.warnings,
    },
    generated: {
      count: candidates.length,
      topScore: topScored?.score ?? 0,
      avgScore: avgGenScore,
      topScoredF1: topScored?.f1_100m ?? 0,
      bestMatchF1: bestMatch?.f1_100m ?? 0,
      bestMatchRecall: bestMatch?.recall_100m ?? 0,
      bestMatchIoU: bestMatch?.cellIoU_100m ?? 0,
      bestMatchRank: bestMatch?.rank ?? null,
      candidates,
    },
    timing: {
      elapsedMs,
      overpassMs: result.debug?.overpassElapsedMs ?? 0,
      routingMs: result.debug?.routingElapsedMs ?? 0,
      scoringMs: result.debug?.scoringElapsedMs ?? 0,
    },
  };
}

function loadEntries(opts) {
  const entries = [];
  if (opts.config) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(opts.config), "utf8"));
    if (!Array.isArray(raw)) {
      throw new Error(`Config file must contain a JSON array: ${opts.config}`);
    }
    for (const item of raw) {
      if (typeof item === "string") entries.push({ file: item });
      else if (item && typeof item.file === "string") entries.push(item);
    }
  }
  for (const f of opts.files) {
    entries.push({ file: f });
  }
  return entries;
}

function pad(str, width, right = false) {
  const s = String(str);
  return right ? s.padStart(width) : s.padEnd(width);
}

function printSummaryTable(results) {
  console.log("\n=== Golden GPX Benchmark Summary ===");
  const header = [
    pad("Hike", 30),
    pad("Dist", 7, true),
    pad("GoldSc", 7, true),
    pad("TopGen", 7, true),
    pad("Rank", 6, true),
    pad("BestF1", 8, true),
    pad("TopF1", 7, true),
    pad("IoU", 6, true),
    pad("Time", 7, true),
  ].join("  ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const r of results) {
    const name = r.label.length > 30 ? `${r.label.slice(0, 27)}...` : r.label;
    console.log(
      [
        pad(name, 30),
        pad(`${r.golden.distanceKm}k`, 7, true),
        pad(r.golden.score, 7, true),
        pad(r.generated.topScore, 7, true),
        pad(r.golden.rankAmongGenerated, 6, true),
        pad(`${r.generated.bestMatchF1}%`, 8, true),
        pad(`${r.generated.topScoredF1}%`, 7, true),
        pad(`${r.generated.bestMatchIoU}%`, 6, true),
        pad(`${(r.timing.elapsedMs / 1000).toFixed(1)}s`, 7, true),
      ].join("  "),
    );
  }

  if (results.length > 1) {
    const mean = (fn) => (results.reduce((s, r) => s + fn(r), 0) / results.length).toFixed(1);
    console.log("-".repeat(header.length));
    console.log(
      `Averages (${results.length} runs): ` +
      `GoldenScore=${mean((r) => r.golden.score)}  ` +
      `TopGenScore=${mean((r) => r.generated.topScore)}  ` +
      `BestF1=${mean((r) => r.generated.bestMatchF1)}%  ` +
      `TopF1=${mean((r) => r.generated.topScoredF1)}%  ` +
      `IoU=${mean((r) => r.generated.bestMatchIoU)}%`,
    );
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const entries = loadEntries(opts);
  if (entries.length === 0) {
    printHelp();
    process.exit(1);
  }

  if (opts.seed !== null) {
    installSeededRandom(opts.seed);
  }

  setPersistentCacheAdapter(createDiskCacheAdapter(opts.cacheDir));

  const results = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    console.log(`\n[${i + 1}/${entries.length}] Running: ${entry.name || entry.file}`);
    const freeRes = await runCase(entry, opts, null);
    results.push(freeRes);
    console.log(
      `  -> Golden ${freeRes.golden.score}/100 (rank ${freeRes.golden.rankAmongGenerated}) | ` +
      `TopGen ${freeRes.generated.topScore}/100 | ` +
      `BestF1 ${freeRes.generated.bestMatchF1}% (IoU ${freeRes.generated.bestMatchIoU}%) | ` +
      `${(freeRes.timing.elapsedMs / 1000).toFixed(1)}s`,
    );

    if (opts.viaMid) {
      const gpx = parseGpx(path.resolve(entry.file));
      const viaRes = await runCase(entry, opts, [gpx.furthest]);
      results.push(viaRes);
      console.log(
        `  -> (+via) Golden ${viaRes.golden.score}/100 (rank ${viaRes.golden.rankAmongGenerated}) | ` +
        `TopGen ${viaRes.generated.topScore}/100 | ` +
        `BestF1 ${viaRes.generated.bestMatchF1}% (IoU ${viaRes.generated.bestMatchIoU}%) | ` +
        `${(viaRes.timing.elapsedMs / 1000).toFixed(1)}s`,
      );
    }
  }

  printSummaryTable(results);

  if (opts.out) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(
      opts.out,
      JSON.stringify({ generatedAt: new Date().toISOString(), seed: opts.seed, results }, null, 2),
      "utf8",
    );
    console.log(`\nSaved JSON report to ${opts.out}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
