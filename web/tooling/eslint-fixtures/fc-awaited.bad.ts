import * as fc from "fast-check";
import { assert as check } from "fast-check";
import { expect } from "vitest";

const holds = fc.property(fc.nat(), (n) => n >= 0);

export async function f(): Promise<unknown> {
  void fc.assert(holds);
  const stored = fc.assert(holds);
  expect(() => fc.assert(holds)).not.toThrow();
  expect(fc.sample(fc.nat())).toBeDefined();
  fc.assert(holds).catch(() => undefined);
  const { sample } = fc;
  const run = fc.assert;
  await fc["assert"](holds);
  await check(holds);
  await Promise.all([stored, run(holds), sample(fc.nat())]);
  return fc.statistics(fc.nat(), String);
}

export { sample } from "fast-check";
export const lazy = () => import("fast-check");
export const template = () => import(`fast-check`);
