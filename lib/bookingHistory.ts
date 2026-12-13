// lib/bookingHistory.ts
//
// Tells the booking history WHO is acting.
//
// The history itself is written by a database trigger
// (sql/create_booking_events.sql), which sees every change to a booking but
// cannot know who made it. A route says so once, right after BEGIN:
//
//     await client.query('BEGIN');
//     await setBookingActor(client, adminActor(request));
//
// The values are transaction-local (set_config(..., true)), so they vanish at
// COMMIT or ROLLBACK and can never leak to the next request that borrows the
// same pooled connection. That is also why this must run INSIDE a transaction:
// outside one it has no effect and the event is recorded as 'unknown'.

import type { NextRequest } from 'next/server';
import { getAdminSession } from '@/lib/auth';
import { CUSTOMER_COOKIE, verifySession } from '@/lib/session';

export interface HistoryActor {
    kind: 'client' | 'admin' | 'system';
    /** Owner id for a client, username for an admin, job name for the system. */
    id?: string | null;
    /** How: "email cancellation link", "viewing as client 31", ... */
    detail?: string | null;
}

interface Queryable {
    query: (text: string, params?: unknown[]) => Promise<unknown>;
}

function join(...parts: Array<string | null | undefined>): string | null {
    const kept = parts.filter((p): p is string => !!p);
    return kept.length ? kept.join('; ') : null;
}

/** The signed-in admin. Use in routes that already required an admin session. */
export function adminActor(request: NextRequest, detail?: string): HistoryActor {
    const session = getAdminSession(request);
    return { kind: 'admin', id: session?.username || 'admin', detail: detail ?? null };
}

/**
 * The signed-in client. A "View as client" session is the admin acting, and is
 * recorded as such.
 */
export function clientActor(request: NextRequest, detail?: string): HistoryActor {
    const session = verifySession(request.cookies.get(CUSTOMER_COOKIE)?.value, 'customer');
    if (session?.via_admin) {
        return {
            kind: 'admin',
            id: session.via_admin,
            detail: join(`viewing as client ${session.owner_id}`, detail),
        };
    }
    return {
        kind: 'client',
        id: session?.owner_id != null ? String(session.owner_id) : null,
        detail: detail ?? null,
    };
}

/**
 * For actions authorised by something other than a login (the cancellation
 * link in an email). The link proves nothing about who clicked it, so note
 * when the browser that used it also carried an admin session.
 */
export function linkActor(request: NextRequest, ownerId: number | null, detail: string): HistoryActor {
    const admin = getAdminSession(request);
    return {
        kind: 'client',
        id: ownerId != null ? String(ownerId) : null,
        detail: join(detail, admin ? `browser was also signed in as admin ${admin.username || ''}`.trim() : null),
    };
}

export function systemActor(job: string, detail?: string): HistoryActor {
    return { kind: 'system', id: job, detail: detail ?? null };
}

/** Call once, straight after BEGIN, on the client that will write the booking. */
export async function setBookingActor(client: Queryable, actor: HistoryActor): Promise<void> {
    await client.query(
        `SELECT set_config('hh.actor_kind', $1, true),
                set_config('hh.actor_id', $2, true),
                set_config('hh.actor_detail', $3, true)`,
        [actor.kind, actor.id ?? '', actor.detail ?? '']
    );
}

/**
 * Mark bookings paid on behalf of a job that has no transaction of its own
 * (the bank-payment matchers), so the history can say which job did it.
 */
export async function markBookingsPaid(
    pool: { connect: () => Promise<Queryable & { release: () => void }> },
    bookingIds: number[],
    actor: HistoryActor
): Promise<void> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await setBookingActor(client, actor);
        await client.query(
            // Only bookings still owing: never revive a cancelled booking or
            // re-mark one that was paid in the meantime.
            `UPDATE hunters_hounds.bookings SET status = 'completed & paid'
              WHERE id = ANY($1) AND status IN ('completed', 'confirmed')`,
            [bookingIds]
        );
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}
