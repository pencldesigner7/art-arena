-- v82: safe, idempotent per-message delivery/read receipt migration.
-- It adds metadata only; it does not scan, update, or delete existing messages.
BEGIN;

CREATE TABLE IF NOT EXISTS public.message_receipts (
  message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  recipient_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  delivered_at timestamptz,
  read_at timestamptz,
  -- Preserves the old unread-count cursor only; never a delivery/read receipt.
  legacy_read boolean NOT NULL DEFAULT false,
  CONSTRAINT message_receipts_pkey PRIMARY KEY (message_id, recipient_id),
  CONSTRAINT ck_message_receipt_read_requires_delivery
    CHECK (read_at IS NULL OR delivered_at IS NOT NULL)
);

ALTER TABLE public.message_receipts
  ADD COLUMN IF NOT EXISTS legacy_read boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_message_receipts_recipient_unread
  ON public.message_receipts (recipient_id, message_id) WHERE read_at IS NULL AND legacy_read=false;

COMMIT;
