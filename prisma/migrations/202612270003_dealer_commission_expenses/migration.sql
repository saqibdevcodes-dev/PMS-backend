ALTER TABLE "DealerCommission"
  ADD COLUMN "expenseId" UUID,
  ADD COLUMN "requiresReview" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "keepOnCancellation" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "DealerCommission_expenseId_key" ON "DealerCommission" ("expenseId");
ALTER TABLE "DealerCommission" ADD CONSTRAINT "DealerCommission_expenseId_fkey"
  FOREIGN KEY ("expenseId") REFERENCES "Expense"(id) ON DELETE RESTRICT ON UPDATE CASCADE;
-- Historic settlements did not necessarily create cash vouchers. Require reconciliation.
UPDATE "DealerCommission" c SET "requiresReview" = true FROM "Booking" b
  WHERE b.id = c."bookingId" AND (b.status <> 'DRAFT' OR c.status = 'COMPLETED');
ALTER TABLE "Expense" DROP CONSTRAINT "Expense_kind_check",
  ADD CONSTRAINT "Expense_kind_check" CHECK (kind IN ('LEGACY', 'OPERATING', 'CAPITALIZED', 'BUYBACK', 'CUSTOMER_REFUND', 'SUPPLIER_PAYMENT', 'DEALER_COMMISSION'));
CREATE UNIQUE INDEX "Expense_one_posted_dealer_commission_per_booking"
  ON "Expense" ("bookingId") WHERE kind = 'DEALER_COMMISSION' AND status = 'POSTED';
INSERT INTO "Permission" (key) VALUES ('dealers.read') ON CONFLICT DO NOTHING;
INSERT INTO "RolePermission" ("roleId", "permissionKey")
  SELECT id, 'dealers.read' FROM "Role" WHERE name = 'Sales Executive'
  ON CONFLICT DO NOTHING;
