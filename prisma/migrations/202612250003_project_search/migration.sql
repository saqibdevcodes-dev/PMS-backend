CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Store comparable phone keys in indexes while retaining the entered contact details.
CREATE FUNCTION pms_search_phone(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT regexp_replace(regexp_replace(value, '[^0-9]', '', 'g'),
                        '^(0092|92|0)(3[0-9]*)$', '\2')
$$;

CREATE INDEX customer_search_phone ON "Customer" ("projectId", pms_search_phone(phone) text_pattern_ops);
CREATE INDEX customer_search_secondary_phone ON "Customer" ("projectId", pms_search_phone("secondaryPhone") text_pattern_ops);
CREATE INDEX customer_search_name ON "Customer" USING gin (lower(name) gin_trgm_ops);
CREATE INDEX customer_search_father ON "Customer" USING gin (lower("fatherName") gin_trgm_ops);
CREATE INDEX customer_search_email ON "Customer" USING gin (lower(email) gin_trgm_ops);
CREATE INDEX customer_search_reference ON "Customer" ("projectId", lower(reference) text_pattern_ops);
CREATE INDEX unit_search_number ON "Unit" ("projectId", lower(number) text_pattern_ops);
CREATE INDEX unit_search_location ON "Unit" USING gin (
  lower(number || ' ' || coalesce(block, '') || ' ' || coalesce(phase, '') || ' ' || coalesce(sector, '') || ' ' || coalesce(tower, '')) gin_trgm_ops
);
CREATE INDEX booking_search_reference ON "Booking" (lower(reference) text_pattern_ops);
CREATE INDEX booking_search_invoice ON "Booking" (lower("invoiceNumber") text_pattern_ops);
CREATE INDEX "Booking_customerId_idx" ON "Booking" ("customerId");
CREATE INDEX booking_search_current_owner ON "BookingOwner" ("customerId", "bookingId") WHERE "validTo" IS NULL;
