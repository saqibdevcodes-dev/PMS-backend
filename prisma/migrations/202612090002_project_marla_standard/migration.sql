ALTER TABLE "Project" ADD COLUMN "marlaSquareFeet" TEXT;

ALTER TABLE "Project" ADD CONSTRAINT "Project_marlaSquareFeet_check"
  CHECK ("marlaSquareFeet" IN ('225', '250', '272.25'));

ALTER TABLE "Project" DROP CONSTRAINT "Project_plot_capacity_complete";
ALTER TABLE "Project" ADD CONSTRAINT "Project_plot_capacity_complete" CHECK (
  ("plotAreaUnit" IS NULL OR "plotAreaUnit" IN ('marla', 'kanal', 'sq ft', 'sq yd', 'sq m', 'acre', 'hectare'))
  AND (
    ("plannedPlotCount" IS NULL AND "plannedPlotArea" IS NULL)
    OR ("plannedPlotCount" IS NOT NULL AND "plannedPlotCount" > 0
      AND "plannedPlotArea" IS NOT NULL AND "plannedPlotArea" > 0 AND "plotAreaUnit" IS NOT NULL)
  )
);
