ALTER TABLE "Project" ADD COLUMN "licenseNumber" TEXT NOT NULL DEFAULT '',
ADD COLUMN "ntn" TEXT NOT NULL DEFAULT '',
ADD COLUMN "registrationNumber" TEXT NOT NULL DEFAULT '',
ADD COLUMN "noticeBank" TEXT NOT NULL DEFAULT '',
ADD COLUMN "noticeAccountTitle" TEXT NOT NULL DEFAULT '',
ADD COLUMN "noticeAccount" TEXT NOT NULL DEFAULT '',
ADD COLUMN "noticeIban" TEXT NOT NULL DEFAULT '',
ADD COLUMN "printProjectName" BOOLEAN NOT NULL DEFAULT true, ADD COLUMN "printLogo" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "ReferenceCounter" ADD COLUMN "displayPrefix" TEXT, ADD COLUMN "digits" INTEGER NOT NULL DEFAULT 8;
ALTER TABLE "Partner" ADD COLUMN "cnicEncrypted" TEXT, ADD COLUMN "sharePercent" DECIMAL(5,2) CHECK ("sharePercent" BETWEEN 0 AND 100);
ALTER TABLE "CustomerNominee" ADD COLUMN "address" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Document" ADD COLUMN "nomineeId" UUID REFERENCES "CustomerNominee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Booking" ADD COLUMN "invoiceNumber" TEXT;
CREATE UNIQUE INDEX "Booking_invoiceNumber_key" ON "Booking"("invoiceNumber");
CREATE TABLE "LetterRecord" (
"id" UUID PRIMARY KEY, "projectId" UUID NOT NULL REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
"bookingId" UUID, "reference" TEXT NOT NULL UNIQUE, "kind" TEXT NOT NULL, "content" JSONB NOT NULL,
"createdBy" UUID NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "LetterRecord_projectId_createdAt_idx" ON "LetterRecord"("projectId","createdAt");
CREATE INDEX "LetterRecord_bookingId_idx" ON "LetterRecord"("bookingId");
ALTER TABLE "Project" DROP CONSTRAINT "Project_marlaSquareFeet_check";
ALTER TABLE "Project" ADD CONSTRAINT "Project_marlaSquareFeet_check" CHECK (
  "marlaSquareFeet" ~ '^(0|[1-9][0-9]{0,5})([.][0-9]{1,4})?$' AND "marlaSquareFeet"::numeric > 0
);
