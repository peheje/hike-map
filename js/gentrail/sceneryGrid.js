function distanceMeters(p1, p2) {
  const radius = 6371000;
  const dLat = ((p2.lat - p1.lat) * Math.PI) / 180;
  const dLon = ((p2.lng - p1.lng) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((p1.lat * Math.PI) / 180) *
      Math.cos((p2.lat * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return radius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export const BIT_FOREST = 1 << 0;
export const BIT_WATER = 1 << 1;
export const BIT_BEACH = 1 << 2;
export const BIT_TRAIL = 1 << 3;
export const BIT_ROAD = 1 << 4;
export const BIT_MOTORWAY = 1 << 5;
export const BIT_MINOR_ROAD = 1 << 6;
export const BIT_URBAN = 1 << 7;

const CATEGORY_CONFIG = {
  forest: { bit: BIT_FOREST, dilateCells: 1 },
  water: { bit: BIT_WATER, dilateCells: 2 },
  beach: { bit: BIT_BEACH, dilateCells: 2 },
  trail: { bit: BIT_TRAIL, dilateCells: 1 },
  road: { bit: BIT_ROAD, dilateCells: 1 },
  motorway: { bit: BIT_MOTORWAY, dilateCells: 3 },
  minorRoad: { bit: BIT_MINOR_ROAD, dilateCells: 0 },
  urban: { bit: BIT_URBAN, dilateCells: 0 },
};

const DEFAULT_CELL_METERS = 50;

export class SceneryGrid {
  constructor(refLat, cellMeters = DEFAULT_CELL_METERS) {
    this.cellMeters = cellMeters;
    this.latScale = 111320 / cellMeters;
    this.lngScale = (111320 * Math.max(Math.cos((refLat * Math.PI) / 180), 0.2)) / cellMeters;
    this.cells = new Map();
    this.presentBits = 0;
  }

  latToY(lat) {
    return Math.floor(lat * this.latScale);
  }

  lngToX(lng) {
    return Math.floor(lng * this.lngScale);
  }

  cellKey(x, y) {
    // Pack two signed 24-bit ints into a safe JS number key (fast Map lookups, no string allocs)
    return (x + 8388608) * 16777216 + (y + 8388608);
  }

  markCell(x, y, bit) {
    const key = this.cellKey(x, y);
    const prev = this.cells.get(key) || 0;
    if ((prev & bit) === 0) {
      this.cells.set(key, prev | bit);
    }
  }

  markCellWithDilation(x, y, bit, dilate) {
    if (dilate <= 0) {
      this.markCell(x, y, bit);
      return;
    }
    const r2 = dilate * dilate + 0.5;
    for (let dx = -dilate; dx <= dilate; dx += 1) {
      for (let dy = -dilate; dy <= dilate; dy += 1) {
        if (dx * dx + dy * dy <= r2) {
          this.markCell(x + dx, y + dy, bit);
        }
      }
    }
  }

  rasterizeRingSegment(ring, bit, dilate) {
    for (let i = 1; i < ring.length; i += 1) {
      const [lng1, lat1] = ring[i - 1];
      const [lng2, lat2] = ring[i];
      const x1 = lng1 * this.lngScale;
      const y1 = lat1 * this.latScale;
      const x2 = lng2 * this.lngScale;
      const y2 = lat2 * this.latScale;
      const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 1.25));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const cx = Math.floor(x1 + (x2 - x1) * t);
        const cy = Math.floor(y1 + (y2 - y1) * t);
        this.markCellWithDilation(cx, cy, bit, dilate);
      }
    }
  }

  rasterizePolygonRings(rings, bit, dilate) {
    if (!rings || !rings.length) return;
    const outer = rings[0];
    if (!outer || outer.length < 3) return;

    // 1. Rasterize boundaries (with optional dilation)
    for (const ring of rings) {
      this.rasterizeRingSegment(ring, bit, dilate);
    }

    // 2. Scanline fill interior of polygon (handling holes via even-odd rule across all rings)
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of outer) {
      const y = pt[1] * this.latScale;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const yStart = Math.floor(minY);
    const yEnd = Math.floor(maxY);
    // Guard against pathological giant polygons
    if (yEnd - yStart > 2000) return;

    const scaledRings = rings.map((ring) =>
      ring.map(([lng, lat]) => [lng * this.lngScale, lat * this.latScale]),
    );

    const xs = [];
    for (let y = yStart; y <= yEnd; y += 1) {
      const scanY = y + 0.5;
      xs.length = 0;
      for (const ring of scaledRings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
          const [xi, yi] = ring[i];
          const [xj, yj] = ring[j];
          if ((yi > scanY) !== (yj > scanY)) {
            const intersectX = xi + ((scanY - yi) * (xj - xi)) / (yj - yi);
            xs.push(intersectX);
          }
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xStart = Math.floor(xs[k]);
        const xEnd = Math.floor(xs[k + 1]);
        for (let x = xStart; x <= xEnd; x += 1) {
          this.markCell(x, y, bit);
        }
      }
    }
  }

  addFeature(osmFeature) {
    const cfg = CATEGORY_CONFIG[osmFeature?.category];
    if (!cfg || !osmFeature.feature?.geometry) return;
    const { bit, dilateCells } = cfg;
    const { type, coordinates } = osmFeature.feature.geometry;
    this.presentBits |= bit;

    if (type === "Point") {
      this.markCellWithDilation(this.lngToX(coordinates[0]), this.latToY(coordinates[1]), bit, dilateCells);
    } else if (type === "LineString") {
      this.rasterizeRingSegment(coordinates, bit, dilateCells);
    } else if (type === "MultiLineString") {
      for (const line of coordinates) {
        this.rasterizeRingSegment(line, bit, dilateCells);
      }
    } else if (type === "Polygon") {
      this.rasterizePolygonRings(coordinates, bit, dilateCells);
    } else if (type === "MultiPolygon") {
      for (const poly of coordinates) {
        this.rasterizePolygonRings(poly, bit, dilateCells);
      }
    }
  }

  bitsAt(lat, lng) {
    return this.cells.get(this.cellKey(this.lngToX(lng), this.latToY(lat))) || 0;
  }

  hasCategory(bit) {
    return (this.presentBits & bit) !== 0;
  }
}

export function buildSceneryGrid(osmFeatures, refLat = null, cellMeters = DEFAULT_CELL_METERS) {
  let lat = refLat;
  if (lat === null || !Number.isFinite(lat)) {
    for (const f of osmFeatures) {
      const g = f?.feature?.geometry;
      if (!g) continue;
      if (g.type === "Point") { lat = g.coordinates[1]; break; }
      if (g.type === "LineString" && g.coordinates[0]) { lat = g.coordinates[0][1]; break; }
      if (g.type === "Polygon" && g.coordinates[0]?.[0]) { lat = g.coordinates[0][0][1]; break; }
      if (g.type === "MultiPolygon" && g.coordinates[0]?.[0]?.[0]) { lat = g.coordinates[0][0][0][1]; break; }
    }
    if (lat === null || !Number.isFinite(lat)) lat = 56;
  }

  const grid = new SceneryGrid(lat, cellMeters);
  for (const f of osmFeatures) {
    grid.addFeature(f);
  }
  return grid;
}

/**
 * Bake scenery bitmasks directly onto every routing graph edge so A* can
 * naturally prefer forest, water, and beach corridors and avoid urban/motorway zones.
 */
export function enrichGraphWithScenery(adjacency, nodeCoords, sceneryGrid) {
  if (!sceneryGrid) return;
  for (const [u, neighbors] of adjacency.entries()) {
    const a = nodeCoords.get(u);
    if (!a) continue;
    for (const [v, edge] of neighbors.entries()) {
      const b = nodeCoords.get(v);
      if (!b) continue;
      const midLat = (a.lat + b.lat) * 0.5;
      const midLng = (a.lng + b.lng) * 0.5;
      edge.scenery = sceneryGrid.bitsAt(midLat, midLng);
    }
  }
}

/**
 * Sample a route every stepMeters and return fraction-of-route coverage (0..1)
 * for every scenery bit in O(routeLength / stepMeters).
 */
export function analyzeRouteSceneryCoverage(coordinates, sceneryGrid, stepMeters = 50) {
  if (!coordinates || coordinates.length < 2 || !sceneryGrid) {
    return {
      sampleCount: 0,
      forest: 0,
      water: 0,
      beach: 0,
      trail: 0,
      road: 0,
      motorway: 0,
      minorRoad: 0,
      urban: 0,
    };
  }

  let sampleCount = 0;
  let forest = 0;
  let water = 0;
  let beach = 0;
  let trail = 0;
  let road = 0;
  let motorway = 0;
  let minorRoad = 0;
  let urban = 0;

  const tally = (lat, lng) => {
    const bits = sceneryGrid.bitsAt(lat, lng);
    sampleCount += 1;
    if (bits & BIT_FOREST) forest += 1;
    if (bits & BIT_WATER) water += 1;
    if (bits & BIT_BEACH) beach += 1;
    if (bits & BIT_TRAIL) trail += 1;
    if (bits & BIT_ROAD) road += 1;
    if (bits & BIT_MOTORWAY) motorway += 1;
    if (bits & BIT_MINOR_ROAD) minorRoad += 1;
    if (bits & BIT_URBAN) urban += 1;
  };

  tally(coordinates[0].lat, coordinates[0].lng);
  let carry = 0;
  for (let i = 1; i < coordinates.length; i += 1) {
    const a = coordinates[i - 1];
    const b = coordinates[i];
    const segLen = distanceMeters(a, b);
    if (segLen <= 0) continue;
    let offset = stepMeters - carry;
    while (offset <= segLen) {
      const t = offset / segLen;
      tally(a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t);
      offset += stepMeters;
    }
    carry = segLen - (offset - stepMeters);
  }

  const inv = sampleCount > 0 ? 1 / sampleCount : 0;
  return {
    sampleCount,
    forest: forest * inv,
    water: water * inv,
    beach: beach * inv,
    trail: trail * inv,
    road: road * inv,
    motorway: motorway * inv,
    minorRoad: minorRoad * inv,
    urban: urban * inv,
  };
}
