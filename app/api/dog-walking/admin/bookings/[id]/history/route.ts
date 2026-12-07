import { NextResponse, type NextRequest } from "next/server";
import { format } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { getPool } from "@/lib/database";
import { isAuthenticated, unauthorizedResponse } from "@/lib/auth";

// The history of one booking, in plain words, for the admin.
// Rows come from hunters_hounds.booking_events (sql/create_booking_events.sql),
// which a database trigger fills on every change to a booking.

export const dynamic = "force-dynamic";

const pool = getPool();

/** History began when the trigger was installed; older changes were never recorded. */
const HISTORY_BEGAN = "7 December 2026";

interface EventRow {
    id: string;
    occurred_at: string;
    action: string;
    actor_kind: string;
    actor_id: string | null;
    actor_detail: string | null;
    changes: Record<string, any>;
}

const ACTION_LABELS: Record<string, string> = {
    created: "Booked",
    cancelled: "Cancelled",
    completed: "Marked completed",
    paid: "Marked paid",
    unpaid: "Marked unpaid again",
    uncompleted: "Set back to confirmed",
    reinstated: "Reinstated after cancellation",
    status_changed: "Status changed",
    rescheduled: "Rescheduled",
    price_changed: "Price changed",
    dogs_changed: "Dogs changed",
    address_changed: "Pickup address changed",
    summary_written: "Write-up saved",
    updated: "Updated",
    deleted: "Deleted",
};

const when = (iso: string) => format(new TZDate(new Date(iso), "Europe/London"), "EEE d MMM yyyy, HH:mm");
const money = (v: unknown) => (v === null || v === undefined ? "not priced" : `£${Number(v).toFixed(2)}`);

export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
    if (!isAuthenticated(request)) {
        return unauthorizedResponse();
    }

    const bookingId = parseInt(params.id);
    if (isNaN(bookingId)) {
        return NextResponse.json({ error: "Invalid booking ID" }, { status: 400 });
    }

    try {
        const [bookingResult, eventsResult] = await Promise.all([
            pool.query(`SELECT created_at FROM hunters_hounds.bookings WHERE id = $1`, [bookingId]),
            pool.query(
                `SELECT id, occurred_at, action, actor_kind, actor_id, actor_detail, changes
                   FROM hunters_hounds.booking_events
                  WHERE booking_id = $1
                  ORDER BY occurred_at, id`,
                [bookingId]
            ),
        ]);
        const events = eventsResult.rows as EventRow[];

        // Names for the people and dogs the events refer to, in two lookups.
        const ownerIds = new Set<number>();
        const dogIds = new Set<number>();
        for (const e of events) {
            if (e.actor_kind === "client" && e.actor_id && /^\d+$/.test(e.actor_id)) ownerIds.add(Number(e.actor_id));
            for (const key of ["dog_id_1", "dog_id_2"]) {
                const c = e.changes?.[key];
                for (const v of [c?.old, c?.new]) if (typeof v === "number") dogIds.add(v);
            }
        }
        const ownerNames = new Map<number, string>();
        const dogNames = new Map<number, string>();
        if (ownerIds.size) {
            const r = await pool.query(`SELECT id, owner_name FROM hunters_hounds.owners WHERE id = ANY($1)`, [Array.from(ownerIds)]);
            r.rows.forEach((o: any) => ownerNames.set(o.id, o.owner_name));
        }
        if (dogIds.size) {
            const r = await pool.query(`SELECT id, dog_name FROM hunters_hounds.dogs WHERE id = ANY($1)`, [Array.from(dogIds)]);
            r.rows.forEach((d: any) => dogNames.set(d.id, d.dog_name));
        }
        const dog = (v: unknown) => (typeof v === "number" ? dogNames.get(v) || `dog #${v}` : "none");

        const who = (e: EventRow): string => {
            const detail = e.actor_detail ? ` (${e.actor_detail})` : "";
            switch (e.actor_kind) {
                case "admin":
                    return `Admin: ${e.actor_id || "admin"}${detail}`;
                case "client": {
                    const name = e.actor_id && /^\d+$/.test(e.actor_id) ? ownerNames.get(Number(e.actor_id)) : null;
                    return `Client: ${name || "the client"}${detail}`;
                }
                case "system":
                    return `Automatic: ${e.actor_id || "site"}${detail}`;
                case "direct":
                    return "Edited directly in the database";
                default:
                    return "Not recorded";
            }
        };

        const what = (e: EventRow): string[] => {
            const c = e.changes || {};
            const lines: string[] = [];
            if (e.action === "created") {
                if (c.start_time) lines.push(`For ${when(c.start_time)}`);
                if ("price_pounds" in c) lines.push(`Price ${money(c.price_pounds)}`);
                return lines;
            }
            if (e.action === "deleted") return lines;
            if (c.start_time) lines.push(`Start: ${when(c.start_time.old)} → ${when(c.start_time.new)}`);
            if (c.end_time && c.end_time.old && c.end_time.new) {
                lines.push(`End: ${when(c.end_time.old)} → ${when(c.end_time.new)}`);
            }
            if (c.duration_minutes) lines.push(`Length: ${c.duration_minutes.old ?? "?"} → ${c.duration_minutes.new ?? "?"} minutes`);
            if (c.service_type) lines.push(`Service: ${c.service_type.old} → ${c.service_type.new}`);
            if (c.price_pounds) lines.push(`Price: ${money(c.price_pounds.old)} → ${money(c.price_pounds.new)}`);
            if (c.cancellation_fee_pounds && c.cancellation_fee_pounds.new !== null) {
                lines.push(`Cancellation fee: ${money(c.cancellation_fee_pounds.new)}`);
            }
            if (c.dog_id_1) lines.push(`First dog: ${dog(c.dog_id_1.old)} → ${dog(c.dog_id_1.new)}`);
            if (c.dog_id_2) lines.push(`Second dog: ${dog(c.dog_id_2.old)} → ${dog(c.dog_id_2.new)}`);
            if (c.secondary_address_id) {
                lines.push(c.secondary_address_id.new === null ? "Now the home address" : "Now a different pickup address");
            }
            if (c.status && e.action === "status_changed") lines.push(`Status: ${c.status.old} → ${c.status.new}`);
            if (c.shared_walk_id) lines.push(c.shared_walk_id.new === null ? "No longer a shared walk" : "Made a shared walk");
            if (c.series_id) lines.push(c.series_id.new === null ? "Taken out of its series" : "Added to a series");
            if (c.walk_summary) {
                lines.push(c.walk_summary.old ? "Replaced an earlier write-up (the old text is kept)" : "First write-up");
            }
            return lines;
        };

        return NextResponse.json({
            success: true,
            booking_id: bookingId,
            booked_at: bookingResult.rows[0]?.created_at ? when(bookingResult.rows[0].created_at) : null,
            history_began: HISTORY_BEGAN,
            // True when the booking's creation is itself in the history.
            complete: events.some((e) => e.action === "created"),
            events: events.map((e) => ({
                id: e.id,
                when: when(e.occurred_at),
                action: ACTION_LABELS[e.action] || e.action,
                who: who(e),
                details: what(e),
            })),
        });
    } catch (error) {
        console.error("Booking history failed:", error);
        return NextResponse.json({ error: "Could not load the history" }, { status: 500 });
    }
}
