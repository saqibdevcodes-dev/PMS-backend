import { Prisma } from '@prisma/client';
import type { Tx } from '../../database/client.js';
import { decimal } from '../../common/money.js';
import { found, requireState } from '../../common/errors.js';

export const plotTypes = ['RESIDENTIAL_PLOT', 'COMMERCIAL_PLOT', 'PLOT'] as const;
export const isPlot = (type: string) => plotTypes.includes(type as (typeof plotTypes)[number]);

type Plot = { type: string; size: Prisma.Decimal.Value; measurementUnit: string };
type Plan = {
  plannedPlotCount: number | null;
  plannedPlotArea: Prisma.Decimal.Value | null;
  plotAreaUnit: string | null;
};

async function calculatePlotCapacity(
  tx: Tx,
  projectId: string,
  options: { plan?: Plan; excludeUnitId?: string } = {},
) {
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
  const unmatched = groups.filter((group) => group.measurementUnit !== plan.plotAreaUnit);
  const unmatchedPlotCount = unmatched.reduce((count, group) => count + group._count._all, 0);
  const usedPlotArea = groups
    .filter((group) => group.measurementUnit === plan.plotAreaUnit)
    .reduce((area, group) => area.plus(group._sum.size ?? 0), decimal(0));
  const configured =
    plan.plannedPlotCount !== null && plan.plannedPlotArea !== null && plan.plotAreaUnit !== null;
  const capacity = {
    configured,
    plannedPlotCount: plan.plannedPlotCount,
    plannedPlotArea:
      plan.plannedPlotArea === null ? null : decimal(plan.plannedPlotArea).toFixed(2),
    plotAreaUnit: plan.plotAreaUnit,
    usedPlotCount,
    usedPlotArea: configured && !unmatchedPlotCount ? usedPlotArea.toFixed(2) : null,
    remainingPlotCount: configured ? plan.plannedPlotCount! - usedPlotCount : null,
    remainingPlotArea:
      configured && !unmatchedPlotCount
        ? decimal(plan.plannedPlotArea!).minus(usedPlotArea).toFixed(2)
        : null,
    unmatchedPlotCount,
    unmatchedUnits: unmatched.map((group) => group.measurementUnit),
  };
  return { capacity, usedPlotArea };
}

export async function plotCapacity(
  tx: Tx,
  projectId: string,
  options: { plan?: Plan; excludeUnitId?: string } = {},
) {
  return (await calculatePlotCapacity(tx, projectId, options)).capacity;
}

export async function requirePlotCapacity(
  tx: Tx,
  projectId: string,
  candidates: Plot[],
  options: { plan?: Plan; excludeUnitId?: string; allowUnmatchedPlots?: boolean } = {},
) {
  const plots = candidates.filter((unit) => isPlot(unit.type));
  if (!options.plan && !plots.length) return;
  const { capacity, usedPlotArea } = await calculatePlotCapacity(tx, projectId, options);
  if (!capacity.configured) return;
  requireState(
    options.allowUnmatchedPlots || capacity.unmatchedPlotCount === 0,
    'PLOT_AREA_UNITS_MISMATCH',
    `${capacity.unmatchedPlotCount} existing plots use ${capacity.unmatchedUnits.join(', ')}. Edit their actual area and area unit in Properties to match ${capacity.plotAreaUnit} before adding more plots.`,
    422,
  );
  requireState(
    plots.every((unit) => unit.measurementUnit === capacity.plotAreaUnit),
    'PLOT_AREA_UNIT_REQUIRED',
    `Plot area must use the project's area unit (${capacity.plotAreaUnit}).`,
    422,
  );
  requireState(
    capacity.usedPlotCount + plots.length <= capacity.plannedPlotCount!,
    'PLOT_COUNT_EXCEEDED',
    `This project has ${capacity.remainingPlotCount} plot slots left.`,
    422,
  );
  const addedArea = plots.reduce((area, unit) => area.plus(unit.size), decimal(0));
  requireState(
    usedPlotArea.plus(addedArea).lte(capacity.plannedPlotArea!),
    'PLOT_AREA_EXCEEDED',
    capacity.unmatchedPlotCount
      ? `The plots with area recorded in ${capacity.plotAreaUnit} already exceed the planned total area.`
      : `This project has ${capacity.remainingPlotArea} ${capacity.plotAreaUnit} left.`,
    422,
  );
}
