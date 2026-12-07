import {
  maximumRepeatedRatio,
  usesStrictRepetitionFiltering,
} from "./repetitionPolicy.js";
import { destinationPoint, lineFromLatLng, repetitionMetrics } from "./geo.js";
import { fetchOsmFeatures } from "./overpass.js";
import { AnalysisWorkerClient } from "./AnalysisWorkerClient.js";
import { addWalkableWayToGraph } from "./routingGraph.js";
import { haversineDistance, runAStar } from "./pathfinding.js";
import { buildIntersectionCrossoverPaths } from "./crossover.js";
import { pruneDeadEnds } from "./graphPruning.js";
import { addBeachWalkingToGraph } from "./beachRouting.js";
import { removeImmediateBacktracks } from "./pathCleanup.js";
import { findNearestRoutingNode } from "./routingSnap.js";
import { yieldToBrowser } from "./cooperativeYield.js";
import { buildSceneryGrid, enrichGraphWithScenery } from "./sceneryGrid.js";
import {
  buildScenicLoopPlans,
  computeNodeSceneryScores,
  findBestScenicNodeNear,
} from "./scenicAnchors.js";
import { DefaultRouteScorer } from "./scoring/scoreRoute.js";
import { routesAreTooSimilar } from "./routeDiversity.js";

const ROUTE_COLORS = ["#ef6c3e", "#35a878", "#4c7fe8", "#b66de0", "#e5aa2f"];

export async function generateHikes(
  settings,
  onProgress,
  signal,
) {
  const worker = new AnalysisWorkerClient();
  const abortWorker = () => worker.terminate();
  signal?.addEventListener("abort", abortWorker, { once: true });
  try {
    return await generateHikesWithWorker(
      settings,
      worker,
      onProgress,
      signal,
    );
  } finally {
    signal?.removeEventListener("abort", abortWorker);
    worker.terminate("Generation finished");
  }
}

async function generateHikesWithWorker(
  settings,
  worker,
  onProgress,
  signal,
) {
  const startedAt = performance.now();
  const elapsed = () => ((performance.now() - startedAt) / 1000).toFixed(1);
  const reportProgress = (status, percent, phase) => {
    onProgress?.(status, {
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      phase,
    });
  };
  const targetMeters = settings.targetDistanceKm * 1000;
  const strictRepetitionFiltering = usesStrictRepetitionFiltering(
    settings.preferences.avoidRepetitions,
  );
  const targetPoolSize = strictRepetitionFiltering
    ? settings.candidateCount + 2
    : settings.candidateCount;
  const repetitionLimit = maximumRepeatedRatio(
    settings.preferences.avoidRepetitions,
  );

  const start = settings.start;
  const viaPoints = Array.isArray(settings.viaPoints) ? settings.viaPoints : [];
  const visitedCells = settings.visitedCells instanceof Set
    ? settings.visitedCells
    : Array.isArray(settings.visitedCells) && settings.visitedCells.length > 0
      ? new Set(settings.visitedCells)
      : null;

  // Bounding box covering start + any via-points, with padding covering target distance
  const allPins = [start, ...viaPoints];
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const pin of allPins) {
    minLat = Math.min(minLat, pin.lat);
    maxLat = Math.max(maxLat, pin.lat);
    minLng = Math.min(minLng, pin.lng);
    maxLng = Math.max(maxLng, pin.lng);
  }
  let pinPerimeter = 0;
  for (let i = 0; i < allPins.length; i++) {
    pinPerimeter += haversineDistance(allPins[i], allPins[(i + 1) % allPins.length]);
  }
  const slackMeters = Math.max(0, targetMeters - pinPerimeter * 1.2);
  const searchRadius = viaPoints.length > 0
    ? Math.max(900, Math.min(targetMeters * 0.42, slackMeters * 0.5 + 900))
    : Math.max(1000, targetMeters * 0.45);
  const midLat = (minLat + maxLat) * 0.5;
  const latPadding = searchRadius / 111320;
  const lngPadding =
    searchRadius /
    (111320 * Math.max(Math.cos((midLat * Math.PI) / 180), 0.2));
  const bbox = [
    minLng - lngPadding,
    minLat - latPadding,
    maxLng + lngPadding,
    maxLat + latPadding,
  ];

  reportProgress("Henter lokale stier fra OpenStreetMap…", 4, "fetch");
  const overpassStartedAt = performance.now();
  let osmResult;
  try {
    osmResult = await fetchOsmFeatures(bbox, signal, ({ cached, attempt, total, endpoint, endpoints, responded }) => {
      if (cached) {
        reportProgress("Bruger lokale kortdata fra cache…", 10, "fetch");
        return;
      }
      const host = endpoint ? new URL(endpoint).hostname : "";
      const hosts = Array.isArray(endpoints)
        ? endpoints.map((u) => new URL(u).hostname).join(" & ")
        : host;
      reportProgress(
        responded
          ? `Henter kortdata fra ${host}…`
          : attempt === 1
          ? `Kontakter kortservere (${hosts})…`
          : `Prøver reserve-servere ${attempt}/${total} (${hosts})…`,
        3 + attempt * 2,
        "fetch",
      );
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Kunne ikke hente kortdata fra OpenStreetMap: ${error.message}`, { cause: error });
  }
  const overpassElapsedMs = Math.round(performance.now() - overpassStartedAt);

  const osmFeatures = osmResult.features;
  const elements = osmResult.raw.elements ?? [];

  reportProgress("Building trail network graph...", 12, "graph");
  const graphBuildStartedAt = performance.now();
  const adjacency = new Map();
  const nodeCoords = new Map();

  for (let elementIndex = 0; elementIndex < elements.length; elementIndex += 1) {
    const el = elements[elementIndex];
    if (el.type === "way") {
      addWalkableWayToGraph(adjacency, nodeCoords, el, haversineDistance);
    }
    if (elementIndex > 0 && elementIndex % 250 === 0) {
      reportProgress(
        `Building trail network graph... ${elementIndex}/${elements.length}`,
        12 + (elementIndex / Math.max(elements.length, 1)) * 13,
        "graph",
      );
      await yieldToBrowser(signal);
    }
  }
  const beachRouting = settings.preferences.beachWalking
    ? addBeachWalkingToGraph(
        adjacency,
        nodeCoords,
        elements,
        haversineDistance,
      )
    : { beachCorridorCount: 0, connectorCount: 0 };
  await yieldToBrowser(signal);

  if (nodeCoords.size === 0) {
    throw new Error("No streets or trails found in this area. Please select another trailhead.");
  }

  const sceneryGrid = buildSceneryGrid(osmFeatures, start.lat);
  enrichGraphWithScenery(adjacency, nodeCoords, sceneryGrid);

  const prunedAdjacency = pruneDeadEnds(adjacency);
  const prunedNodeCoords = new Map();
  for (const nodeId of prunedAdjacency.keys()) {
    const coords = nodeCoords.get(nodeId);
    if (coords) {
      prunedNodeCoords.set(nodeId, coords);
    }
  }

  const snapGraph = prunedNodeCoords.size > 0 ? prunedNodeCoords : nodeCoords;
  const snapAdjacency = prunedNodeCoords.size > 0 ? prunedAdjacency : adjacency;

  const startSnap = findNearestRoutingNode(
    nodeCoords,
    start,
    adjacency,
    haversineDistance,
  );
  const startNodeId = startSnap?.nodeId;
  if (startNodeId === undefined || startNodeId === null) {
    throw new Error("Could not find a walkable path near this trailhead.");
  }

  const reachableAdjacency = getReachableSubGraph(snapAdjacency, startNodeId);
  const reachableNodeCoords = new Map();
  for (const nodeId of reachableAdjacency.keys()) {
    const coords = nodeCoords.get(nodeId);
    if (coords) {
      reachableNodeCoords.set(nodeId, coords);
    }
  }

  const finalSnapGraph = reachableNodeCoords.size > 0 ? reachableNodeCoords : snapGraph;
  const finalSnapAdjacency = reachableAdjacency.size > 0 ? reachableAdjacency : snapAdjacency;
  const nodeSceneryScores = computeNodeSceneryScores(
    finalSnapGraph,
    finalSnapAdjacency,
    sceneryGrid,
    settings.preferences,
  );
  const graphBuildElapsedMs = Math.round(performance.now() - graphBuildStartedAt);

  const candidateRoutes = [];
  const initialRoutingStartedAt = performance.now();

  if (viaPoints.length > 0) {
    // Route loops that pass through every user-selected via-point in order
    const baseRoute = routeThroughWaypoints(
      startNodeId,
      viaPoints,
      finalSnapGraph,
      finalSnapAdjacency,
      nodeCoords,
      adjacency,
      settings.preferences,
      visitedCells,
    );
    if (baseRoute) {
      candidateRoutes.push({
        ...baseRoute,
        candidateId: `via-direct-${Date.now()}`,
        waypoints: [...viaPoints],
        freeIndices: [],
      });
    }

    const baseDist = baseRoute?.distanceMeters ?? pinPerimeter * 1.25;
    const extraDist = Math.max(0, targetMeters - baseDist);
    const plans = buildViaWaypointPlans(start, viaPoints, extraDist);

    for (let idx = 0; idx < plans.length; idx++) {
      signal?.throwIfAborted();
      reportProgress(
        `Routing candidate ${idx + 1}/${plans.length}... (${elapsed()}s)`,
        27 + (idx / Math.max(plans.length, 1)) * 28,
        "routing",
      );
      await yieldToBrowser(signal);

      const plan = plans[idx];
      const route = routeThroughWaypoints(
        startNodeId,
        plan.waypoints,
        finalSnapGraph,
        finalSnapAdjacency,
        nodeCoords,
        adjacency,
        settings.preferences,
        visitedCells,
      );
      if (route) {
        candidateRoutes.push({
          ...route,
          candidateId: `via-${idx}-${Date.now()}`,
          waypoints: plan.waypoints,
          freeIndices: plan.freeIndices,
        });
      }
    }
  } else {
    // Hybrid scenic seeding:
    // 1. 8 compass directions × 2 calibrated radii, each checkpoint snapped to the highest-scenery node nearby
    // 2. Top 6 feature-aware 3-anchor / 2-anchor scenic arcs from buildScenicLoopPlans
    const scenicPlans = [];
    const baseR = targetMeters / 4.1;
    const directions = [0, 45, 90, 135, 180, 225, 270, 315];
    const snapRadius = Math.max(250, Math.min(750, baseR * 0.32));

    for (const dir of directions) {
      for (const { rMult, spread } of [
        { rMult: 0.82, spread: 38 },
        { rMult: 1.12, spread: 26 },
      ]) {
        const R = baseR * rMult;
        const rawC1 = destinationPoint(start, R, dir - spread);
        const rawC2 = destinationPoint(start, R, dir + spread);
        const n1 = findBestScenicNodeNear(rawC1, snapRadius, finalSnapGraph, nodeSceneryScores, startNodeId);
        const n2 = findBestScenicNodeNear(rawC2, snapRadius, finalSnapGraph, nodeSceneryScores, startNodeId);
        const c1 = (n1 !== null ? finalSnapGraph.get(n1) : null) || rawC1;
        const c2 = (n2 !== null ? finalSnapGraph.get(n2) : null) || rawC2;
        scenicPlans.push({
          waypoints: [c1, c2],
          tag: `compass-${dir}-${rMult}`,
        });
      }
    }

    const extraArcs = buildScenicLoopPlans(
      start,
      targetMeters,
      finalSnapGraph,
      nodeSceneryScores,
      8,
    );
    scenicPlans.push(...extraArcs);

    const totalInitial = scenicPlans.length;
    for (let idx = 0; idx < totalInitial; idx++) {
      signal?.throwIfAborted();
      reportProgress(
        `Routing scenic candidate ${idx + 1}/${totalInitial}... (${elapsed()}s)`,
        27 + (idx / Math.max(totalInitial, 1)) * 28,
        "routing",
      );
      await yieldToBrowser(signal);

      const plan = scenicPlans[idx];
      const route = routeThroughWaypoints(
        startNodeId,
        plan.waypoints,
        finalSnapGraph,
        finalSnapAdjacency,
        nodeCoords,
        adjacency,
        settings.preferences,
        visitedCells,
      );
      if (route) {
        candidateRoutes.push({
          ...route,
          candidateId: `scenic-${idx}-${plan.tag}-${Date.now()}`,
          waypoints: plan.waypoints,
        });
      }
    }
  }
  const initialRoutingElapsedMs = Math.round(performance.now() - initialRoutingStartedAt);

  if (candidateRoutes.length === 0) {
    throw new Error("Could not find any traversable loops. Try moving the starting point closer to roads/trails.");
  }

  reportProgress(`Analyzing initial candidates... (${elapsed()}s)`, 55, "analysis");
  const initialAnalysisStartedAt = performance.now();
  const initialAnalysis = await worker.analyzeRoutes({
    routes: candidateRoutes,
    existingRoutes: [],
    targetMeters,
    repetitionLimit,
  }, ({ completed, total }) => {
    reportProgress(
      `Analyzing initial candidates ${completed}/${total}... (${elapsed()}s)`,
      55 + (completed / Math.max(total, 1)) * 5,
      "analysis",
    );
  });
  let analysisElapsedMs = Math.round(performance.now() - initialAnalysisStartedAt);

  const initialPool = [...initialAnalysis.accepted, ...initialAnalysis.fallback];
  const initialScoringStartedAt = performance.now();
  const scoredInitial = await worker.scoreRoutes({
    routes: initialPool,
    osmFeatures,
    featureDataAvailable: true,
    settings,
    repetitionByRoute: initialAnalysis.repetitionByRoute,
  }, ({ completed, total }) => {
    reportProgress(
      `Scoring initial candidates ${completed}/${total}... (${elapsed()}s)`,
      60 + (completed / Math.max(total, 1)) * 10,
      "scoring",
    );
  });
  let scoringElapsedMs = Math.round(performance.now() - initialScoringStartedAt);

  // Sort initial candidates by score descending
  const sortedInitial = scoredInitial.selected.sort((a, b) => b.score.total - a.score.total);
  
  // Evolve top 4 seeds
  const topSeeds = sortedInitial.slice(0, 4);
  const evolvedCandidates = [];

  const totalEvolved = topSeeds.length * 2 + (topSeeds.length * (topSeeds.length - 1));
  let evCount = 0;

  const evolvedRoutingStartedAt = performance.now();
  if (viaPoints.length > 0) {
    // Evolve via-point seeds by mutating only their non-pinned exploration checkpoints
    const viaSeeds = topSeeds.filter(s => s.route.waypoints && s.route.freeIndices?.length > 0);
    const totalViaEvolved = viaSeeds.length * 2;
    for (let i = 0; i < viaSeeds.length; i++) {
      const seed = viaSeeds[i].route;
      for (let m = 0; m < 2; m++) {
        signal?.throwIfAborted();
        evCount++;
        reportProgress(
          `Evolving candidate ${evCount}/${totalViaEvolved}... (${elapsed()}s)`,
          70 + ((evCount - 1) / Math.max(totalViaEvolved, 1)) * 12,
          "evolution",
        );
        await yieldToBrowser(signal);

        const mutatedWaypoints = seed.waypoints.map((wp, idx) =>
          seed.freeIndices.includes(idx) ? mutatePoint(wp, 250) : wp,
        );
        const route = routeThroughWaypoints(
          startNodeId,
          mutatedWaypoints,
          finalSnapGraph,
          finalSnapAdjacency,
          nodeCoords,
          adjacency,
          settings.preferences,
          visitedCells,
        );
        if (route) {
          evolvedCandidates.push({
            ...route,
            candidateId: `via-evolved-${i}-${m}-${Date.now()}`,
            waypoints: mutatedWaypoints,
            freeIndices: seed.freeIndices,
          });
        }
      }
    }
  } else {
    // Multi-generation distance-steered + scenery-guided optimization
    const inlineScorer = new DefaultRouteScorer();
    const scoreInline = async (route) => {
      const rep = repetitionMetrics(route.geometry);
      const sc = await inlineScorer.score(route, {
        targetDistanceMeters: targetMeters,
        preferences: settings.preferences,
        osmFeatures,
        featureDataAvailable: true,
        repetitionMetrics: rep,
        sceneryGrid,
      });
      return { route, score: sc, rep };
    };

    const pickDiverseElites = (scoredPool, limit, includeScenicOffDistance = false) => {
      const ordered = [...scoredPool].sort((a, b) => b.score.total - a.score.total);
      const elites = [];
      for (const item of ordered) {
        if (elites.length >= limit) break;
        const tooClose = elites.some((e) => routesAreTooSimilar(e.route, item.route));
        if (!tooClose) elites.push(item);
      }
      if (includeScenicOffDistance) {
        // Also rescue up to 2 top-scenery routes that were penalized only for being off-distance,
        // so distance-steering can resize them onto targetMeters!
        const byScenery = [...scoredPool]
          .filter((item) => !elites.includes(item) && (item.score.components?.distanceMatchScore?.value ?? 100) < 70)
          .sort((a, b) => {
            const scA = (a.score.total || 0) + (100 - (a.score.components?.distanceMatchScore?.value ?? 100)) * 0.22;
            const scB = (b.score.total || 0) + (100 - (b.score.components?.distanceMatchScore?.value ?? 100)) * 0.22;
            return scB - scA;
          });
        let rescued = 0;
        for (const item of byScenery) {
          if (rescued >= 2) break;
          if (!elites.some((e) => routesAreTooSimilar(e.route, item.route))) {
            elites.push(item);
            rescued += 1;
          }
        }
      }
      if (elites.length < limit) {
        for (const item of ordered) {
          if (elites.length >= limit) break;
          if (!elites.includes(item)) elites.push(item);
        }
      }
      return elites;
    };

    // Keep full initial pool (not just top 12) so high-scenery off-distance routes can be rescued & resized
    let generationPool = [...sortedInitial];
    const GENERATIONS = 2;
    const ELITE_COUNT = 4;

    for (let gen = 0; gen < GENERATIONS; gen++) {
      const elites = pickDiverseElites(generationPool, ELITE_COUNT, gen === 0);
      const genOffspring = [];
      const mutateRadius = gen === 0 ? 550 : gen === 1 ? 350 : 220;

      for (let i = 0; i < elites.length; i++) {
        const seed = elites[i].route;
        const wps = seed.waypoints;
        if (!Array.isArray(wps) || wps.length < 2) continue;

        signal?.throwIfAborted();
        evCount++;
        reportProgress(
          `Refining loops (gen ${gen + 1}/${GENERATIONS})... (${elapsed()}s)`,
          70 + ((gen * ELITE_COUNT + i) / (GENERATIONS * ELITE_COUNT)) * 12,
          "evolution",
        );
        await yieldToBrowser(signal);

        // 1. Distance-steering mutation: scale waypoints radially toward targetMeters, snapped to best scenic node
        const distRatio = seed.distanceMeters / Math.max(targetMeters, 1);
        if (Math.abs(1 - distRatio) > 0.05) {
          const scale = Math.max(0.7, Math.min(1.42, Math.pow(1 / Math.max(distRatio, 0.35), 0.85)));
          const steeredWps = wps.map((wp) => {
            const d = haversineDistance(start, wp) * scale;
            const brg = bearingBetween(start, wp);
            const target = destinationPoint(start, d, brg);
            const bestId = findBestScenicNodeNear(target, 320, finalSnapGraph, nodeSceneryScores, startNodeId);
            return (bestId !== null ? finalSnapGraph.get(bestId) : null) || target;
          });
          const steeredRoute = routeThroughWaypoints(
            startNodeId,
            steeredWps,
            finalSnapGraph,
            finalSnapAdjacency,
            nodeCoords,
            adjacency,
            settings.preferences,
            visitedCells,
          );
          if (steeredRoute) {
            genOffspring.push({
              ...steeredRoute,
              candidateId: `evo-g${gen}-steer-${i}-${Date.now()}`,
              waypoints: steeredWps,
            });
          }
        }

        // 2. Scenic local mutation: perturb 1-2 waypoints toward a nearby high-scenery node
        const mutWps = wps.map((wp) => {
          const jittered = mutatePoint(wp, mutateRadius);
          const bestId = findBestScenicNodeNear(jittered, 300, finalSnapGraph, nodeSceneryScores, startNodeId);
          return (bestId !== null ? finalSnapGraph.get(bestId) : null) || jittered;
        });
        const mutRoute = routeThroughWaypoints(
          startNodeId,
          mutWps,
          finalSnapGraph,
          finalSnapAdjacency,
          nodeCoords,
          adjacency,
          settings.preferences,
          visitedCells,
        );
        if (mutRoute) {
          genOffspring.push({
            ...mutRoute,
            candidateId: `evo-g${gen}-scenic-${i}-${Date.now()}`,
            waypoints: mutWps,
          });
        }

        // 3. On gen 0, if a 2-waypoint elite is short of target, try inserting a scenic 3rd anchor
        if (gen === 0 && wps.length === 2 && distRatio < 0.95) {
          const mid = midpointBetween(wps[0], wps[1]);
          const outBrg = bearingBetween(start, mid);
          const pushDist = Math.max(300, (targetMeters - seed.distanceMeters) * 0.35);
          const pushed = destinationPoint(mid, pushDist, outBrg);
          const bestMidId = findBestScenicNodeNear(pushed, 450, finalSnapGraph, nodeSceneryScores, startNodeId);
          const thirdWp = (bestMidId !== null ? finalSnapGraph.get(bestMidId) : null) || pushed;
          const triWps = [wps[0], thirdWp, wps[1]];
          const triRoute = routeThroughWaypoints(
            startNodeId,
            triWps,
            finalSnapGraph,
            finalSnapAdjacency,
            nodeCoords,
            adjacency,
            settings.preferences,
            visitedCells,
          );
          if (triRoute) {
            genOffspring.push({
              ...triRoute,
              candidateId: `evo-g${gen}-insert3-${i}-${Date.now()}`,
              waypoints: triWps,
            });
          }
        }
      }

      // 4. Intersection crossover between top elite pairs (zero A* cost!)
      for (let i = 0; i < elites.length; i++) {
        for (let j = i + 1; j < elites.length; j++) {
          const offspring = performIntersectionCrossover(
            elites[i].route,
            elites[j].route,
            finalSnapAdjacency,
            nodeCoords,
            startNodeId,
          );
          for (let k = 0; k < offspring.length; k++) {
            const wpsA = elites[i].route.waypoints || [];
            const wpsB = elites[j].route.waypoints || [];
            genOffspring.push({
              ...offspring[k],
              candidateId: `evo-g${gen}-cross-${i}-${j}-${k}-${Date.now()}`,
              waypoints: wpsA.length && wpsB.length ? [wpsA[0], wpsB[wpsB.length - 1]] : wpsA,
            });
          }
        }
      }

      for (const child of genOffspring) {
        evolvedCandidates.push(child);
        const scoredChild = await scoreInline(child);
        generationPool.push(scoredChild);
      }
    }
  }
  const evolvedRoutingElapsedMs = Math.round(performance.now() - evolvedRoutingStartedAt);

  // Combine and run final selection
  const allCandidates = [...candidateRoutes, ...evolvedCandidates];

  reportProgress(`Filtering final loops... (${elapsed()}s)`, 82, "analysis");
  const finalAnalysisStartedAt = performance.now();
  const finalAnalysis = await worker.analyzeRoutes({
    routes: allCandidates,
    existingRoutes: [],
    targetMeters,
    repetitionLimit,
    filterSimilar: false,
  }, ({ completed, total }) => {
    reportProgress(
      `Filtering final loops ${completed}/${total}... (${elapsed()}s)`,
      82 + (completed / Math.max(total, 1)) * 5,
      "analysis",
    );
  });
  analysisElapsedMs += Math.round(performance.now() - finalAnalysisStartedAt);

  const acceptedRoutes = finalAnalysis.accepted;
  const fallbackRoutes = finalAnalysis.fallback;
  const repetitionByRoute = finalAnalysis.repetitionByRoute;

  const usableRoutes = [...acceptedRoutes];
  if (usableRoutes.length < targetPoolSize) {
    const remainingCount = targetPoolSize - usableRoutes.length;
    const sortedFallbacks = fallbackRoutes
      .filter(r => !usableRoutes.some(ur => ur.candidateId === r.candidateId))
      .sort((first, second) => {
        const distErr1 = Math.abs(first.distanceMeters - targetMeters) / targetMeters;
        const distErr2 = Math.abs(second.distanceMeters - targetMeters) / targetMeters;
        const rep1 = repetitionByRoute[first.candidateId]?.repeatedEdgeRatio ?? 0;
        const rep2 = repetitionByRoute[second.candidateId]?.repeatedEdgeRatio ?? 0;
        const score1 = distErr1 + rep1 * 1.5;
        const score2 = distErr2 + rep2 * 1.5;
        return score1 - score2;
      });
    usableRoutes.push(...sortedFallbacks.slice(0, remainingCount));
  }

  const finalScoringStartedAt = performance.now();
  const scored = await worker.scoreRoutes({
    routes: usableRoutes,
    osmFeatures,
    featureDataAvailable: true,
    settings,
    repetitionByRoute,
  }, ({ completed, total }) => {
    reportProgress(
      `Scoring final loops ${completed}/${total}... (${elapsed()}s)`,
      87 + (completed / Math.max(total, 1)) * 11,
      "scoring",
    );
  });
  scoringElapsedMs += Math.round(performance.now() - finalScoringStartedAt);

  const rejectedByDistance = finalAnalysis.rejectedByDistance;
  const rejectedByRepetition = finalAnalysis.rejectedByRepetition;
  const rejectedAsDuplicate = finalAnalysis.rejectedAsDuplicate + scored.rejectedAsDuplicate;
  const acceptedRouteIds = new Set(acceptedRoutes.map(({ candidateId }) => candidateId));
  const fallbackSelectedCount = scored.selected.filter(
    ({ route }) => !acceptedRouteIds.has(route.candidateId),
  ).length;
  const elapsedMs = Math.round(performance.now() - startedAt);
  reportProgress("Finalizing route options...", 100, "complete");

  return {
    routes: scored.selected.map((item, index) => ({
      ...item,
      color: ROUTE_COLORS[index % ROUTE_COLORS.length],
    })),
    trailhead: {
      requested: { ...start },
      snapped: { ...startSnap.coordinate },
      snapDistanceMeters: startSnap.distanceMeters,
    },
    debug: {
      attempted: allCandidates.length,
      routed: allCandidates.length,
      rejectedByDistance,
      rejectedByRepetition,
      rejectedAsDuplicate,
      searchBatches: 1,
      cleanCandidateCount: acceptedRoutes.length,
      fallbackSelectedCount,
      searchExhausted: true,
      overpassFeatureCount: osmFeatures.length,
      overpassError: null,
      routingErrors: [],
      initialRoutingElapsedMs,
      evolvedRoutingElapsedMs,
      routingElapsedMs: initialRoutingElapsedMs + evolvedRoutingElapsedMs,
      overpassElapsedMs,
      graphBuildElapsedMs,
      beachCorridorCount: beachRouting.beachCorridorCount,
      beachConnectorCount: beachRouting.connectorCount,
      analysisElapsedMs,
      scoringElapsedMs,
      elapsedMs,
      requestedTrailhead: { ...start },
      snappedTrailhead: { ...startSnap.coordinate },
      trailheadSnapDistanceMeters: Math.round(startSnap.distanceMeters),
    },
  };
}

function snapToNearestNode(nodeCoords, targetCoords, adjacency) {
  return findNearestRoutingNode(
    nodeCoords,
    targetCoords,
    adjacency,
    haversineDistance,
  )?.nodeId ?? null;
}

function mutatePoint(point, maxOffsetMeters) {
  const distance = Math.random() * maxOffsetMeters;
  const bearing = Math.random() * 360;
  return destinationPoint(point, distance, bearing);
}

function bearingBetween(a, b) {
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function midpointBetween(a, b) {
  return { lat: (a.lat + b.lat) * 0.5, lng: (a.lng + b.lng) * 0.5 };
}

function buildViaWaypointPlans(start, viaPoints, extraDist) {
  const plans = [];
  const cycle = [start, ...viaPoints, start];
  const legCount = cycle.length - 1;
  const baseOffset = Math.max(220, extraDist / 2.6);
  const multipliers = extraDist > 500 ? [0.55, 0.95, 1.35] : [0.45, 0.9];

  // 1. Insert a side-detour checkpoint on each leg (left & right)
  for (let leg = 0; leg < legCount; leg++) {
    const a = cycle[leg];
    const b = cycle[leg + 1];
    const mid = midpointBetween(a, b);
    const brg = bearingBetween(a, b);
    for (const side of [-90, 90]) {
      for (const mult of multipliers) {
        const detour = destinationPoint(mid, baseOffset * mult, brg + side);
        const waypoints = [...viaPoints];
        waypoints.splice(leg, 0, detour);
        plans.push({ waypoints, freeIndices: [leg] });
      }
    }
  }

  // 2. For a single via-point, also try extending beyond it in a fan
  if (viaPoints.length === 1 && extraDist > 300) {
    const v = viaPoints[0];
    const brg = bearingBetween(start, v);
    for (const angle of [-40, 0, 40]) {
      for (const mult of [0.7, 1.15]) {
        const ext = destinationPoint(v, baseOffset * mult, brg + angle);
        plans.push({ waypoints: [v, ext], freeIndices: [1] });
        plans.push({ waypoints: [ext, v], freeIndices: [0] });
      }
    }
  }

  // Cap at 24 diverse plans (evenly spaced if more)
  if (plans.length <= 24) return plans;
  const picked = [];
  for (let i = 0; i < 24; i++) {
    picked.push(plans[Math.floor((i * plans.length) / 24)]);
  }
  return picked;
}

function routeThroughWaypoints(
  startNodeId,
  waypoints,
  snapGraph,
  snapAdjacency,
  nodeCoords,
  adjacency,
  preferences,
  visitedCells = null,
) {
  const nodeIds = [startNodeId];
  for (const wp of waypoints) {
    const nid = snapToNearestNode(snapGraph, wp, snapAdjacency);
    if (nid === null || nid === undefined) return null;
    if (nid !== nodeIds[nodeIds.length - 1]) nodeIds.push(nid);
  }
  if (nodeIds.length < 2) return null;
  nodeIds.push(startNodeId);

  const traversedEdges = new Set();
  const fullPath = [];
  for (let leg = 0; leg < nodeIds.length - 1; leg++) {
    const from = nodeIds[leg];
    const to = nodeIds[leg + 1];
    if (from === to) continue;
    const seg = runAStar(
      adjacency,
      nodeCoords,
      from,
      to,
      leg === 0 ? null : traversedEdges,
      50.0,
      preferences,
      visitedCells,
    );
    if (!seg) return null;
    for (let i = 1; i < seg.length; i++) {
      traversedEdges.add(`${seg[i - 1]}-${seg[i]}`);
      traversedEdges.add(`${seg[i]}-${seg[i - 1]}`);
    }
    if (fullPath.length === 0) fullPath.push(...seg);
    else fullPath.push(...seg.slice(1));
  }

  return buildRouteFromNodePath(fullPath, adjacency, nodeCoords);
}

function routeLoop(startNodeId, c1, c2, snapGraph, snapAdjacency, nodeCoords, adjacency, preferences, visitedCells = null) {
  const n1 = snapToNearestNode(snapGraph, c1, snapAdjacency);
  const n2 = snapToNearestNode(snapGraph, c2, snapAdjacency);

  if (!n1 || !n2 || n1 === startNodeId || n2 === startNodeId || n1 === n2) {
    return null;
  }

  const p1 = runAStar(adjacency, nodeCoords, startNodeId, n1, null, 50.0, preferences, visitedCells);
  if (!p1) return null;

  const traversedEdges = new Set();
  for (let i = 1; i < p1.length; i++) {
    traversedEdges.add(`${p1[i-1]}-${p1[i]}`);
    traversedEdges.add(`${p1[i]}-${p1[i-1]}`);
  }

  const p2 = runAStar(adjacency, nodeCoords, n1, n2, traversedEdges, 50.0, preferences, visitedCells);
  if (!p2) return null;

  for (let i = 1; i < p2.length; i++) {
    traversedEdges.add(`${p2[i-1]}-${p2[i]}`);
    traversedEdges.add(`${p2[i]}-${p2[i-1]}`);
  }

  const p3 = runAStar(adjacency, nodeCoords, n2, startNodeId, traversedEdges, 50.0, preferences, visitedCells);
  if (!p3) return null;

  const nodePath = [...p1, ...p2.slice(1), ...p3.slice(1)];
  return buildRouteFromNodePath(nodePath, adjacency, nodeCoords);
}

function buildRouteFromNodePath(nodePath, adjacency, nodeCoords) {
  const cleanedNodePath = removeImmediateBacktracks(nodePath);
  if (cleanedNodePath.length < 2) return null;
  const coords = cleanedNodePath.map((id) => nodeCoords.get(id));
  if (coords.some((coordinate) => !coordinate)) return null;

  let distanceMeters = 0;
  const surfaceMeters = {};
  const wayTypeMeters = {};

  for (let i = 1; i < cleanedNodePath.length; i++) {
    const u = cleanedNodePath[i - 1];
    const v = cleanedNodePath[i];
    const dist = haversineDistance(nodeCoords.get(u), nodeCoords.get(v));
    distanceMeters += dist;

    const edge = adjacency.get(u)?.get(v);
    if (!edge) return null;
    const highway = edge.highway || "unknown";
    const surface = edge.surface || "unknown";
    wayTypeMeters[highway] = (wayTypeMeters[highway] ?? 0) + dist;
    surfaceMeters[surface] = (surfaceMeters[surface] ?? 0) + dist;
  }

  const durationSeconds = distanceMeters / 1.25;
  const geometry = lineFromLatLng(coords);

  return {
    nodePath: cleanedNodePath,
    coordinates: coords,
    geometry,
    distanceMeters,
    durationSeconds,
    metadata: {
      surfaceMeters,
      wayTypeMeters,
    }
  };
}

function performIntersectionCrossover(routeA, routeB, adjacency, nodeCoords, startNodeId) {
  if (!routeA.nodePath || !routeB.nodePath) return [];

  const offspring = [];
  const childPaths = buildIntersectionCrossoverPaths(
    routeA.nodePath,
    routeB.nodePath,
    startNodeId,
  );
  for (const childPath of childPaths) {
    const route = buildRouteFromNodePath(childPath, adjacency, nodeCoords);
    if (route?.distanceMeters > 0) offspring.push(route);
  }

  return offspring;
}

function getReachableSubGraph(adjacency, startNodeId) {
  const reachable = new Set();
  const queue = [startNodeId];
  reachable.add(startNodeId);

  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    const neighbors = adjacency.get(u);
    if (!neighbors) continue;
    for (const v of neighbors.keys()) {
      if (!reachable.has(v)) {
        reachable.add(v);
        queue.push(v);
      }
    }
  }

  const subGraph = new Map();
  for (const nodeId of reachable) {
    const neighbors = adjacency.get(nodeId);
    if (neighbors) {
      subGraph.set(nodeId, new Map(neighbors));
    }
  }
  return subGraph;
}
