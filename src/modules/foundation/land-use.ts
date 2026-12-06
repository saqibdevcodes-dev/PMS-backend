import { decimal } from '../../common/money.js';
import { requireState } from '../../common/errors.js';
import type { Prisma } from '@prisma/client';

export function projectLandUse(project: {
  purchasedArea: Prisma.Decimal.Value | null;
  plannedPlotArea: Prisma.Decimal.Value | null;
  plotAreaUnit: string | null;
  nonPlotAreas: unknown;
}) {
  const allocations = project.nonPlotAreas as { name: string; area: string }[];
  const nonPlotArea = allocations.reduce(
    (total, allocation) => total.plus(allocation.area),
    decimal(0),
  );
  const purchased = project.purchasedArea === null ? null : decimal(project.purchasedArea);
  const planned = decimal(project.plannedPlotArea ?? 0);
  return {
    configured: purchased !== null,
    purchasedArea: purchased?.toFixed(2) ?? null,
    nonPlotArea: nonPlotArea.toFixed(2),
    netPlotArea: purchased?.minus(nonPlotArea).toFixed(2) ?? null,
    unallocatedArea: purchased?.minus(nonPlotArea).minus(planned).toFixed(2) ?? null,
    plannedPlotArea: project.plannedPlotArea === null ? null : planned.toFixed(2),
    areaUnit: project.plotAreaUnit,
    allocations,
  };
}

export function requireProjectLandUse(project: Parameters<typeof projectLandUse>[0]) {
  const land = projectLandUse(project);
  requireState(
    land.configured || decimal(land.nonPlotArea).isZero(),
    'PURCHASED_AREA_REQUIRED',
    'Enter the purchased land area before allocating parks, roads or other non-plot areas.',
    422,
  );
  if (!land.configured) return;
  requireState(
    Boolean(project.plotAreaUnit),
    'LAND_AREA_UNIT_REQUIRED',
    'Choose the project area unit before configuring purchased land.',
    422,
  );
  requireState(
    decimal(land.netPlotArea!).gte(0),
    'NON_PLOT_AREA_EXCEEDED',
    'Non-plot allocations cannot exceed the purchased land area.',
    422,
  );
  requireState(
    decimal(land.unallocatedArea!).gte(0),
    'LAND_AREA_EXCEEDED',
    `Planned plot area plus non-plot allocations cannot exceed purchased land. At most ${land.netPlotArea} ${land.areaUnit} is available for plots.`,
    422,
  );
}
