-- ============================================================================
--  ART ARENA™ — v84 migration (idempotent; also applied on boot)
--  * disappearing messages  (Community settings: After Viewing / 24h / Never)
--  * per-user friend display names (aliases)
--  * idempotent group creation
--  * a 'cancelled' room status for the match-cancellation operation
--  Nothing here is destructive: no column is dropped, no row is deleted.
-- ============================================================================

-- 1. Per-user disappearing-message preference (Community settings).
ALTER TABLE user_message_prefs
  ADD COLUMN IF NOT EXISTS msg_disappear text NOT NULL DEFAULT 'never';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_msg_disappear_mode') THEN
    ALTER TABLE user_message_prefs ADD CONSTRAINT ck_msg_disappear_mode
      CHECK (msg_disappear IN ('never', 'view', '24h'));
  END IF;
END $$;

-- 2. Per-message expiry snapshot. disappear_mode is copied from the sender's
--    preference at send time, so changing the setting never rewrites history.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS disappear_mode text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS purged_at timestamptz;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_message_disappear_mode') THEN
    ALTER TABLE messages ADD CONSTRAINT ck_message_disappear_mode
      CHECK (disappear_mode IS NULL OR disappear_mode IN ('never', 'view', '24h'));
  END IF;
END $$;

-- The sweeper and the history filter both look at (expires_at, purged_at).
CREATE INDEX IF NOT EXISTS idx_messages_expiry
  ON messages (expires_at) WHERE purged_at IS NULL AND expires_at IS NOT NULL;

-- 3. Personal display names for friends (WhatsApp/Snapchat-style). One row per
--    (owner, friend): the owner's private label. The friend's users row is
--    never touched.
CREATE TABLE IF NOT EXISTS friend_aliases (
  owner_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  alias      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT friend_aliases_pkey PRIMARY KEY (owner_id, friend_id),
  CONSTRAINT ck_friend_alias_not_self CHECK (owner_id <> friend_id),
  CONSTRAINT ck_friend_alias_length CHECK (char_length(alias) BETWEEN 1 AND 40)
);

-- 4. Idempotent group creation: one group per (creator, client_id).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS client_id text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_group_client_id
  ON conversations (created_by, client_id)
  WHERE is_group AND client_id IS NOT NULL;

-- 5. A purged message keeps its row but loses its body: replace the shipped
--    1..4000 body check with the same rule plus one explicit exception.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='messages_body_check') THEN
    ALTER TABLE messages DROP CONSTRAINT messages_body_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='ck_messages_body_purge_aware') THEN
    ALTER TABLE messages ADD CONSTRAINT ck_messages_body_purge_aware
      CHECK ((purged_at IS NOT NULL AND char_length(body) <= 4000)
          OR (char_length(body) BETWEEN 1 AND 4000));
  END IF;
END $$;

-- 6. 'cancelled' room status for the Arena-wide match cancellation.
ALTER TYPE room_status ADD VALUE IF NOT EXISTS 'cancelled';
