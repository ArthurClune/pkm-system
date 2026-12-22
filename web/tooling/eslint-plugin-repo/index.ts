// pattern: Imperative Shell
// ESLint rules specific to this repo that are not about brands, kept apart
// from the brand plugin so its registry and type analysis stay one concern.
import { fcAwaited } from "./fcAwaited.ts";
import { selectKeysLiteral } from "./selectKeysLiteral.ts";
import { tsExpectErrorInProbe } from "./tsExpectErrorInProbe.ts";

export default {
  rules: {
    "fc-awaited": fcAwaited,
    "select-keys-literal": selectKeysLiteral,
    "ts-expect-error-in-probe": tsExpectErrorInProbe,
  },
};
