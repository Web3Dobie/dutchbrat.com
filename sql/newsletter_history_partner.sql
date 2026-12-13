-- Record every copy of a newsletter, the partner's as well as the client's.
--
-- newsletter_history held one row per client and none for a partner, so a
-- household where only the partner subscribes never appeared as a recipient,
-- and there was no way to tell who had been missed when a send stopped half
-- way. From 2026-12-14 the send route writes one row per copy.
--
-- Safe to run more than once.

ALTER TABLE hunters_hounds.newsletter_history
    ADD COLUMN IF NOT EXISTS is_partner BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_newsletter_history_copy
    ON hunters_hounds.newsletter_history (newsletter_id, owner_id, is_partner);
