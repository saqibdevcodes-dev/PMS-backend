ALTER TABLE "LetterRecord"
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "deletedAt" TIMESTAMP(3),
  ADD COLUMN "searchTokens" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
CREATE INDEX "LetterRecord_searchTokens_idx" ON "LetterRecord" USING GIN ("searchTokens");
CREATE INDEX "LetterRecord_projectId_deletedAt_kind_createdAt_idx"
  ON "LetterRecord" ("projectId", "deletedAt", "kind", "createdAt");
