import {
  BIT_BEACH,
  BIT_FOREST,
  BIT_MOTORWAY,
  BIT_ROAD,
  BIT_TRAIL,
  BIT_URBAN,
  BIT_WATER,
} from "./sceneryGrid.js";
import { haversineDistance } from "./pathfinding.js";

const TRAIL_HIGHWAYS = new Set(["path", "footway", "track", "steps", "beach"]);
const UNPAVED_SURFACES = new Set([
  "gravel",
  "ground",
  "dirt",
  "unpaved",
  "grass",
  "sand",
  "woodchips",
  "bark",
]);
const MINOR_ROADS = new Set([
  "tertiary",
  "tertiary_link",
  "residential",
  "service",
  "unclassified",
  "living_street",
]);
const MAJOR_ROADS = new Set([
  "primary",
  "secondary",
  "primary_link",
  "secondary_link",
  "motorway",
  "trunk",
  "motorway_link",
  "trunk_link",
]);

function bearingDeg(a, b) {
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Score every reachable graph node by its local scenery and trail quality.
 * Returns a Map<nodeId, number> where higher is more scenic.
 */
export function computeNodeSceneryScores(nodeCoords, adjacency, sceneryGrid, preferences) {
  const scores = new Map();
  const wForest = (preferences?.forest ?? 7) * 1.4;
  const wWater = (preferences?.water ?? 5) * 1.7;
  const wBeach = (preferences?.water ?? 5) * 1.5;
  const wTrail = (preferences?.trail ?? 8) * 1.2;
  const pUrban = (preferences?.forest ?? 7) * 2.2;
  const pRoad = (preferences?.avoidRoads ?? 8) * 1.8;
  const pMotorway = (preferences?.avoidHighways ?? 10) * 3.0;
  const pMinor = (preferences?.avoidMinorRoads ?? 3) * 1.4;

  for (const [nodeId, coord] of nodeCoords.entries()) {
    const neighbors = adjacency.get(nodeId);
    if (!neighbors || neighbors.size === 0) continue;

    // Sample node + 4 cardinal offsets (75m) to reward being *inside* a scenic area
    const dLat = 75 / 111320;
    const dLng = 75 / (111320 * Math.max(Math.cos((coord.lat * Math.PI) / 180), 0.2));
    const samples = [
      sceneryGrid ? sceneryGrid.bitsAt(coord.lat, coord.lng) : 0,
      sceneryGrid ? sceneryGrid.bitsAt(coord.lat + dLat, coord.lng) : 0,
      sceneryGrid ? sceneryGrid.bitsAt(coord.lat - dLat, coord.lng) : 0,
      sceneryGrid ? sceneryGrid.bitsAt(coord.lat, coord.lng + dLng) : 0,
      sceneryGrid ? sceneryGrid.bitsAt(coord.lat, coord.lng - dLng) : 0,
    ];

    let forestHits = 0;
    let waterHits = 0;
    let beachHits = 0;
    let urbanHits = 0;
    let roadHits = 0;
    let mwayHits = 0;
    for (const bits of samples) {
      if (bits & BIT_FOREST) forestHits += 1;
      if (bits & BIT_WATER) waterHits += 1;
      if (bits & BIT_BEACH) beachHits += 1;
      if (bits & BIT_URBAN) urbanHits += 1;
      if (bits & BIT_ROAD) roadHits += 1;
      if (bits & BIT_MOTORWAY) mwayHits += 1;
    }

    let trailEdges = 0;
    let minorEdges = 0;
    let majorEdges = 0;
    for (const edge of neighbors.values()) {
      const hw = edge.highway || "";
      const surf = edge.surface || "";
      if (TRAIL_HIGHWAYS.has(hw) || UNPAVED_SURFACES.has(surf)) trailEdges += 1;
      else if (MAJOR_ROADS.has(hw)) majorEdges += 1;
      else if (MINOR_ROADS.has(hw)) minorEdges += 1;
    }
    const edgeCount = neighbors.size;
    const trailFrac = trailEdges / edgeCount;
    const minorFrac = minorEdges / edgeCount;
    const majorFrac = majorEdges / edgeCount;

    const score =
      (forestHits / 5) * wForest +
      (waterHits / 5) * wWater +
      (beachHits / 5) * wBeach +
      trailFrac * wTrail +
      ((samples[0] & BIT_TRAIL) ? 2 : 0) -
      (urbanHits / 5) * pUrban -
      (roadHits / 5) * pRoad -
      (mwayHits / 5) * pMotorway -
      minorFrac * pMinor -
      majorFrac * pRoad * 1.5;

    scores.set(nodeId, score);
  }
  return scores;
}

/**
 * Find the highest-scenery reachable node within radiusMeters of targetCoord.
 * Falls back to the nearest reachable node if none are within radiusMeters.
 */
export function findBestScenicNodeNear(
  targetCoord,
  radiusMeters,
  nodeCoords,
  nodeScores,
  excludeNodeId = null,
) {
  let bestId = null;
  let bestMetric = -Infinity;
  let nearestId = null;
  let nearestDist = Infinity;

  const latSpan = radiusMeters / 111320;
  const lngSpan = radiusMeters / (111320 * Math.max(Math.cos((targetCoord.lat * Math.PI) / 180), 0.2));

  for (const [nodeId, coord] of nodeCoords.entries()) {
    if (nodeId === excludeNodeId) continue;
    const dLat = Math.abs(coord.lat - targetCoord.lat);
    const dLng = Math.abs(coord.lng - targetCoord.lng);
    if (dLat <= latSpan && dLng <= lngSpan) {
      const dist = haversineDistance(targetCoord, coord);
      if (dist <= radiusMeters) {
        const scenery = nodeScores.get(nodeId) ?? 0;
        // Blend scenery strongly with slight preference for staying near target
        const metric = scenery - (dist / Math.max(radiusMeters, 1)) * 3.0;
        if (metric > bestMetric) {
          bestMetric = metric;
          bestId = nodeId;
        }
      }
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestId = nodeId;
      }
    }
  }
  if (bestId !== null) return bestId;
  if (nearestId !== null) return nearestId;

  // Full fallback if radius was empty
  for (const [nodeId, coord] of nodeCoords.entries()) {
    if (nodeId === excludeNodeId) continue;
    const dist = haversineDistance(targetCoord, coord);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestId = nodeId;
    }
  }
  return nearestId;
}

/**
 * Build diverse, feature-aware loop waypoint plans (2-anchor and 3-anchor loops)
 * seeded on the highest-scenery reachable nodes around `start`.
 */
export function buildScenicLoopPlans(
  start,
  targetMeters,
  nodeCoords,
  nodeScores,
  maxPlans = 28,
) {
  const numSectors = 12;
  const sectorWidth = 360 / numSectors;
  // Calibrated for winding forest/trail tortuosity (~1.35x):
  // 2-anchor 60° loop has perimeter ~3*R*1.35 ≈ 4.05*R, so ideal R ≈ 0.245 * targetMeters
  const rMin = Math.max(350, targetMeters * 0.14);
  const rMid = Math.max(600, targetMeters * 0.23);
  const rMax = Math.max(850, targetMeters * 0.32);

  // Best anchor per (sector, ring) where ring 0 = inner [rMin, rMid], ring 1 = outer [rMid, rMax]
  const buckets = Array.from({ length: numSectors }, () => [null, null]);

  for (const [nodeId, coord] of nodeCoords.entries()) {
    const dist = haversineDistance(start, coord);
    if (dist < rMin || dist > rMax) continue;
    const ring = dist < rMid ? 0 : 1;
    const brg = bearingDeg(start, coord);
    const sector = Math.floor(brg / sectorWidth) % numSectors;
    const score = nodeScores.get(nodeId) ?? 0;
    const cur = buckets[sector][ring];
    if (!cur || score > cur.score) {
      buckets[sector][ring] = { nodeId, coord, dist, brg, sector, ring, score };
    }
  }

  const plans = [];
  const seenKeys = new Set();
  const addPlan = (waypoints, priority, tag, primarySector) => {
    const key = waypoints.map((w) => w.nodeId).join("-");
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    plans.push({
      waypoints: waypoints.map((w) => w.coord),
      priority,
      tag,
      primarySector,
    });
  };

  // 1. 2-anchor scenic loops across all 12 sectors (ensuring full 360° coverage)
  // Pair sector s with s+2 (60° apart) and s+3 (90° apart) on both inner and outer rings
  for (let s = 0; s < numSectors; s += 1) {
    const sNext2 = (s + 2) % numSectors;
    const sNext3 = (s + 3) % numSectors;
    for (const ring of [1, 0]) {
      const a = buckets[s][ring] || buckets[s][1 - ring];
      const b2 = buckets[sNext2][ring] || buckets[sNext2][1 - ring];
      const b3 = buckets[sNext3][ring] || buckets[sNext3][1 - ring];
      if (a && b2 && a.nodeId !== b2.nodeId) {
        addPlan([a, b2], (a.score + b2.score) * 0.5 + (ring === 1 ? 2 : 0), `2a-60-s${s}-r${ring}`, s);
      }
      if (a && b3 && a.nodeId !== b3.nodeId) {
        addPlan([a, b3], (a.score + b3.score) * 0.5 + (ring === 1 ? 1.5 : 0), `2a-90-s${s}-r${ring}`, s);
      }
    }
  }

  // 2. 3-anchor scenic arcs (s -> s+1 (outer) -> s+2) for natural curved loops around lakes/forests
  for (let s = 0; s < numSectors; s += 1) {
    const a = buckets[s][0] || buckets[s][1];
    const b = buckets[(s + 1) % numSectors][1] || buckets[(s + 1) % numSectors][0];
    const c = buckets[(s + 2) % numSectors][0] || buckets[(s + 2) % numSectors][1];
    if (a && b && c && a.nodeId !== b.nodeId && b.nodeId !== c.nodeId && a.nodeId !== c.nodeId) {
      addPlan([a, b, c], (a.score + b.score + c.score) / 3 + 2.5, `3a-arc-s${s}`, s);
    }
  }

  // Round-robin across all 12 sectors so every compass direction is represented,
  // while picking the highest-scenery plans within each sector first.
  const bySector = Array.from({ length: numSectors }, () => []);
  for (const plan of plans) {
    bySector[plan.primarySector].push(plan);
  }
  for (const list of bySector) {
    list.sort((x, y) => y.priority - x.priority);
  }

  const selected = [];
  // Pass 1: best plan from every sector (guarantees full 360° coverage)
  for (let s = 0; s < numSectors; s += 1) {
    if (bySector[s].length > 0 && selected.length < maxPlans) {
      selected.push(bySector[s].shift());
    }
  }
  // Pass 2: fill remaining slots with highest-priority remaining plans across all sectors
  const remaining = bySector.flat().sort((x, y) => y.priority - x.priority);
  for (const plan of remaining) {
    if (selected.length >= maxPlans) break;
    selected.push(plan);
  }
  return selected;
}
