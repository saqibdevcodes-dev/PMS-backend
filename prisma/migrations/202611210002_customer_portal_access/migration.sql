ALTER TABLE "Customer" ADD COLUMN "portalAccessEnabled" BOOLEAN NOT NULL DEFAULT true;

-- Existing profiles without an email cannot use the portal.
UPDATE "Customer" SET "portalAccessEnabled" = false
WHERE "email" IS NULL OR btrim("email") = '';
