-- AlterTable
BEGIN;

ALTER TABLE "Booking" ADD COLUMN     "boughtBackAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Expense" ADD COLUMN     "bookingId" UUID,
ADD COLUMN     "cancellationRefundId" UUID,
ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "completedBy" UUID,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'LEGACY',
ADD COLUMN     "paidAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
ADD COLUMN     "payableAccountId" UUID,
ADD COLUMN     "payeeDetails" TEXT,
ADD COLUMN     "payeeId" UUID,
ADD COLUMN     "payeeKey" TEXT,
ADD COLUMN     "payeeType" TEXT,
ADD COLUMN     "paymentStatus" TEXT NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "priorUnitStatus" "UnitStatus",
ADD COLUMN     "refundPaymentId" UUID,
ADD COLUMN     "remarks" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "title" TEXT,
ADD COLUMN     "transferJournalId" UUID,
ADD COLUMN     "transferReversalId" UUID,
ALTER COLUMN "expenseAccountId" DROP NOT NULL,
ALTER COLUMN "paymentAccountId" DROP NOT NULL,
ALTER COLUMN "method" DROP NOT NULL,
ALTER COLUMN "journalId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "ExpenseAttachment" (
    "expenseId" UUID NOT NULL,
    "documentId" UUID NOT NULL,

    CONSTRAINT "ExpenseAttachment_pkey" PRIMARY KEY ("expenseId","documentId")
);

-- CreateTable
CREATE TABLE "PaymentVoucher" (
    "createdTransaction" BIGINT NOT NULL DEFAULT txid_current(),
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "paymentAccountId" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "payeeKey" TEXT NOT NULL,
    "payeeType" TEXT NOT NULL,
    "payeeName" TEXT NOT NULL,
    "payeeDetails" TEXT,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "method" TEXT NOT NULL,
    "transactionReference" TEXT,
    "remarks" TEXT NOT NULL,
    "preparedBy" TEXT NOT NULL,
    "approvedBy" TEXT NOT NULL,
    "receivedBy" TEXT NOT NULL,
    "company" JSONB NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'POSTED',
    "journalId" UUID NOT NULL,
    "reversalId" UUID,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentVoucher_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpensePaymentAllocation" (
    "voucherId" UUID NOT NULL,
    "expenseId" UUID NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "priorPaid" DECIMAL(18,2) NOT NULL,

    CONSTRAINT "ExpensePaymentAllocation_pkey" PRIMARY KEY ("voucherId","expenseId")
);

-- CreateIndex
CREATE INDEX "ExpenseAttachment_documentId_idx" ON "ExpenseAttachment"("documentId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentVoucher_reference_key" ON "PaymentVoucher"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentVoucher_journalId_key" ON "PaymentVoucher"("journalId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentVoucher_reversalId_key" ON "PaymentVoucher"("reversalId");

-- CreateIndex
CREATE INDEX "PaymentVoucher_projectId_paidAt_idx" ON "PaymentVoucher"("projectId", "paidAt");

-- CreateIndex
CREATE INDEX "PaymentVoucher_projectId_payeeKey_idx" ON "PaymentVoucher"("projectId", "payeeKey");

-- CreateIndex
CREATE INDEX "ExpensePaymentAllocation_expenseId_idx" ON "ExpensePaymentAllocation"("expenseId");

-- CreateIndex
CREATE UNIQUE INDEX "Expense_transferJournalId_key" ON "Expense"("transferJournalId");

-- CreateIndex
CREATE UNIQUE INDEX "Expense_transferReversalId_key" ON "Expense"("transferReversalId");

-- CreateIndex
CREATE INDEX "Expense_projectId_payeeKey_idx" ON "Expense"("projectId", "payeeKey");

-- CreateIndex
CREATE INDEX "Expense_projectId_kind_status_idx" ON "Expense"("projectId", "kind", "status");

-- CreateIndex
CREATE INDEX "Expense_bookingId_idx" ON "Expense"("bookingId");

-- CreateIndex
CREATE INDEX "Expense_cancellationRefundId_idx" ON "Expense"("cancellationRefundId");
CREATE INDEX "Expense_refundPaymentId_idx" ON "Expense"("refundPaymentId");

-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_cancellationRefundId_fkey" FOREIGN KEY ("cancellationRefundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_refundPaymentId_fkey" FOREIGN KEY ("refundPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_payableAccountId_fkey" FOREIGN KEY ("payableAccountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_transferJournalId_fkey" FOREIGN KEY ("transferJournalId") REFERENCES "Journal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_transferReversalId_fkey" FOREIGN KEY ("transferReversalId") REFERENCES "Journal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpenseAttachment" ADD CONSTRAINT "ExpenseAttachment_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpenseAttachment" ADD CONSTRAINT "ExpenseAttachment_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentVoucher" ADD CONSTRAINT "PaymentVoucher_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentVoucher" ADD CONSTRAINT "PaymentVoucher_paymentAccountId_fkey" FOREIGN KEY ("paymentAccountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentVoucher" ADD CONSTRAINT "PaymentVoucher_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "Journal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentVoucher" ADD CONSTRAINT "PaymentVoucher_reversalId_fkey" FOREIGN KEY ("reversalId") REFERENCES "Journal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpensePaymentAllocation" ADD CONSTRAINT "ExpensePaymentAllocation_voucherId_fkey" FOREIGN KEY ("voucherId") REFERENCES "PaymentVoucher"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpensePaymentAllocation" ADD CONSTRAINT "ExpensePaymentAllocation_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Extend configured categories without renaming historical categories or replacing their account mappings.
WITH names(name) AS (
  VALUES ('Office Expenses'), ('Staff Salaries'), ('Labour Expenses'), ('Utility Bills'),
    ('Food & Refreshments'), ('Transportation'), ('Marketing & Advertising'), ('Property Development'),
    ('Maintenance & Repairs'), ('Agent Commission'), ('Miscellaneous Expenses')
)
UPDATE "ProjectSetting" s
SET value = s.value || COALESCE((
  SELECT jsonb_agg(jsonb_build_object('name', names.name, 'appliesTo', 'BOTH', 'accountId', NULL) ORDER BY names.name)
  FROM names
  WHERE NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(s.value) AS category
    WHERE lower(category->>'name') = lower(names.name)
  )
), '[]'::jsonb)
WHERE s.key = 'expenseCategories' AND jsonb_typeof(s.value) = 'array';

-- Existing entries already settled directly through their original journal.
UPDATE "Expense" e
SET "paidTo" = COALESCE(NULLIF(trim(e."paidTo"), ''), (SELECT name FROM "Vendor" v WHERE v.id = e."vendorId")),
    "paidAmount" = CASE WHEN e.status = 'POSTED' THEN e.amount ELSE 0 END,
    "paymentStatus" = CASE WHEN e.status = 'POSTED' THEN 'PAID' ELSE 'REVERSED' END,
    "payeeType" = CASE WHEN e."vendorId" IS NOT NULL THEN 'SUPPLIER' ELSE 'OTHER' END,
    "payeeKey" = CASE WHEN e."vendorId" IS NOT NULL THEN 'SUPPLIER:' || e."vendorId"
                     WHEN nullif(trim(e."paidTo"), '') IS NOT NULL THEN 'OTHER:' || lower(trim(e."paidTo")) END;

ALTER TABLE "Expense" DROP CONSTRAINT "Expense_treatment_check";
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_treatment_check" CHECK (treatment IN ('OPERATING', 'CAPITALIZED', 'SUPPLIER_SETTLEMENT', 'CUSTOMER_REFUND'));
ALTER TABLE "Expense" DROP CONSTRAINT "Expense_status_check";
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_status_check" CHECK (status IN ('DRAFT', 'POSTED', 'REVERSED'));
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_kind_check" CHECK (kind IN ('LEGACY', 'OPERATING', 'CAPITALIZED', 'BUYBACK', 'CUSTOMER_REFUND', 'SUPPLIER_PAYMENT'));
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_payment_position_check" CHECK (
  "paidAmount" >= 0 AND "paidAmount" <= amount AND
  "paymentStatus" = CASE
    WHEN status = 'DRAFT' THEN 'DRAFT'
    WHEN status = 'REVERSED' THEN 'REVERSED'
    WHEN "paidAmount" = 0 THEN 'PENDING'
    WHEN "paidAmount" = amount THEN 'PAID'
    ELSE 'PARTIAL'
  END
);
ALTER TABLE "PaymentVoucher" ADD CONSTRAINT "PaymentVoucher_status_check"
  CHECK ((status = 'POSTED' AND "reversalId" IS NULL) OR (status = 'REVERSED' AND "reversalId" IS NOT NULL));
ALTER TABLE "PaymentVoucher" ADD CONSTRAINT "PaymentVoucher_amount_positive" CHECK (amount > 0);
ALTER TABLE "ExpensePaymentAllocation" ADD CONSTRAINT "ExpensePaymentAllocation_amount_positive"
  CHECK (amount > 0 AND "priorPaid" >= 0);

DROP INDEX "Booking_one_active_per_unit";
CREATE UNIQUE INDEX "Booking_one_active_per_unit" ON "Booking" ("unitId")
  WHERE status <> 'CANCELLED' AND "boughtBackAt" IS NULL;
CREATE UNIQUE INDEX "Expense_one_posted_buyback_per_sale" ON "Expense" ("bookingId")
  WHERE kind = 'BUYBACK' AND status = 'POSTED';
CREATE UNIQUE INDEX "Expense_one_posted_cancellation_refund" ON "Expense" ("cancellationRefundId")
  WHERE "cancellationRefundId" IS NOT NULL AND status = 'POSTED';
CREATE UNIQUE INDEX "PaymentVoucher_payment_reference_key" ON "PaymentVoucher"
  ("projectId", "paymentAccountId", method, lower("transactionReference"))
  WHERE status = 'POSTED' AND "transactionReference" IS NOT NULL AND method IN ('BANK_TRANSFER', 'CHEQUE');

-- Keep direct-paid inserts and reversals from the previous backend compatible during rollout.
CREATE FUNCTION pms_legacy_expense_position() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind <> 'LEGACY' THEN RETURN NEW; END IF;
  NEW."paidAmount" = CASE WHEN NEW.status = 'POSTED' THEN NEW.amount ELSE 0 END;
  NEW."paymentStatus" = CASE WHEN NEW.status = 'POSTED' THEN 'PAID' ELSE 'REVERSED' END;
  IF TG_OP = 'INSERT' THEN
    NEW."paidTo" = COALESCE(NULLIF(trim(NEW."paidTo"), ''), (SELECT name FROM "Vendor" WHERE id = NEW."vendorId"));
    NEW."payeeType" = CASE WHEN NEW."vendorId" IS NOT NULL THEN 'SUPPLIER' ELSE 'OTHER' END;
    NEW."payeeKey" = CASE WHEN NEW."vendorId" IS NOT NULL THEN 'SUPPLIER:' || NEW."vendorId"
                         WHEN nullif(trim(NEW."paidTo"), '') IS NOT NULL THEN 'OTHER:' || lower(trim(NEW."paidTo")) END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER expense_legacy_position BEFORE INSERT OR UPDATE ON "Expense"
  FOR EACH ROW EXECUTE FUNCTION pms_legacy_expense_position();

CREATE FUNCTION pms_outgoing_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'ExpensePaymentAllocation' THEN
    RAISE EXCEPTION 'Voucher allocations are immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'Expense' AND OLD.status = 'DRAFT' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Posted accounting records cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'Expense' AND OLD.status = 'POSTED' AND NEW.status IN ('POSTED', 'REVERSED')
    AND (to_jsonb(NEW) - ARRAY['status','paidAmount','paymentStatus','reversalId','completedAt','completedBy',
      'priorUnitStatus','transferJournalId','transferReversalId','documentId'])
       = (to_jsonb(OLD) - ARRAY['status','paidAmount','paymentStatus','reversalId','completedAt','completedBy',
      'priorUnitStatus','transferJournalId','transferReversalId','documentId'])
  THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'PaymentVoucher' AND OLD.status = 'POSTED' AND NEW.status = 'REVERSED'
    AND (to_jsonb(NEW) - ARRAY['status','reversalId']) = (to_jsonb(OLD) - ARRAY['status','reversalId'])
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Use the accounting reversal workflow for posted records' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER expense_immutable_fields BEFORE UPDATE OR DELETE ON "Expense"
  FOR EACH ROW EXECUTE FUNCTION pms_outgoing_record_guard();
CREATE TRIGGER voucher_immutable_fields BEFORE UPDATE OR DELETE ON "PaymentVoucher"
  FOR EACH ROW EXECUTE FUNCTION pms_outgoing_record_guard();
CREATE FUNCTION pms_voucher_allocation_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE posted_transaction bigint;
BEGIN
  SELECT "createdTransaction" INTO posted_transaction FROM "PaymentVoucher" WHERE id = NEW."voucherId";
  IF posted_transaction IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'Allocations cannot be added to an issued voucher' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER voucher_allocation_insert_guard BEFORE INSERT ON "ExpensePaymentAllocation"
  FOR EACH ROW EXECUTE FUNCTION pms_voucher_allocation_insert_guard();

CREATE TRIGGER voucher_allocation_immutable BEFORE UPDATE OR DELETE ON "ExpensePaymentAllocation"
  FOR EACH ROW EXECUTE FUNCTION pms_outgoing_record_guard();

CREATE FUNCTION pms_expense_payment_position() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_expense "Expense"%ROWTYPE;
        allocated numeric;
BEGIN
  SELECT * INTO current_expense FROM "Expense" WHERE id = NEW.id;
  IF NOT FOUND OR current_expense.kind = 'LEGACY' THEN RETURN NEW; END IF;
  SELECT COALESCE(sum(a.amount), 0) INTO allocated
    FROM "ExpensePaymentAllocation" a JOIN "PaymentVoucher" v ON v.id = a."voucherId"
    WHERE a."expenseId" = NEW.id AND v.status = 'POSTED';
  IF current_expense."paidAmount" <> allocated OR (current_expense.status <> 'POSTED' AND allocated <> 0) THEN
    RAISE EXCEPTION 'Expense balance must match posted voucher allocations' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER expense_payment_position AFTER INSERT OR UPDATE ON "Expense"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pms_expense_payment_position();

CREATE FUNCTION pms_voucher_allocation_position() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_voucher "PaymentVoucher"%ROWTYPE;
        allocated numeric;
BEGIN
  SELECT * INTO current_voucher FROM "PaymentVoucher" WHERE id = NEW.id;
  SELECT COALESCE(sum(a.amount), 0) INTO allocated FROM "ExpensePaymentAllocation" a WHERE a."voucherId" = NEW.id;
  IF current_voucher.amount <> allocated OR EXISTS (
    SELECT 1 FROM "ExpensePaymentAllocation" a JOIN "Expense" e ON e.id = a."expenseId"
    WHERE a."voucherId" = NEW.id AND (
      e."projectId" <> current_voucher."projectId" OR e."payeeKey" IS DISTINCT FROM current_voucher."payeeKey"
      OR a."priorPaid" + a.amount > e.amount OR e."payableAccountId" IS NULL
      OR e."paidAmount" <> (
        SELECT COALESCE(sum(other.amount), 0)
        FROM "ExpensePaymentAllocation" other JOIN "PaymentVoucher" v ON v.id = other."voucherId"
        WHERE other."expenseId" = e.id AND v.status = 'POSTED'
      )
    )
  ) THEN
    RAISE EXCEPTION 'Voucher allocations must match the voucher and expense balances' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER voucher_allocation_position AFTER INSERT OR UPDATE ON "PaymentVoucher"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pms_voucher_allocation_position();

COMMIT;

