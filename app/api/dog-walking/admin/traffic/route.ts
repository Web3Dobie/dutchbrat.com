// GET /api/dog-walking/admin/traffic?days=7|30|90[&day=YYYY-MM-DD] — figures for the admin Traffic page.
//
// With `day`, the breakdowns (pages, sources, countries, devices) cover that one
// London day only; the chart and the totals always cover the whole range.
//
// Reads the daily summary hunters_hounds.page_view_daily plus, for the days not
// rolled up yet, hunters_hounds.page_views (see sql/create_page_view_daily.sql
// and sql/create_page_views.sql). Days are London calendar days. Ernesto's own
// views (is_admin) are excluded throughout.
//
// "Visitors" counts one person once per day, and the same person on two days
// twice — the price of not keeping a long-lived identifier. A person is the
// client account where there is one (so a client on wifi and then on mobile
// data is one visitor, including views made just before logging in), otherwise
// the daily pseudonym. "Views" counts a page once per person per day, so a tab
// that reloads itself does not keep adding.

import { NextResponse, type NextRequest } from 'next/server';
import { getPool } from '@/lib/database';
import { isAuthenticated, unauthorizedResponse } from '@/lib/auth';

export const dynamic = 'force-dynamic';

const TZ = 'Europe/London';
const ALLOWED_DAYS = [7, 30, 90];
// Raw page views are kept this long (the nightly roll-up deletes older ones).
const RAW_DAYS = 30;

export async function GET(request: NextRequest) {
    if (!isAuthenticated(request)) return unauthorizedResponse();

    const requested = parseInt(new URL(request.url).searchParams.get('days') || '7', 10);
    const days = ALLOWED_DAYS.includes(requested) ? requested : 7;

    // A real calendar date only: 2026-02-31 matched the pattern and then failed
    // inside the query.
    const dayParam = new URL(request.url).searchParams.get('day') || '';
    const isRealDate = (d: string) => {
        const t = Date.parse(`${d}T00:00:00Z`);
        return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
    };
    // One day picked from the chart: narrows the breakdowns, not the chart or totals.
    const day = /^\d{4}-\d{2}-\d{2}$/.test(dayParam) && isRealDate(dayParam) ? dayParam : null;

    // Counts per day / dimension / value for the window (sql/create_page_view_daily.sql):
    // finished days come from the stored summary, the days not rolled up yet
    // (today) are worked out from the raw rows by the same function the
    // roll-up uses. Raw rows are kept RAW_DAYS days, so this is the only
    // way a 90-day view can be answered.
    const agg = `w AS (
            SELECT (now() AT TIME ZONE '${TZ}')::date AS today,
                   (now() AT TIME ZONE '${TZ}')::date - ($1::int - 1) AS start
        ), agg AS (
            SELECT d.day, d.dim, d.key, d.views, d.visitors
              FROM hunters_hounds.page_view_daily d, w
             WHERE d.day >= w.start
            UNION ALL
            SELECT a.day, a.dim, a.key, a.views, a.visitors
              FROM w, LATERAL hunters_hounds.page_view_aggregates(
                       GREATEST(w.start, COALESCE((SELECT max(day) + 1 FROM hunters_hounds.page_view_daily WHERE dim = 'total'), w.start)),
                       w.today) a
        )`;
    const dayFilter = day ? `AND day = $2::date` : '';
    const dayArgs: (number | string)[] = day ? [days, day] : [days];
    // Which logged-in clients visited can only come from the raw rows, so it
    // reaches back RAW_DAYS days at most.
    const rawSince = `((date_trunc('day', now() AT TIME ZONE '${TZ}') - make_interval(days => LEAST($1::int, ${RAW_DAYS}) - 1)) AT TIME ZONE '${TZ}')`;
    const rawDay = day ? `AND (viewed_at AT TIME ZONE '${TZ}')::date = $2::date` : '';
    const pool = getPool();

    try {
        const [daily, totals, clients, pages, pageClients, sources, countries, devices, tracking] = await Promise.all([
            pool.query(
                `WITH ${agg}
                 SELECT to_char(g.day, 'YYYY-MM-DD') AS day,
                        COALESCE(sum(agg.views), 0)::int AS views,
                        COALESCE(sum(agg.visitors), 0)::int AS visitors
                   FROM w, LATERAL generate_series(w.start, w.today, interval '1 day') AS gs(ts)
                        CROSS JOIN LATERAL (SELECT gs.ts::date AS day) g
                        LEFT JOIN agg ON agg.day = g.day AND agg.dim = 'total'
                  GROUP BY g.day ORDER BY g.day`,
                [days]
            ),
            pool.query(
                `WITH ${agg}
                 SELECT COALESCE(sum(views) FILTER (WHERE dim = 'total'), 0)::int AS views,
                        COALESCE(sum(visitors) FILTER (WHERE dim = 'total'), 0)::int AS visitors,
                        COALESCE(sum(visitors) FILTER (WHERE dim = 'path' AND key = '/guides/festive-dog-friendly-london'), 0)::int AS festive
                   FROM agg`,
                [days]
            ),
            pool.query(
                `SELECT count(DISTINCT owner_id)::int AS clients
                   FROM hunters_hounds.page_views
                  WHERE NOT is_admin AND viewed_at >= ${rawSince}`,
                [days]
            ),
            pool.query(
                `WITH ${agg}
                 SELECT key AS path, sum(views)::int AS views, sum(visitors)::int AS visitors
                   FROM agg WHERE dim = 'path' ${dayFilter}
                  GROUP BY key ORDER BY visitors DESC, views DESC, key LIMIT 40`,
                dayArgs
            ),
            pool.query(
                `SELECT path, count(DISTINCT owner_id)::int AS clients
                   FROM hunters_hounds.page_views
                  WHERE NOT is_admin AND owner_id IS NOT NULL AND viewed_at >= ${rawSince} ${rawDay}
                  GROUP BY path`,
                dayArgs
            ),
            pool.query(
                `WITH ${agg}
                 SELECT key AS source, sum(visitors)::int AS visitors
                   FROM agg WHERE dim = 'source' ${dayFilter}
                  GROUP BY key ORDER BY visitors DESC, source LIMIT 12`,
                dayArgs
            ),
            pool.query(
                `WITH ${agg}
                 SELECT key AS country, sum(visitors)::int AS visitors
                   FROM agg WHERE dim = 'country' ${dayFilter}
                  GROUP BY key ORDER BY visitors DESC, country LIMIT 8`,
                dayArgs
            ),
            pool.query(
                `WITH ${agg}
                 SELECT key AS device, sum(visitors)::int AS visitors
                   FROM agg WHERE dim = 'device' ${dayFilter}
                  GROUP BY key ORDER BY visitors DESC`,
                dayArgs
            ),
            pool.query(
                `SELECT LEAST((SELECT min(viewed_at) FROM hunters_hounds.page_views),
                              (SELECT min(day)::timestamp AT TIME ZONE '${TZ}' FROM hunters_hounds.page_view_daily)) AS since`
            ),
        ]);

        const clientsByPath = new Map<string, number>(
            pageClients.rows.map((r: { path: string; clients: number }) => [r.path, r.clients])
        );

        return NextResponse.json({
            days,
            day,
            // How far back the detail (and so the client counts) reaches.
            rawDays: RAW_DAYS,
            trackingSince: tracking.rows[0]?.since ?? null,
            totals: { ...totals.rows[0], clients: clients.rows[0]?.clients ?? 0 },
            daily: daily.rows,
            pages: pages.rows.map((r: { path: string }) => ({ ...r, clients: clientsByPath.get(r.path) ?? 0 })),
            sources: sources.rows,
            countries: countries.rows,
            devices: devices.rows,
        });
    } catch (err) {
        console.error('[traffic] query failed:', err);
        return NextResponse.json({ error: 'Could not load traffic figures' }, { status: 500 });
    }
}
