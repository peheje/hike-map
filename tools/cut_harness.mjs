#!/usr/bin/env node
/**
 * CLI harness to load a GPX file and run the exact same timeline cut logic
 * (js/routeCut.js + js/ors.js) used by index.html.
 *
 * Usage:
 *   node tools/cut_harness.mjs <gpx-path> <A>:<B> [<A2>:<B2> ...] [--out output.gpx]
 *   node tools/cut_harness.mjs <gpx-path> <A> <B> [--out output.gpx]
 */
import fs from "fs";
import path from "path";
import { cumulativeMeters, cutRouteRange, haversineM } from "../js/routeCut.js";
import { routeOrsSegment } from "../js/ors.js";

function readApiKey() {
  for (const name of ["heigit-api-key", ".heigit"]) {
    const p = path.resolve(name);
    if (fs.existsSync(p)) {
      const k = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "").trim().split(/\r?\n/)[0].trim();
      if (k) return k;
    }
  }
  return process.env.HEIGIT_API_KEY || null;
}

function loadGpxPoints(filePath) {
  const xml = fs.readFileSync(filePath, "utf8");
  return [...xml.matchAll(/lat="([^"]+)"\s+lon="([^"]+)"/g)].map((m) => [+m[1], +m[2]]);
}

function writeGpx(filePath, pts, name = "klippet-rute") {
  const body = pts
    .map((p) => `    <trkpt lat="${p[0].toFixed(6)}" lon="${p[1].toFixed(6)}"/>`)
    .join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Vandrekort-Harness" xmlns="http://www.topografix.com/GPX/1/1">\n<trk>\n  <name>${name}</name>\n  <trkseg>\n${body}\n  </trkseg>\n</trk>\n</gpx>\n`;
  fs.writeFileSync(filePath, xml, "utf8");
}

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error("Usage: node tools/cut_harness.mjs <gpx-path> <A>:<B> [...] [--out out.gpx]");
  process.exit(1);
}

const gpxPath = args[0];
let outPath = null;
let wrapFlag = false;
const cuts = [];
for (let i = 1; i < args.length; i += 1) {
  if (args[i] === "--out" && args[i + 1]) {
    outPath = args[++i];
  } else if (args[i] === "--wrap") {
    wrapFlag = true;
  } else if (args[i].includes(":")) {
    const [a, b] = args[i].split(":").map(Number);
    cuts.push([a, b]);
  } else if (i + 1 < args.length && !args[i + 1].startsWith("--") && !args[i + 1].includes(":")) {
    cuts.push([Number(args[i]), Number(args[++i])]);
  }
}

const apiKey = readApiKey();
let pts = loadGpxPoints(gpxPath);
const cum0 = cumulativeMeters(pts);
console.log(
  `Loaded ${path.basename(gpxPath)}: ${pts.length} pts, ${(cum0.at(-1) / 1000).toFixed(3)} km, startEnd=${Math.round(haversineM(pts[0], pts.at(-1)))}m | apiKey=${apiKey ? "present" : "missing"}`,
);

for (let c = 0; c < cuts.length; c += 1) {
  const [a, b] = cuts[c];
  console.log(`\n=== Cut #${c + 1}: A=${a} B=${b} ===`);
  const res = await cutRouteRange(pts, a, b, {
    wrap: wrapFlag,
    routeSegment: apiKey
      ? (waypoints, avoidPts, onDebug) => routeOrsSegment(apiKey, waypoints, undefined, avoidPts, onDebug)
      : null,
    onDebug: (m) => console.log(" ", m),
  });
  if (res.ok) {
    pts = res.pts;
    const cum = cumulativeMeters(pts);
    console.log(
      `  OK (${res.branch}): now ${pts.length} pts, ${(cum.at(-1) / 1000).toFixed(3)} km, startEnd=${Math.round(haversineM(pts[0], pts.at(-1)))}m`,
    );
  } else {
    console.log(`  NOT APPLIED: ${res.error}`);
    if (res.suggest) console.log("  SUGGEST:", JSON.stringify(res.suggest));
  }
}

if (outPath) {
  writeGpx(outPath, pts, path.basename(outPath, ".gpx"));
  console.log(`\nSaved result to ${outPath}`);
}
