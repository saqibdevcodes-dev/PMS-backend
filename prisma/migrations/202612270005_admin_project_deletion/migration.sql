-- Allow DELETE only for the one project explicitly selected by the password-verified
-- administrative transaction. Normal posted-record updates/deletes stay protected.
CREATE FUNCTION pms_project_delete_allowed(record jsonb, table_name text) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE target text := current_setting('pms.deleting_project', true);
BEGIN
  IF target IS NULL OR target = '' THEN RETURN false; END IF;
  IF record ? 'projectId' THEN RETURN record->>'projectId' = target; END IF;
  IF table_name = 'JournalLine' THEN
    RETURN EXISTS (SELECT 1 FROM "Journal" WHERE id = (record->>'journalId')::uuid AND "projectId"::text = target);
  ELSIF table_name = 'Payment' THEN
    RETURN EXISTS (SELECT 1 FROM "Booking" b JOIN "Unit" u ON u.id = b."unitId"
      WHERE b.id = (record->>'bookingId')::uuid AND u."projectId"::text = target);
  ELSIF table_name = 'ExpensePaymentAllocation' THEN
    RETURN EXISTS (SELECT 1 FROM "Expense" WHERE id = (record->>'expenseId')::uuid AND "projectId"::text = target);
  END IF;
  RETURN false;
END $$;

CREATE OR REPLACE FUNCTION pms_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pms_project_delete_allowed(to_jsonb(OLD), TG_TABLE_NAME) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Posted records and audit history are immutable' USING ERRCODE = '23514';
END $$;

CREATE OR REPLACE FUNCTION pms_payment_immutable_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pms_project_delete_allowed(to_jsonb(OLD), TG_TABLE_NAME) THEN RETURN OLD; END IF;
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Payment history cannot be deleted' USING ERRCODE='23514'; END IF;
  IF (NEW."bookingId",NEW."payerId",NEW.amount,NEW.method,NEW."paidAt",NEW."transactionReference",NEW."receivingAccountId",NEW."receivedBy")
    IS DISTINCT FROM (OLD."bookingId",OLD."payerId",OLD.amount,OLD.method,OLD."paidAt",OLD."transactionReference",OLD."receivingAccountId",OLD."receivedBy") THEN
    RAISE EXCEPTION 'Payment details are immutable; use a reversal' USING ERRCODE='23514';
  END IF;
  IF NEW.status<>OLD.status AND NOT ((OLD.status='PENDING' AND NEW.status IN ('CLEARED','REJECTED','BOUNCED')) OR (OLD.status='CLEARED' AND NEW.status='REVERSED')) THEN
    RAISE EXCEPTION 'Illegal payment status transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION pms_outgoing_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pms_project_delete_allowed(to_jsonb(OLD), TG_TABLE_NAME) THEN RETURN OLD; END IF;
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
