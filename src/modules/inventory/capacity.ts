import type { Prisma } from '@prisma/client';
import type { Tx } from '../../database/client.js';
import { found, requireState } from '../../common/errors.js';
import { areaText, sumLandArea } from '../../common/land-area.js';
import { landTotals, projectLandUse, type LandPlan } from '../foundation/land-use.js';
import { decimal } from '../../common/money.js';

export const plotTypes = ['RESIDENTIAL_PLOT', 'COMMERCIAL_PLOT', 'PLOT'] as const;
export const isPlot = (type: string) => plotTypes.includes(type as (typeof plotTypes)[number]);

type Plot = { type: string; size: Prisma.Decimal.Value; measurementUnit: string };
type Plan = LandPlan & { plannedPlotCount: number | null };
type Options = { plan?: Plan; excludeUnitId?: string; allowUnmatchedPlots?: boolean };

async function calculatePlotCapacity(tx: Tx, projectId: string, options: Options) {
  const plan = options.plan ?? found(await tx.project.findUnique({ where: { id: projectId } }));
  const groups = await tx.unit.groupBy({
    by: ['measurementUnit'],
    where: {
      projectId,
      type: { in: [...plotTypes] },
      ...(options.excludeUnitId ? { id: { not: options.excludeUnitId } } : {}),
    },
    _count: { _all: true },
    _sum: { size: true },
  });
  const usedPlotCount = groups.reduce((count, group) => count + group._count._all, 0);
  const totals = { unit: plan.plotAreaUnit, standard: plan.marlaSquareFeet };
  const entries = groups.map((group) => ({
    area: group._sum.size ?? 0,
    unit: group.measurementUnit,
  }));
  const { known: usedPlotArea } = sumLandArea(entries, totals.unit, totals.standard);
  const unmatched = groups.filter(
    (group, index) => sumLandArea([entries[index]!], totals.unit, totals.standard).unmatched > 0,
  );
  const unmatchedPlotCount = unmatched.reduce((count, group) => count + group._count._all, 0);
  const { net } = landTotals(plan);
  const scheduled = plan.plannedPlotArea === null ? null : decimal(plan.plannedPlotArea);
  const limit = scheduled && net ? (net.lt(scheduled) ? net : scheduled) : (net ?? scheduled);
  const remainingPlotCount =
    plan.plannedPlotCount === null ? null : plan.plannedPlotCount - usedPlotCount;
  const landUse = projectLandUse(
    plan,
    unmatchedPlotCount || !plan.plotAreaUnit ? null : usedPlotArea,
  );
  const capacity = {
    configured:
      landUse.configured ||
      Boolean(plan.plotAreaUnit && (plan.plannedPlotCount !== null || limit !== null)),
    plannedPlotCount: plan.plannedPlotCount,
    plannedPlotArea: areaText(scheduled) ?? null,
    plotAreaUnit: plan.plotAreaUnit,
    usedPlotCount,
    usedPlotArea: plan.plotAreaUnit && !unmatchedPlotCount ? areaText(usedPlotArea) : null,
    remainingPlotCount,
    remainingPlotArea:
      !unmatchedPlotCount && limit !== null ? areaText(limit.minus(usedPlotArea)) : null,
    unmatchedPlotCount,
    unmatchedUnits: unmatched.map((group) => group.measurementUnit),
    landUse,
    needsReview:
      landUse.needsReview ||
      Boolean(
        (remainingPlotCount !== null && remainingPlotCount < 0) ||
        limit?.lt(usedPlotArea) ||
        (plan.plotAreaUnit && unmatchedPlotCount),
      ),
  };
  return { capacity, usedPlotArea, limit, totals };
}

export async function plotCapacity(tx: Tx, projectId: string, options: Options = {}) {
  return (await calculatePlotCapacity(tx, projectId, options)).capacity;
}

export async function requirePlotCapacity(
  tx: Tx,
  projectId: string,
  candidates: Plot[],
  options: Options = {},
) {
  const plots = candidates.filter((unit) => isPlot(unit.type));
  if (!options.plan && !plots.length) return;
  const { capacity, usedPlotArea, limit, totals } = await calculatePlotCapacity(
    tx,
    projectId,
    options,
  );
  if (!capacity.configured) return;
  requireState(
    options.allowUnmatchedPlots || capacity.unmatchedPlotCount === 0,
    'PLOT_AREA_UNITS_MISMATCH',
    'Some existing plots have areas that cannot be converted. Check their measurements and the project marla standard.',
    422,
  );
  requireState(
    !capacity.landUse.configured || capacity.landUse.netPlotArea !== null,
    'LAND_CONVERSION_REQUIRED',
    'Review the project wastage and area units before allocating plots.',
    422,
  );
  const added = sumLandArea(
    plots.map((plot) => ({ area: plot.size, unit: plot.measurementUnit })),
    totals.unit,
    totals.standard,
  );
  requireState(
    !added.unmatched,
    'PLOT_AREA_UNIT_REQUIRED',
    'Choose an area unit that can be converted to the project unit, or set the project marla standard.',
    422,
  );
  requireState(
    capacity.plannedPlotCount === null ||
      capacity.usedPlotCount + plots.length <= capacity.plannedPlotCount,
    'PLOT_COUNT_EXCEEDED',
    'This project has ' + capacity.remainingPlotCount + ' plot slots left.',
    422,
  );
  requireState(
    limit === null || usedPlotArea.plus(added.known).lte(limit),
    'PLOT_AREA_EXCEEDED',
    capacity.unmatchedPlotCount
      ? 'The measured plots already exceed the available plot area.'
      : 'The allocation exceeds the available plot area of ' +
          capacity.remainingPlotArea +
          ' ' +
          capacity.plotAreaUnit +
          '.',
    422,
  );
}
