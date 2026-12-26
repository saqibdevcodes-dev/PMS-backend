ALTER TABLE "Expense"
    ADD COLUMN "paidTo" TEXT,
    ADD COLUMN "documentId" UUID;

ALTER TABLE "Expense" ADD CONSTRAINT "Expense_documentId_fkey"
    FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "Expense_documentId_idx" ON "Expense"("documentId");
