import { scoreDistance } from "./distanceScore.js";
import { scoreLoopQuality } from "./loopQualityScore.js";
import { scoreRepetitionPenalty } from "./repetitionPenalty.js";
import { SCORING_WEIGHTS } from "../config.js";
import {
  analyzeRouteSceneryCoverage,
  BIT_BEACH,
  BIT_FOREST,
  BIT_MOTORWAY,
  BIT_ROAD,
  BIT_WATER,
  buildSceneryGrid,
} from "../sceneryGrid.js";
import { roadMetadataMeters, trailMetadataMetrics } from "../trailMetadata.js";

function concaveScore(fraction, fullAt, exponent = 0.75) {
  if (fraction <= 0) return 0;
  return Math.round(100 * Math.min(1, Math.pow(fraction / fullAt, exponent)));
}

export class DefaultRouteScorer {
  async score(route, context) {
    const { osmFeatures, preferences } = context;
    const sceneryGrid =
      context.sceneryGrid ||
      buildSceneryGrid(osmFeatures, route.coordinates?.[0]?.lat ?? null);
    const cov = analyzeRouteSceneryCoverage(route.coordinates, sceneryGrid, 50);
    const distMeters = Math.max(route.distanceMeters || 0, 1);

    const { ratio: trailMetaRatio, trailWayMeters, unpavedMeters } =
      trailMetadataMetrics(route);
    const onMajorRoadRatio = roadMetadataMeters(route, "road") / distMeters;
    const onMotorwayRatio = roadMetadataMeters(route, "motorway") / distMeters;
    const onMinorRoadRatio = roadMetadataMeters(route, "minorRoad") / distMeters;

    const forestValue = sceneryGrid.hasCategory(BIT_FOREST)
      ? concaveScore(cov.forest, 0.75, 0.75)
      : 0;
    const waterValue = sceneryGrid.hasCategory(BIT_WATER)
      ? concaveScore(cov.water, 0.45, 0.7)
      : 0;
    const beachValue = sceneryGrid.hasCategory(BIT_BEACH)
      ? concaveScore(cov.beach, 0.3, 0.75)
      : 0;
    const trailValue = Math.round(
      Math.min(100, trailMetaRatio * 65 + cov.trail * 35),
    );

    const roadPenaltyValue = Math.round(
      Math.min(
        100,
        (onMajorRoadRatio * 4.0 +
          Math.max(0, cov.road - onMajorRoadRatio) * 1.4) *
          100,
      ),
    );
    const motorwayPenaltyValue = Math.round(
      Math.min(100, (onMotorwayRatio * 8.0 + cov.motorway * 3.0) * 100),
    );
    const minorRoadPenaltyValue = Math.round(
      Math.min(100, onMinorRoadRatio * 140),
    );
    const urbanPenaltyValue = Math.round(Math.min(100, cov.urban * 130));

    const presentVariety = [];
    if (cov.forest >= 0.08) presentVariety.push("forest");
    if (cov.water >= 0.05) presentVariety.push("water");
    if (cov.beach >= 0.03) presentVariety.push("beach");
    if (cov.trail >= 0.2 || trailMetaRatio >= 0.2) presentVariety.push("trail");
    const varietyValue = Math.min(100, presentVariety.length * 25);

    const components = {
      distanceMatchScore: scoreDistance(
        route.distanceMeters,
        context.targetDistanceMeters,
      ),
      loopQualityScore: scoreLoopQuality(route),
      forestScore: {
        value: forestValue,
        weightedPoints: 0,
        explanation: `${Math.round(cov.forest * 100)}% of route in/near forest or green areas.`,
      },
      waterScore: {
        value: waterValue,
        weightedPoints: 0,
        explanation: `${Math.round(cov.water * 100)}% of route near water, lakes, streams, or coastline.`,
      },
      beachScore: {
        value: beachValue,
        weightedPoints: 0,
        explanation: `${Math.round(cov.beach * 100)}% of route near beaches.`,
      },
      gravelTrailScore: {
        value: trailValue,
        weightedPoints: 0,
        explanation:
          trailWayMeters + unpavedMeters > 0
            ? `${Math.round(trailMetaRatio * 100)}% trail/unpaved surface; ${Math.round(cov.trail * 100)}% near OSM paths.`
            : `${Math.round(cov.trail * 100)}% of route near OSM trails/paths.`,
      },
      roadPenalty: {
        value: roadPenaltyValue,
        weightedPoints: 0,
        explanation: `${Math.round(onMajorRoadRatio * 100)}% on primary/secondary roads; ${Math.round(cov.road * 100)}% nearby.`,
      },
      motorwayPenalty: {
        value: motorwayPenaltyValue,
        weightedPoints: 0,
        explanation: sceneryGrid.hasCategory(BIT_MOTORWAY)
          ? `${Math.round(cov.motorway * 100)}% of route near motorway/trunk roads.`
          : "No motorway/trunk roads nearby.",
      },
      minorRoadPenalty: {
        value: minorRoadPenaltyValue,
        weightedPoints: 0,
        explanation: `${Math.round(onMinorRoadRatio * 100)}% of route on paved minor roads/streets.`,
      },
      repetitionPenalty: scoreRepetitionPenalty(
        route,
        context.repetitionMetrics,
      ),
      urbanPenalty: {
        value: urbanPenaltyValue,
        weightedPoints: 0,
        explanation: `${Math.round(cov.urban * 100)}% of route inside urban/residential landuse.`,
      },
      varietyScore: {
        value: varietyValue,
        weightedPoints: 0,
        explanation: `${presentVariety.length} scenic types: ${presentVariety.join(", ") || "none"}.`,
      },
    };

    const positiveWeights = {
      distanceMatchScore: SCORING_WEIGHTS.positive.distanceMatchScore,
      loopQualityScore: SCORING_WEIGHTS.positive.loopQualityScore,
      forestScore:
        SCORING_WEIGHTS.positive.forestBase +
        preferences.forest * SCORING_WEIGHTS.positive.forestMultiplier,
      waterScore:
        SCORING_WEIGHTS.positive.waterBase +
        preferences.water * SCORING_WEIGHTS.positive.waterMultiplier,
      beachScore: sceneryGrid.hasCategory(BIT_BEACH)
        ? preferences.water * SCORING_WEIGHTS.positive.beachMultiplier
        : 0,
      gravelTrailScore:
        SCORING_WEIGHTS.positive.gravelTrailBase +
        preferences.trail * SCORING_WEIGHTS.positive.gravelTrailMultiplier,
      varietyScore: SCORING_WEIGHTS.positive.varietyScore,
    };
    let positive = 0;
    let maximum = 0;
    for (const [key, weight] of Object.entries(positiveWeights)) {
      const component = components[key];
      component.weightedPoints = (component.value / 100) * weight;
      positive += component.weightedPoints;
      maximum += weight;
    }

    const roadWeight =
      preferences.avoidRoads * SCORING_WEIGHTS.negative.roadMultiplier;
    const motorwayWeight =
      preferences.avoidHighways * SCORING_WEIGHTS.negative.motorwayMultiplier;
    const minorRoadWeight =
      preferences.avoidMinorRoads *
      SCORING_WEIGHTS.negative.minorRoadMultiplier;
    const repetitionWeight =
      preferences.avoidRepetitions *
      SCORING_WEIGHTS.negative.repetitionMultiplier;
    const urbanWeight =
      Math.max(preferences.forest, 7) * SCORING_WEIGHTS.negative.urbanMultiplier;
    components.roadPenalty.weightedPoints =
      -(components.roadPenalty.value / 100) * roadWeight;
    components.motorwayPenalty.weightedPoints =
      -(components.motorwayPenalty.value / 100) * motorwayWeight;
    components.minorRoadPenalty.weightedPoints =
      -(components.minorRoadPenalty.value / 100) * minorRoadWeight;
    components.repetitionPenalty.weightedPoints =
      -(components.repetitionPenalty.value / 100) * repetitionWeight;
    components.urbanPenalty.weightedPoints =
      -(components.urbanPenalty.value / 100) * urbanWeight;
    let total = Math.round(
      Math.max(
        0,
        Math.min(
          100,
          ((positive +
            components.roadPenalty.weightedPoints +
            components.motorwayPenalty.weightedPoints +
            components.minorRoadPenalty.weightedPoints +
            components.repetitionPenalty.weightedPoints +
            components.urbanPenalty.weightedPoints) /
            maximum) *
            100,
        ),
      ),
    );
    if (
      preferences.avoidRepetitions >= SCORING_WEIGHTS.repetitionCap.threshold &&
      components.repetitionPenalty.value >
        SCORING_WEIGHTS.repetitionCap.penaltyThreshold
    ) {
      total = Math.min(
        total,
        SCORING_WEIGHTS.repetitionCap.baseMaxScore -
          preferences.avoidRepetitions *
            SCORING_WEIGHTS.repetitionCap.preferenceMultiplier,
      );
    }

    const warnings = [];
    if (
      components.distanceMatchScore.value <
      SCORING_WEIGHTS.warnings.distanceMatchThreshold
    )
      warnings.push("Distance misses target");
    if (
      components.loopQualityScore.value <
      SCORING_WEIGHTS.warnings.loopQualityThreshold
    )
      warnings.push("Poor loop shape");
    if (
      components.roadPenalty.value >
      SCORING_WEIGHTS.warnings.roadPenaltyThreshold
    )
      warnings.push("Close to major roads");
    if (
      components.motorwayPenalty.value >
      SCORING_WEIGHTS.warnings.motorwayPenaltyThreshold
    )
      warnings.push("Close to motorway or trunk road");
    if (
      components.repetitionPenalty.value >
      SCORING_WEIGHTS.warnings.repetitionPenaltyThreshold
    ) {
      warnings.push("Substantial backtracking");
    }
    if (
      preferences.forest >= SCORING_WEIGHTS.warnings.urbanForestThreshold &&
      components.urbanPenalty.value >
        SCORING_WEIGHTS.warnings.urbanPenaltyThreshold
    ) {
      warnings.push("Mostly urban surroundings");
    }
    if (!context.featureDataAvailable) warnings.push("OSM context unavailable");
    if (!Object.keys(route.metadata.surfaceMeters).length) {
      warnings.push("Limited surface metadata");
    }

    return { total, components, warnings };
  }
}
