import * as fc from "fast-check";
import type { Arbitrary } from "fast-check";

export type Fc = typeof fc;
const small: Arbitrary<number> = fc.nat({ max: 9 });

export async function f(property: fc.Property<[number]>): Promise<number> {
  await fc.assert(property);
  await fc.assert(fc.property(small, (n) => n < 10), { numRuns: 5 });
  return (await fc.sample(small)).filter((n) => n > 3).length;
}
