-- Which bookings have had their day-before reminder.
--
-- The nightly reminder job (scripts/send-reminders.js on the server) emailed
-- every booking for tomorrow each time it ran, so a second run on the same day
-- emailed every client again. It now records each reminder here once the email
-- is accepted, and skips bookings already recorded for that date. A re-run
-- after a partial failure therefore sends only the ones that were missed.
-- A booking moved to another day gets a reminder for its new day.
--
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS hunters_hounds.walk_reminders (
    booking_id INTEGER     NOT NULL REFERENCES hunters_hounds.bookings(id) ON DELETE CASCADE,
    walk_date  DATE        NOT NULL,
    sent_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (booking_id, walk_date)
);
