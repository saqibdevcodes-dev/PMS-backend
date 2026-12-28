ALTER TABLE "CapitalTransaction"
  DROP CONSTRAINT "CapitalTransaction_status_check",
  ADD CONSTRAINT "CapitalTransaction_status_check"
    CHECK ("status" IN ('POSTED', 'REVERSED', 'DELETED'));
