import { Prisma } from '@prisma/client';
import { z } from 'zod';

export const areaQuantity = z
  .string()
  .regex(/^(0|[1-9]\d{0,11})(\.\d{1,4})?$/, 'Enter an area with up to four decimal places.');
export const positiveArea = areaQuantity.refine(
  (v) => new Prisma.Decimal(v).gt(0),
  'Area must be greater than zero.',
);
export function areaText(value: Prisma.Decimal | null | undefined) {
  return value?.toFixed(Math.max(2, Math.min(4, value.decimalPlaces()))) ?? null;
}

export const landUnits = ['marla', 'kanal', 'sq ft', 'sq yd', 'sq m', 'acre', 'hectare'] as const;
export const landUnit = z.enum(landUnits);
export const marlaStandards = ['225', '250', '270', '272.25'] as const;

const Area = Prisma.Decimal.clone({ precision: 40 });
const squareMetresPerFoot = new Area('0.09290304');
const fixed = {
  'sq ft': squareMetresPerFoot,
  'sq yd': squareMetresPerFoot.times(9),
  'sq m': new Area(1),
  acre: squareMetresPerFoot.times(43560),
  hectare: new Area(10000),
};

export function sumLandArea(
  entries: { area: Prisma.Decimal.Value; unit: string | null }[],
  target: string | null,
  standard: string | null,
) {
  const local = (unit: string | null) => unit === 'marla' || unit === 'kanal';
  const factor = (unit: string | null, localOnly: boolean) => {
    if (unit === 'marla' || unit === 'kanal') {
      if (localOnly) return new Area(unit === 'kanal' ? 20 : 1);
      return standard ? squareMetresPerFoot.times(standard).times(unit === 'kanal' ? 20 : 1) : null;
    }
    return unit && Object.hasOwn(fixed, unit) ? fixed[unit as keyof typeof fixed] : null;
  };
  let known = new Area(0);
  let unmatched = 0;
  for (const entry of entries) {
    const localOnly = local(entry.unit) && local(target);
    const source = factor(entry.unit, localOnly);
    const divisor = factor(target, localOnly);
    if (source && divisor) known = known.plus(new Area(entry.area).times(source).div(divisor));
    else unmatched++;
  }
  return { known, unmatched };
}
