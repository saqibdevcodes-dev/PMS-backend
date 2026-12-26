ALTER TABLE "Project"
  ADD COLUMN "plannedPlotCount" INTEGER,
  ADD COLUMN "plannedPlotArea" DECIMAL(14, 2),
  ADD COLUMN "plotAreaUnit" TEXT;

ALTER TABLE "Project"
  ADD CONSTRAINT "Project_plot_capacity_complete"
  CHECK (
    ("plannedPlotCount" IS NULL AND "plannedPlotArea" IS NULL AND "plotAreaUnit" IS NULL)
    OR (
      "plannedPlotCount" IS NOT NULL
      AND "plannedPlotCount" > 0
      AND "plannedPlotArea" IS NOT NULL
      AND "plannedPlotArea" > 0
      AND "plotAreaUnit" IS NOT NULL
      AND "plotAreaUnit" IN ('marla', 'kanal', 'sq ft', 'sq yd', 'sq m', 'acre', 'hectare')
    )
  );
