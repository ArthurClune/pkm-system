// pattern: Imperative Shell
// The property suite's own setup (vitest.props.config.ts). Every property
// gives way to the vitest worker between examples (giveWay.ts), so a long
// run cannot fail the gate on the worker's RPC timeout.
import * as fc from "fast-check";
import { makeGiveWay } from "./giveWay";

fc.installGlobalPlugin(fc.beforeEach(makeGiveWay()));
