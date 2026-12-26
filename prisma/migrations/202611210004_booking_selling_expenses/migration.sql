ALTER TABLE "Booking"
ADD COLUMN "sellingExpenseItems" JSONB NOT NULL DEFAULT '[]'::jsonb,
ADD COLUMN "sellingExpensesTotal" DECIMAL(18, 2) NOT NULL DEFAULT 0;
