ALTER TABLE "Project" ADD COLUMN "defaultSellerId" UUID;
ALTER TABLE "Project" ADD COLUMN "purchasedArea" DECIMAL(14,2);
ALTER TABLE "Project" ADD COLUMN "nonPlotAreas" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "Project" ADD CONSTRAINT "Project_defaultSellerId_fkey"
  FOREIGN KEY ("defaultSellerId") REFERENCES "Vendor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
