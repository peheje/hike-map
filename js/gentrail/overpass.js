import { lineString, multiPolygon, point, polygon } from "https://esm.sh/@turf/turf@7.2.0";
import {
  buildMultipolygonCoordinates,
  stitchClosedRings,
} from "./osmGeometry.js";
import { buildFeatureQuery, buildLightweightFeatureQuery, categoriesFor } from "./osmQuery.js";

const OVERPASS_ENDPOINTS = [
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter",
  "https://maps.vk.com/osm/tools/overpass/api/interpreter",
];
const RESPONSE_TIMEOUT_MS = typeof window === "undefined" ? 45000 : 15000;
const WAVE_SIZE = 2;
const BBOX_CACHE_MAX = 6;
const IDB_NAME = "vandrekort-osm-cache";
const IDB_STORE = "regions";
const IDB_MAX_ENTRIES = 24;
const IDB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LAST_OK_KEY = "vk_overpass_last_ok";
const bboxCache = [];
let persistentCacheAdapter = null;

export function setPersistentCacheAdapter(adapter) {
  persistentCacheAdapter = adapter || null;
}

export function clearMemoryBboxCache() {
  bboxCache.length = 0;
}

function boundsContains(outer, inner) {
  return (
    outer[0] <= inner[0] &&
    outer[1] <= inner[1] &&
    outer[2] >= inner[2] &&
    outer[3] >= inner[3]
  );
}

function openCacheDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function loadFromPersistentCache(bounds) {
  if (persistentCacheAdapter?.load) {
    try {
      const match = await persistentCacheAdapter.load(bounds);
      if (match?.raw) {
        const features = (match.raw.elements ?? []).flatMap(toOsmFeatures);
        return { bounds: match.bounds || [...bounds], features, raw: match.raw };
      }
    } catch {
      return null;
    }
    return null;
  }
  const db = await openCacheDb();
  if (!db) return null;
  try {
    const entries = await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    const now = Date.now();
    // Prefer newest non-expired region that contains requested bounds
    const match = entries
      .filter((e) => e && Array.isArray(e.bounds) && now - e.savedAt < IDB_TTL_MS && boundsContains(e.bounds, bounds))
      .sort((a, b) => b.savedAt - a.savedAt)[0];
    if (!match) return null;
    const raw = { elements: match.elements || [] };
    const features = raw.elements.flatMap(toOsmFeatures);
    return { bounds: match.bounds, features, raw };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

async function saveToPersistentCache(bounds, raw) {
  if (persistentCacheAdapter?.save) {
    try {
      await persistentCacheAdapter.save(bounds, raw);
    } catch {
      // Ignore adapter errors
    }
    return;
  }
  const db = await openCacheDb();
  if (!db) return;
  try {
    const key = bounds.map((v) => v.toFixed(4)).join(",");
    const entry = { key, bounds: [...bounds], savedAt: Date.now(), elements: raw.elements || [] };
    await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.put(entry);
      const allReq = store.getAll();
      allReq.onsuccess = () => {
        const all = (allReq.result || []).sort((a, b) => b.savedAt - a.savedAt);
        const now = Date.now();
        for (let i = 0; i < all.length; i += 1) {
          if (i >= IDB_MAX_ENTRIES || now - all[i].savedAt >= IDB_TTL_MS) {
            store.delete(all[i].key);
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore storage quota or private-mode errors
  } finally {
    db.close();
  }
}

function orderedEndpoints() {
  let lastOk = null;
  try {
    lastOk = localStorage.getItem(LAST_OK_KEY);
  } catch {}
  if (!lastOk || !OVERPASS_ENDPOINTS.includes(lastOk)) return [...OVERPASS_ENDPOINTS];
  return [lastOk, ...OVERPASS_ENDPOINTS.filter((ep) => ep !== lastOk)];
}

function rememberWorkingEndpoint(endpoint) {
  try {
    localStorage.setItem(LAST_OK_KEY, endpoint);
  } catch {}
}

async function raceWave(endpoints, query, signal, waveIndex, totalWaves, onEndpointAttempt) {
  const waveCtrl = new AbortController();
  const abortWave = () => waveCtrl.abort(signal?.reason ?? new DOMException("Generation cancelled", "AbortError"));
  signal?.addEventListener("abort", abortWave, { once: true });

  onEndpointAttempt?.({
    attempt: waveIndex + 1,
    total: totalWaves,
    endpoint: endpoints[0],
    endpoints,
  });

  try {
    const winner = await Promise.any(
      endpoints.map(async (endpoint) => {
        const raw = await fetchOsmJson(endpoint, query, waveCtrl.signal, () => {
          onEndpointAttempt?.({
            attempt: waveIndex + 1,
            total: totalWaves,
            endpoint,
            endpoints,
            responded: true,
          });
        });
        return { endpoint, raw };
      }),
    );
    waveCtrl.abort(new DOMException("Faster server responded", "AbortError"));
    return winner;
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err;
    const errors = err instanceof AggregateError ? err.errors : [err];
    throw errors[errors.length - 1] || err;
  } finally {
    signal?.removeEventListener("abort", abortWave);
  }
}

export async function fetchOsmFeatures(bounds, signal, onEndpointAttempt) {
  const memHit = bboxCache.find((entry) => boundsContains(entry.bounds, bounds));
  if (memHit) {
    onEndpointAttempt?.({ cached: true });
    return { features: memHit.features, raw: memHit.raw };
  }

  const diskHit = await loadFromPersistentCache(bounds);
  if (diskHit) {
    bboxCache.unshift(diskHit);
    if (bboxCache.length > BBOX_CACHE_MAX) bboxCache.pop();
    onEndpointAttempt?.({ cached: true });
    return { features: diskHit.features, raw: diskHit.raw };
  }

  const endpoints = orderedEndpoints();
  const waves = [];
  for (let i = 0; i < endpoints.length; i += WAVE_SIZE) {
    waves.push(endpoints.slice(i, i + WAVE_SIZE));
  }

  const queries = [
    { label: "fast", query: buildFeatureQuery(bounds) },
    { label: "highways", query: buildLightweightFeatureQuery(bounds) },
  ];
  let lastError = null;

  for (const { query } of queries) {
    for (let waveIndex = 0; waveIndex < waves.length; waveIndex += 1) {
      try {
        signal?.throwIfAborted();
        const { endpoint, raw } = await raceWave(
          waves[waveIndex],
          query,
          signal,
          waveIndex,
          waves.length,
          onEndpointAttempt,
        );
        rememberWorkingEndpoint(endpoint);
        const features = (raw.elements ?? []).flatMap(toOsmFeatures);
        const entry = { bounds: [...bounds], features, raw };
        bboxCache.unshift(entry);
        if (bboxCache.length > BBOX_CACHE_MAX) bboxCache.pop();
        saveToPersistentCache(bounds, raw);
        return { features, raw };
      } catch (err) {
        if (signal?.aborted) throw err;
        console.warn(`Overpass wave ${waveIndex + 1} failed, trying next:`, err.message || err);
        lastError = err;
      }
    }
  }

  throw new Error(`Kunne ikke hente kortdata fra Overpass-serverne. Seneste fejl: ${lastError ? lastError.message : "Ukendt"}`);
}

async function fetchOsmJson(endpoint, query, sourceSignal, onResponse) {
  sourceSignal?.throwIfAborted();
  const controller = new AbortController();
  const abortFromSource = () => controller.abort(
    sourceSignal?.reason ?? new DOMException("Generation cancelled", "AbortError"),
  );
  sourceSignal?.addEventListener("abort", abortFromSource, { once: true });
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Map server did not start responding within 15 seconds", "TimeoutError"));
  }, RESPONSE_TIMEOUT_MS);

  try {
    const headers = {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    };
    if (typeof window === "undefined") {
      headers["User-Agent"] = "hike-map-benchmark/1.0 (https://github.com/hike-map)";
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Overpass failed with HTTP ${response.status}: ${text.slice(0, 160)}`);
    }
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      const text = await response.text();
      throw new Error(`Overpass returned non-JSON (HTTP ${response.status}): ${text.slice(0, 160)}`);
    }
    onResponse?.();

    const raw = await response.json();
    if (raw.remark && (!raw.elements || !raw.elements.length)) {
      throw new Error(raw.remark);
    }
    return raw;
  } catch (error) {
    if (timedOut) {
      throw new DOMException("Map server did not start responding within 15 seconds", "TimeoutError");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    sourceSignal?.removeEventListener("abort", abortFromSource);
  }
}

function toOsmFeatures(element) {
  const tags = element.tags ?? {};
  const categories = categoriesFor(tags);
  if (!categories.length) return [];

  if (element.type === "node" && element.lat != null && element.lon != null) {
    return categories.map((category) => ({
      id: `${element.type}/${element.id}/${category}`,
      category,
      tags,
      feature: point([element.lon, element.lat]),
    }));
  }

  const feature = featureForElement(element, categories);
  if (!feature) return [];

  return categories.map((category) => ({
    id: `${element.type}/${element.id}/${category}`,
    category,
    tags,
    feature,
  }));
}

function featureForElement(element, categories) {
  const relationFeature = featureForRelation(element, categories);
  if (relationFeature) return relationFeature;

  const coordinates = element.geometry?.map((value) => [value.lon, value.lat]) ?? [];
  if (coordinates.length < 2) return null;
  const isClosed =
    coordinates.length >= 4 &&
    coordinates[0][0] === coordinates[coordinates.length - 1][0] &&
    coordinates[0][1] === coordinates[coordinates.length - 1][1];
  const usePolygon =
    isClosed &&
    categories.some((category) =>
      ["forest", "water", "beach", "urban"].includes(category),
    );

  return usePolygon ? polygon([coordinates]) : lineString(coordinates);
}

function featureForRelation(element, categories) {
  if (element.type !== "relation") return null;
  const members = (element.members ?? []).filter((member) => member.type === "way");
  const pathsForRole = (role) =>
    members
      .filter((member) =>
        role === "inner" ? member.role === "inner" : member.role !== "inner",
      )
      .map((member) => member.geometry?.map((value) => [value.lon, value.lat]) ?? [])
      .filter((coordinates) => coordinates.length >= 2);
  const outerPaths = pathsForRole("outer");

  const isArea = categories.some((category) =>
    ["forest", "water", "beach", "urban"].includes(category),
  );
  if (!isArea) {
    const rings = stitchClosedRings(outerPaths);
    return rings.length ? lineString(rings[0]) : null;
  }

  const polygons = buildMultipolygonCoordinates(
    outerPaths,
    pathsForRole("inner"),
  );
  return polygons.length ? multiPolygon(polygons) : null;
}
