const R = 6371008.8;
const RAD = Math.PI / 180;

export function haversineM(a, b) {
  const dl = (b[0] - a[0]) * RAD;
  const dn = (b[1] - a[1]) * RAD;
  const s =
    Math.sin(dl / 2) ** 2 +
    Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function cumulativeMeters(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i += 1) {
    cum.push(cum[i - 1] + haversineM(pts[i - 1], pts[i]));
  }
  return cum;
}

function fmtPt(p) {
  return p ? `[${p[0].toFixed(5)},${p[1].toFixed(5)}]` : "null";
}

/**
 * Pure timeline cut engine shared by index.html and tools/cut_harness.mjs.
 * Returns { ok, pts?, anchorIdx?, branch?, error?, suggest? }.
 */
export async function cutRouteRange(pts, idxA, idxB, { routeSegment, onDebug, wrap = false } = {}) {
  const log = (m) => onDebug?.(m);
  if (!Array.isArray(pts) || pts.length < 3) {
    return { ok: false, error: "Ruten er for kort til at klippe." };
  }
  const maxIdx = pts.length - 1;
  const cum = cumulativeMeters(pts);
  let lo = Math.max(0, Math.min(maxIdx, Math.min(idxA, idxB)));
  let hi = Math.max(0, Math.min(maxIdx, Math.max(idxA, idxB)));
  const beforeKm = (cum[maxIdx] / 1000).toFixed(3);

  const spanM = wrap ? cum[lo] + (cum[maxIdx] - cum[hi]) : cum[hi] - cum[lo];
  log(
    `CUT start: A=${idxA} B=${idxB} wrap=${wrap} -> lo=${lo}..hi=${hi}/${maxIdx} span=${Math.round(spanM)}m direct=${Math.round(haversineM(pts[lo], pts[hi]))}m loPt=${fmtPt(pts[lo])} hiPt=${fmtPt(pts[hi])}`,
  );
  if (hi <= lo || (!wrap && hi - lo >= maxIdx - 1) || (wrap && hi - lo < 2)) {
    log(`ABORT: invalid range lo=${lo} hi=${hi} maxIdx=${maxIdx} wrap=${wrap}`);
    return { ok: false, error: "Ugyldigt interval." };
  }

  // 0) Wrap cut across start/end: keep pts[lo..hi], replace [hi..end..start..lo]
  if (wrap) {
    const keep = pts.slice(lo, hi + 1);
    if (keep.length < 3) {
      log("REJECT: <3 pts kept");
      return { ok: false, error: "Kan ikke klippe hele ruten væk." };
    }
    if (haversineM(pts[hi], pts[lo]) < 35) {
      const newPts = [...keep, pts[lo]];
      const afterKm = (cumulativeMeters(newPts).at(-1) / 1000).toFixed(3);
      log(`BRANCH wrap-direct-stitch: direct=${Math.round(haversineM(pts[hi], pts[lo]))}m -> newPts=${newPts.length}`);
      log(`DONE: ${pts.length}->${newPts.length} pts, ${beforeKm}->${afterKm}km`);
      return { ok: true, pts: newPts, anchorIdx: 0, branch: "wrap-direct-stitch" };
    }
    if (typeof routeSegment !== "function") {
      return { ok: false, error: "Mangler routing-funktion til at sy B og A sammen." };
    }
    const avoided = [...pts.slice(hi), ...pts.slice(0, lo + 1)];
    const patch = await routeSegment(
      [
        { lat: pts[hi][0], lng: pts[hi][1] },
        { lat: pts[lo][0], lng: pts[lo][1] },
      ],
      avoided,
      log,
    );
    let patchM = 0;
    for (let i = 1; i < patch.length; i += 1) patchM += haversineM(patch[i - 1], patch[i]);
    const unchanged = Math.abs(patchM - spanM) < 15 && Math.abs(patch.length - avoided.length) <= 3;
    log(`BRANCH wrap-ors-patch: patchPts=${patch.length} patchM=${Math.round(patchM)}m oldSpanM=${Math.round(spanM)}m unchanged=${unchanged}`);
    if (unchanged) {
      return {
        ok: false,
        unchanged: true,
        error: "Der findes ingen kortere sti mellem B og A henover start.",
        suggest: { direct: { lo, hi, wrap: true, m: Math.round(haversineM(pts[hi], pts[lo])) } },
      };
    }
    const newPts = [...pts.slice(lo, hi), ...patch];
    const afterKm = (cumulativeMeters(newPts).at(-1) / 1000).toFixed(3);
    log(`DONE: ${pts.length}->${newPts.length} pts, ${beforeKm}->${afterKm}km`);
    return { ok: true, pts: newPts, anchorIdx: 0, branch: "wrap-ors-patch" };
  }

  // 1) Trimming from the start (lo === 0): move start to hi, and trim matching return stem at the end if present
  if (lo === 0) {
    const span = cum[hi] - cum[0];
    const maxLook = Math.min(cum[maxIdx] * 0.4, Math.max(1200, span * 2.5));
    let endIdx = maxIdx;
    let bestD = 35;
    for (let i = maxIdx; i > hi + 2 && cum[maxIdx] - cum[i] <= maxLook; i -= 1) {
      const d = haversineM(pts[hi], pts[i]);
      if (d < bestD) {
        bestD = d;
        endIdx = i;
      }
    }
    const newPts = pts.slice(hi, endIdx + 1);
    log(`BRANCH trim-start: endIdx=${endIdx}/${maxIdx} (bestD=${bestD < 35 ? Math.round(bestD) + "m" : "none"}) -> newPts=${newPts.length}`);
    if (newPts.length < 3) {
      log("REJECT: <3 pts");
      return { ok: false, error: "Kan ikke klippe hele ruten væk." };
    }
    const afterKm = (cumulativeMeters(newPts).at(-1) / 1000).toFixed(3);
    log(`DONE: ${pts.length}->${newPts.length} pts, ${beforeKm}->${afterKm}km`);
    return { ok: true, pts: newPts, anchorIdx: 0, branch: "trim-start" };
  }

  // 2) Trimming to the end (hi === maxIdx): move end to lo, and trim matching outbound stem at the start if present
  if (hi === maxIdx) {
    const span = cum[maxIdx] - cum[lo];
    const maxLook = Math.min(cum[maxIdx] * 0.4, Math.max(1200, span * 2.5));
    let startIdx = 0;
    let bestD = 35;
    for (let i = 0; i < lo - 2 && cum[i] <= maxLook; i += 1) {
      const d = haversineM(pts[lo], pts[i]);
      if (d < bestD) {
        bestD = d;
        startIdx = i;
      }
    }
    const newPts = pts.slice(startIdx, lo + 1);
    log(`BRANCH trim-end: startIdx=${startIdx} (bestD=${bestD < 35 ? Math.round(bestD) + "m" : "none"}) -> newPts=${newPts.length}`);
    if (newPts.length < 3) {
      log("REJECT: <3 pts");
      return { ok: false, error: "Kan ikke klippe hele ruten væk." };
    }
    const afterKm = (cumulativeMeters(newPts).at(-1) / 1000).toFixed(3);
    log(`DONE: ${pts.length}->${newPts.length} pts, ${beforeKm}->${afterKm}km`);
    return { ok: true, pts: newPts, anchorIdx: newPts.length - 1, branch: "trim-end" };
  }

  // 3) Out-and-back auto-complete: if user highlighted A->B of an A->B->A' spur (or B->A'), include matching half
  if (haversineM(pts[lo], pts[hi]) >= 35) {
    const span = cum[hi] - cum[lo];
    const maxLook = Math.max(80, span * 1.45);
    let mirrorHi = -1;
    let bestFwd = 35;
    for (let i = hi + 1; i <= maxIdx && cum[i] - cum[hi] <= maxLook; i += 1) {
      const d = haversineM(pts[lo], pts[i]);
      if (d < bestFwd) {
        bestFwd = d;
        mirrorHi = i;
      }
    }
    let mirrorLo = -1;
    let bestBack = 35;
    for (let i = lo - 1; i >= 0 && cum[lo] - cum[i] <= maxLook; i -= 1) {
      const d = haversineM(pts[i], pts[hi]);
      if (d < bestBack) {
        bestBack = d;
        mirrorLo = i;
      }
    }
    if (mirrorHi >= 0 && (mirrorLo < 0 || bestFwd <= bestBack)) {
      log(`MIRROR-FWD: extended hi ${hi}->${mirrorHi} (d=${Math.round(bestFwd)}m)`);
      hi = mirrorHi;
    } else if (mirrorLo >= 0) {
      log(`MIRROR-BACK: extended lo ${lo}->${mirrorLo} (d=${Math.round(bestBack)}m)`);
      lo = mirrorLo;
    }
  }

  // 4) Single-step expansion so selecting 1 edge actually removes that edge
  if (hi === lo + 1) {
    if (hi < maxIdx) hi += 1;
    else if (lo > 0) lo -= 1;
    log(`SINGLE-STEP expand -> lo=${lo}..hi=${hi}`);
  }

  // 5) Direct pinch-off if endpoints are already within 35 m
  if (haversineM(pts[lo], pts[hi]) < 35) {
    const newPts = [...pts.slice(0, lo + 1), ...pts.slice(hi)];
    log(`BRANCH direct-stitch: direct=${Math.round(haversineM(pts[lo], pts[hi]))}m -> newPts=${newPts.length}`);
    if (newPts.length < 3) {
      log("REJECT: <3 pts");
      return { ok: false, error: "Kan ikke klippe hele ruten væk." };
    }
    const afterKm = (cumulativeMeters(newPts).at(-1) / 1000).toFixed(3);
    log(`DONE: ${pts.length}->${newPts.length} pts, ${beforeKm}->${afterKm}km`);
    return { ok: true, pts: newPts, anchorIdx: lo, branch: "direct-stitch" };
  }

  // 6) Patch via routing engine (avoiding the cut segment)
  if (typeof routeSegment !== "function") {
    return { ok: false, error: "Mangler routing-funktion til at sy A og B sammen." };
  }
  const patch = await routeSegment(
    [
      { lat: pts[lo][0], lng: pts[lo][1] },
      { lat: pts[hi][0], lng: pts[hi][1] },
    ],
    pts.slice(lo, hi + 1),
    log,
  );
  let patchM = 0;
  for (let i = 1; i < patch.length; i += 1) patchM += haversineM(patch[i - 1], patch[i]);
  const oldSpanM = cum[hi] - cum[lo];
  const unchanged = Math.abs(patchM - oldSpanM) < 15 && Math.abs(patch.length - (hi - lo + 1)) <= 2;
  log(`BRANCH ors-patch: patchPts=${patch.length} patchM=${Math.round(patchM)}m oldSpanM=${Math.round(oldSpanM)}m unchanged=${unchanged}`);

  if (unchanged) {
    const maxSearch = cum[maxIdx] * 0.45;
    let sugLo = -1;
    let sugHi = -1;
    let bestD = 35;
    for (let i = hi + 1; i <= maxIdx && cum[i] - cum[lo] <= maxSearch; i += 1) {
      const d = haversineM(pts[lo], pts[i]);
      if (d < bestD) {
        bestD = d;
        sugLo = lo;
        sugHi = i;
      }
    }
    if (sugHi < 0) {
      for (let i = lo - 1; i >= 0 && cum[hi] - cum[i] <= maxSearch; i -= 1) {
        const d = haversineM(pts[i], pts[hi]);
        if (d < bestD) {
          bestD = d;
          sugLo = i;
          sugHi = hi;
        }
      }
    }
    const directM = Math.round(haversineM(pts[lo], pts[hi]));
    if (sugLo >= 0 && sugHi > sugLo) {
      log(`UNCHANGED -> suggest closed loop ${sugLo}..${sugHi} (d=${Math.round(bestD)}m)`);
      return {
        ok: false,
        unchanged: true,
        error: `Ingen kortere sti mellem A og B — men ruten danner en lukket sløjfe fra ${(cum[sugLo] / 1000).toFixed(1)} til ${(cum[sugHi] / 1000).toFixed(1)} km.`,
        suggest: {
          loop: { a: sugLo, b: sugHi, kmA: cum[sugLo] / 1000, kmB: cum[sugHi] / 1000 },
          direct: { lo, hi, m: directM },
        },
      };
    }
    log("UNCHANGED -> no closed loop found");
    return {
      ok: false,
      unchanged: true,
      error: "Der findes ingen kortere sti mellem A og B på kortet.",
      suggest: { direct: { lo, hi, m: directM } },
    };
  }

  const newPts = [...pts.slice(0, lo), ...patch, ...pts.slice(hi + 1)];
  const afterKm = (cumulativeMeters(newPts).at(-1) / 1000).toFixed(3);
  log(`DONE: ${pts.length}->${newPts.length} pts, ${beforeKm}->${afterKm}km`);
  return { ok: true, pts: newPts, anchorIdx: lo, branch: "ors-patch" };
}
