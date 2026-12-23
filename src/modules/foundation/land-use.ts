import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { landUnit, sumLandArea } from '../../common/land-area.js';
import { decimal } from '../../common/money.js';
import { requireState } from '../../common/errors.js';

export type LandPlan = {
  purchasedArea: Prisma.Decimal.Value | null;
  plannedPlotArea: Prisma.Decimal.Value | null;
  plotAreaUnit: string | null;
  nonPlotAreas: unknown;
  marlaSquareFeet: string | null;
};

const storedAllocations = z.array(
  z.object({
    name: z.string(),
    area: z.union([z.string(), z.number()]).refine((value) => {
      try {
        const amount = decimal(value);
        return amount.isFinite() && amount.gte(0);
      } catch {
        return false;
      }
    }),
    unit: landUnit.optional(),
  }),
);

export function landTotals(project: LandPlan) {
  const parsed = storedAllocations.safeParse(project.nonPlotAreas);
  const allocations = (parsed.data ?? []).map((entry) => ({
    ...entry,
    unit: entry.unit ?? project.plotAreaUnit,
  }));
  const total = project.purchasedArea === null ? null : decimal(project.purchasedArea);
  const { known, unmatched } = sumLandArea(
    allocations,
    project.plotAreaUnit,
    project.marlaSquareFeet,
  );
  const wastage = parsed.success && !unmatched ? known : null;
  const net =
    total && wastage && landUnit.safeParse(project.plotAreaUnit).success
      ? wastage.negated().plus(total)
      : null;
  return { allocations, total, wastage, net };
}

export function projectLandUse(project: LandPlan, allocatedArea?: Prisma.Decimal.Value | null) {
  const { allocations, total, wastage, net } = landTotals(project);
  const remaining = net && allocatedArea != null ? net.minus(allocatedArea) : null;
  const needsReview = Boolean(
    wastage === null ||
    (total !== null && (!net || total.lte(0) || net.lt(0))) ||
    (total === null && wastage?.gt(0)) ||
    (allocatedArea === null && net !== null) ||
    remaining?.lt(0),
  );
  return {
    configured: total !== null,
    needsReview,
    purchasedArea: total?.toFixed(2) ?? null,
    nonPlotArea: wastage?.toFixed(2) ?? null,
    wastagePercentage: wastage && total?.gt(0) ? wastage.div(total).times(100).toFixed(2) : null,
    netPlotArea: net?.toFixed(2) ?? null,
    allocatedArea: allocatedArea != null ? decimal(allocatedArea).toFixed(2) : null,
    remainingAvailableArea: remaining?.toFixed(2) ?? null,
    unallocatedArea: net?.minus(project.plannedPlotArea ?? 0).toFixed(2) ?? null,
    plannedPlotArea:
      project.plannedPlotArea === null ? null : decimal(project.plannedPlotArea).toFixed(2),
    areaUnit: project.plotAreaUnit,
    marlaSquareFeet: project.marlaSquareFeet,
    allocations,
  };
}

export function requireProjectLandUse(project: LandPlan) {
  const { total, wastage, net } = landTotals(project);
  requireState(
    total || (Array.isArray(project.nonPlotAreas) && !project.nonPlotAreas.length),
    'PURCHASED_AREA_REQUIRED',
    'Enter the total project area before recording wastage.',
    422,
  );
  if (!total) return;
  requireState(
    total.gt(0),
    'INVALID_LAND_AREA',
    'Total project area must be greater than zero.',
    422,
  );
  requireState(
    landUnit.safeParse(project.plotAreaUnit).success,
    'LAND_AREA_UNIT_REQUIRED',
    'Choose the project area unit.',
    422,
  );
  requireState(
    wastage,
    'LAND_CONVERSION_REQUIRED',
    'Set the project square feet per marla or correct the wastage units before saving.',
    422,
  );
  requireState(
    net?.gte(0),
    'NON_PLOT_AREA_EXCEEDED',
    'Total wastage cannot exceed the total project area.',
    422,
  );
}
