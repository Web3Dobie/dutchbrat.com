-- Traffic figures: keep the detail for 30 days, the totals for good.
--
-- hunters_hounds.page_views holds one row per page looked at, with a daily
-- pseudonym for the visitor and, for a logged-in client, their account. That
-- detail is only needed for a short while. Decided with Ernesto 2026-12-13:
-- each finished day is reduced to counts (below), and rows older than 30 days
-- are deleted. The counts name no visitor and no client.
--
-- page_view_daily, one row per day / dimension / value:
--   dim 'total'   key ''          views, visitors, clients (logged-in clients that day)
--   dim 'path'    key the page    views = visitors (a page counts once per person per day)
--   dim 'source'  key utm_source or referrer host
--   dim 'country' key ISO code or '??'
--   dim 'device'  key mobile / desktop / ... or 'unknown'
--
-- page_view_aggregates(from, to) works the same counts out from the raw rows.
-- The nightly roll-up stores its result; the admin Traffic page calls it for
-- the days not rolled up yet (today), so both always count the same way:
-- Ernesto's own views excluded, London days, one person once per day, a client
-- on two devices counted once.
--
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS hunters_hounds.page_view_daily (
    day      DATE    NOT NULL,
    dim      TEXT    NOT NULL,
    key      TEXT    NOT NULL DEFAULT '',
    views    INTEGER NOT NULL DEFAULT 0,
    visitors INTEGER NOT NULL DEFAULT 0,
    clients  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, dim, key)
);

CREATE OR REPLACE FUNCTION hunters_hounds.page_view_aggregates(from_day DATE, to_day DATE)
RETURNS TABLE (day DATE, dim TEXT, key TEXT, views INTEGER, visitors INTEGER, clients INTEGER)
LANGUAGE sql STABLE AS $$
    WITH pv AS (
        SELECT p.path, p.owner_id, p.country, p.device,
               COALESCE(p.utm_source, p.referrer_host) AS source,
               (p.viewed_at AT TIME ZONE 'Europe/London')::date AS d,
               COALESCE('o' || max(p.owner_id) OVER (PARTITION BY p.visitor_hash), p.visitor_hash) AS vkey
          FROM hunters_hounds.page_views p
         WHERE NOT p.is_admin
           AND p.viewed_at >= (from_day::timestamp AT TIME ZONE 'Europe/London')
           AND p.viewed_at <  ((to_day + 1)::timestamp AT TIME ZONE 'Europe/London')
    )
    SELECT d, 'total', '', count(DISTINCT (vkey, path))::int, count(DISTINCT vkey)::int, count(DISTINCT owner_id)::int
      FROM pv GROUP BY d
    UNION ALL
    SELECT d, 'path', path, count(DISTINCT vkey)::int, count(DISTINCT vkey)::int, count(DISTINCT owner_id)::int
      FROM pv GROUP BY d, path
    UNION ALL
    SELECT d, 'source', source, 0, count(DISTINCT vkey)::int, 0
      FROM pv WHERE source IS NOT NULL GROUP BY d, source
    UNION ALL
    SELECT d, 'country', COALESCE(country, '??'), 0, count(DISTINCT vkey)::int, 0
      FROM pv GROUP BY d, COALESCE(country, '??')
    UNION ALL
    SELECT d, 'device', COALESCE(device, 'unknown'), 0, count(DISTINCT vkey)::int, 0
      FROM pv GROUP BY d, COALESCE(device, 'unknown')
$$;

-- Store every finished day not stored yet, then delete raw rows older than
-- keep_days. One transaction: a day is never deleted before it is stored.
CREATE OR REPLACE FUNCTION hunters_hounds.roll_up_page_views(keep_days INTEGER DEFAULT 30)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
    v_today     DATE := (now() AT TIME ZONE 'Europe/London')::date;
    v_from      DATE;
    v_last_done DATE;
    v_stored    INTEGER := 0;
    v_deleted   INTEGER := 0;
BEGIN
    IF keep_days < 7 THEN
        RAISE EXCEPTION 'keep_days must be at least 7';
    END IF;
    SELECT max(d.day) INTO v_last_done FROM hunters_hounds.page_view_daily d WHERE d.dim = 'total';
    SELECT min((p.viewed_at AT TIME ZONE 'Europe/London')::date) INTO v_from FROM hunters_hounds.page_views p;
    IF v_from IS NOT NULL THEN
        v_from := GREATEST(v_from, COALESCE(v_last_done + 1, v_from));
        IF v_from <= v_today - 1 THEN
            INSERT INTO hunters_hounds.page_view_daily (day, dim, key, views, visitors, clients)
            SELECT a.day, a.dim, a.key, a.views, a.visitors, a.clients
              FROM hunters_hounds.page_view_aggregates(v_from, v_today - 1) a
            ON CONFLICT (day, dim, key) DO NOTHING;
            GET DIAGNOSTICS v_stored = ROW_COUNT;
        END IF;
    END IF;
    -- Everything before today is now stored, so anything older than the limit can go.
    DELETE FROM hunters_hounds.page_views p
     WHERE p.viewed_at < ((v_today - keep_days)::timestamp AT TIME ZONE 'Europe/London');
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN format('%s stored %s summary rows, deleted %s page views older than %s days',
                  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), v_stored, v_deleted, keep_days);
END;
$$;
