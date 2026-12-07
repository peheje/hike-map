import { registerHooks } from "node:module";

const URL_TO_PKG = new Map([
  ["https://esm.sh/@turf/turf@7.2.0", "@turf/turf"],
  ["https://esm.sh/rbush@4.0.1", "rbush"],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const mapped = URL_TO_PKG.get(specifier);
    if (mapped) {
      return nextResolve(mapped, context);
    }
    return nextResolve(specifier, context);
  },
});
