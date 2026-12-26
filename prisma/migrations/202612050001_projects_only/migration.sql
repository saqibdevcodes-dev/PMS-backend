BEGIN;

-- Refuse to discard contact/artwork values that have no project destination.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Company" c
    WHERE (c."address" <> '' OR c."phone" <> '' OR c."email" <> '' OR c."logoId" IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM "Project" p WHERE p."companyId" = c."id")
  ) THEN
    RAISE EXCEPTION 'Cannot remove companies: contact or logo data has no project destination. Preserve those values before retrying.';
  END IF;
END $$;

ALTER TABLE "Project"
  ADD COLUMN "address" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "phone" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "email" TEXT NOT NULL DEFAULT '';

-- Keep project artwork authoritative, and preserve inherited contacts separately
-- from the existing project location. Shared image references retain their IDs.
UPDATE "Project" p
SET "address" = c."address",
    "phone" = c."phone",
    "email" = c."email",
    "logoId" = COALESCE(p."logoId", c."logoId")
FROM "Company" c
WHERE p."companyId" = c."id";

UPDATE "ImageAsset" SET "purpose" = 'PROJECT_LOGO' WHERE "purpose" = 'COMPANY_LOGO';

ALTER TABLE "Project" DROP CONSTRAINT "Project_companyId_fkey";
DROP INDEX "Project_companyId_createdAt_idx";
ALTER TABLE "Project" DROP COLUMN "companyId";
DROP TABLE "CompanyMember";
DROP TABLE "Company";
DROP TYPE "CompanyMemberRole";

COMMIT;
