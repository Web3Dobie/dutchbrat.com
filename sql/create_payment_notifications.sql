-- Bank payment notifications already handled.
--
-- The phone forwards each bank notification to /api/dog-walking/admin/payment-notify.
-- Nothing recorded which had been processed, so the same notification delivered
-- twice (a retry, a double fire) marked a second, later booking paid.
--
-- One row per notification that named a sender and an amount. The route refuses
-- a second one with the same title and text inside ten minutes and tells
-- Ernesto, in case it really was a second payment. Rows are kept 90 days.
--
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS hunters_hounds.payment_notifications (
    id            BIGSERIAL PRIMARY KEY,
    received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- SHA-256 of the notification's title and text
    fingerprint   TEXT        NOT NULL,
    sender_name   TEXT,
    amount_pounds NUMERIC(10,2)
);

CREATE INDEX IF NOT EXISTS idx_payment_notifications_fingerprint
    ON hunters_hounds.payment_notifications (fingerprint, received_at);
