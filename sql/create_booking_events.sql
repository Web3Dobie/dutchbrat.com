-- Booking history: who did what to a booking, and when.
--
-- The bookings table only ever holds the current state. It could not answer
-- "did the client cancel this, or did the admin?", and a fifth of recorded
-- cancellations were the walker being away rather than a client cancelling.
--
-- A trigger writes the history, not the application, because bookings are
-- changed from about 20 routes, several host scripts, and by hand in psql. The
-- trigger sees all of them.
--
-- WHO is acting cannot be known by the database on its own. The application
-- says so per transaction:
--     SELECT set_config('hh.actor_kind',   'client', true);   -- client | admin | system
--     SELECT set_config('hh.actor_id',     '31',     true);   -- owner id, admin user, job name
--     SELECT set_config('hh.actor_detail', 'email cancellation link', true);
-- Until a route does that, its events are recorded with actor_kind 'unknown'.
-- A change made in psql is recorded as 'direct' (application_name = psql).
--
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS hunters_hounds.booking_events (
    id            BIGSERIAL PRIMARY KEY,
    -- Deliberately no foreign key: the history must outlive a deleted booking.
    booking_id    INTEGER     NOT NULL,
    occurred_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    -- created | cancelled | completed | paid | uncompleted | status_changed |
    -- rescheduled | price_changed | dogs_changed | address_changed |
    -- summary_written | updated | deleted
    action        TEXT        NOT NULL,
    actor_kind    TEXT        NOT NULL DEFAULT 'unknown',
    actor_id      TEXT,
    actor_detail  TEXT,
    -- UPDATE: {"column": {"old": ..., "new": ...}}.  INSERT / DELETE: the row.
    changes       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    -- All events written by one transaction share this, so a series booking or
    -- a shared walk can be read back as one action.
    txid          BIGINT      NOT NULL DEFAULT txid_current(),
    app_name      TEXT
);

CREATE INDEX IF NOT EXISTS idx_booking_events_booking
    ON hunters_hounds.booking_events (booking_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_booking_events_occurred
    ON hunters_hounds.booking_events (occurred_at);

CREATE OR REPLACE FUNCTION hunters_hounds.log_booking_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_old     JSONB;
    v_new     JSONB;
    v_changes JSONB := '{}'::jsonb;
    v_key     TEXT;
    v_action  TEXT;
    v_kind    TEXT;
    v_app     TEXT := current_setting('application_name', true);
BEGIN
    -- The history must never be the reason a booking cannot be saved.
    BEGIN
        IF TG_OP = 'INSERT' THEN
            v_action  := 'created';
            -- The cancellation token is a bearer secret and the summary is long
            -- client-facing text; neither belongs in a history row.
            v_changes := to_jsonb(NEW) - 'cancellation_token' - 'walk_summary' - 'updated_at';
        ELSIF TG_OP = 'DELETE' THEN
            v_action  := 'deleted';
            v_changes := to_jsonb(OLD) - 'cancellation_token' - 'updated_at';
        ELSE
            v_old := to_jsonb(OLD);
            v_new := to_jsonb(NEW);
            FOR v_key IN SELECT jsonb_object_keys(v_new) LOOP
                CONTINUE WHEN v_key = 'updated_at';
                IF (v_old -> v_key) IS DISTINCT FROM (v_new -> v_key) THEN
                    IF v_key = 'cancellation_token' THEN
                        v_changes := v_changes || jsonb_build_object(v_key, 'changed');
                    ELSIF v_key = 'walk_summary' THEN
                        -- Keep the text that was replaced (a safety net for an
                        -- overwritten write-up), but only the length of the new
                        -- one: it is already on the booking.
                        v_changes := v_changes || jsonb_build_object(v_key, jsonb_build_object(
                            'old', NULLIF(OLD.walk_summary, ''),
                            'new_length', length(COALESCE(NEW.walk_summary, ''))));
                    ELSE
                        v_changes := v_changes || jsonb_build_object(v_key,
                            jsonb_build_object('old', v_old -> v_key, 'new', v_new -> v_key));
                    END IF;
                END IF;
            END LOOP;

            -- Nothing but updated_at moved, or only the calendar event id was
            -- stored after the booking was written: not an event.
            IF (v_changes - 'google_event_id') = '{}'::jsonb THEN
                RETURN NULL;
            END IF;

            v_action := CASE
                WHEN v_changes ? 'status' THEN
                    CASE
                        WHEN NEW.status = 'cancelled'                               THEN 'cancelled'
                        WHEN NEW.status = 'completed & paid'                        THEN 'paid'
                        WHEN NEW.status = 'completed'
                             AND OLD.status = 'completed & paid'                    THEN 'unpaid'
                        WHEN NEW.status = 'completed'                               THEN 'completed'
                        WHEN NEW.status = 'confirmed'
                             AND OLD.status IN ('completed', 'completed & paid')    THEN 'uncompleted'
                        WHEN NEW.status = 'confirmed' AND OLD.status = 'cancelled'  THEN 'reinstated'
                        ELSE 'status_changed'
                    END
                WHEN v_changes ?| ARRAY['start_time', 'end_time', 'duration_minutes'] THEN 'rescheduled'
                WHEN v_changes ?| ARRAY['price_pounds', 'cancellation_fee_pounds']    THEN 'price_changed'
                WHEN v_changes ?| ARRAY['dog_id_1', 'dog_id_2']                       THEN 'dogs_changed'
                WHEN v_changes ? 'secondary_address_id'                               THEN 'address_changed'
                WHEN v_changes ? 'walk_summary'                                       THEN 'summary_written'
                ELSE 'updated'
            END;
        END IF;

        v_kind := NULLIF(current_setting('hh.actor_kind', true), '');
        IF v_kind IS NULL THEN
            v_kind := CASE WHEN v_app = 'psql' THEN 'direct' ELSE 'unknown' END;
        END IF;

        INSERT INTO hunters_hounds.booking_events
            (booking_id, action, actor_kind, actor_id, actor_detail, changes, app_name)
        VALUES (
            COALESCE(NEW.id, OLD.id),
            v_action,
            v_kind,
            NULLIF(current_setting('hh.actor_id', true), ''),
            NULLIF(current_setting('hh.actor_detail', true), ''),
            v_changes,
            NULLIF(v_app, '')
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'booking history not written for booking %: %', COALESCE(NEW.id, OLD.id), SQLERRM;
    END;
    RETURN NULL;   -- AFTER trigger: the return value is ignored
END;
$$;

DROP TRIGGER IF EXISTS trg_booking_events ON hunters_hounds.bookings;
CREATE TRIGGER trg_booking_events
    AFTER INSERT OR UPDATE OR DELETE ON hunters_hounds.bookings
    FOR EACH ROW EXECUTE FUNCTION hunters_hounds.log_booking_event();
