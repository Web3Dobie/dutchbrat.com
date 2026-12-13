import { NextResponse, type NextRequest } from "next/server";
import {
    format,
    startOfDay,
    endOfDay,
    isBefore,
    isAfter,
    max,
    min,
    getDay, // NEW: Import getDay for weekend checking
} from "date-fns";
import {
    TZDate
} from "@date-fns/tz";
import { getPool } from '@/lib/database';
import { getCalendar, getCalendarId } from '@/lib/googleCalendar';
import { getWalkLimitForDate } from '@/lib/walkLimit';
import { getWalkFreeRanges } from '@/lib/walkAvailability';
import { getOwnerIdFromSession } from '@/lib/customerAuth';
import { isAuthenticated } from '@/lib/auth';

// --- Database Connection (for exclude_booking_id lookup) ---
const pool = getPool();

// --- Configuration ---
const TIMEZONE = "Europe/London";
const TRAVEL_BUFFER_MINUTES = 15;

// Walk services working hours (dog sitting has its own API)
const WORKING_HOURS_START = 8;   // 8:00 AM
const WORKING_HOURS_END = 20;    // 8:00 PM

// --- Google Calendar ---
const calendar = getCalendar();

interface TimeRange {
    start: Date;
    end: Date;
}

// Ernesto's own client record; his browsing is not a client looking for a walk.
const OWNER_SELF_ID = 1;

/**
 * Note which date a logged-in client looked at and how many start times they
 * were offered (see sql/create_availability_checks.sql). Never allowed to
 * affect the answer: it runs after the response is built and swallows its own
 * errors, including a missing table.
 */
async function noteCheck(request: NextRequest, response: NextResponse): Promise<void> {
    try {
        if (response.status !== 200) return;
        const ownerId = getOwnerIdFromSession(request);
        if (ownerId === null || ownerId === OWNER_SELF_ID) return;
        const params = request.nextUrl.searchParams;
        if (params.get("exclude_booking_id")) return; // rescheduling, not a new want
        const date = params.get("date");
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
        const body = await response.json();
        if (!Array.isArray(body?.availableRanges)) return;
        await pool.query(
            `INSERT INTO hunters_hounds.availability_checks (owner_id, wanted_date, service_type, slots)
             VALUES ($1, $2, $3, $4)`,
            [ownerId, date, (params.get("service_type") || "").slice(0, 40) || null, body.availableRanges.length]
        );
        await pool.query(
            `DELETE FROM hunters_hounds.availability_checks WHERE checked_at < now() - interval '7 days'`
        );
    } catch (err) {
        console.error("[availability] check not recorded:", (err as Error).message);
    }
}

/**
 * exclude_booking_id is for a client moving their own booking. Honoured for
 * the booking's owner and the admin only: for anyone else it revealed whether
 * a slot was taken by one particular booking.
 */
async function allowedExclusion(request: NextRequest, raw: string | null, sessionOwnerId: number | null): Promise<number | null> {
    const id = raw ? parseInt(raw, 10) : NaN;
    if (!Number.isInteger(id)) return null;
    if (isAuthenticated(request)) return id;
    if (sessionOwnerId === null) return null;
    const owned = await pool.query(
        'SELECT 1 FROM hunters_hounds.bookings WHERE id = $1 AND owner_id = $2',
        [id, sessionOwnerId]
    );
    return owned.rows.length > 0 ? id : null;
}

export async function GET(request: NextRequest) {
    const response = await computeAvailability(request);
    await noteCheck(request, response.clone() as NextResponse);
    return response;
}

async function computeAvailability(request: NextRequest): Promise<NextResponse> {
    const searchParams = request.nextUrl.searchParams;
    const dateQuery = searchParams.get("date"); // e.g., "2023-10-31"
    const serviceType = searchParams.get("service_type"); // NEW: Get service type
    const excludeBookingId = searchParams.get("exclude_booking_id"); // For rescheduling: exclude original booking
    // Taken from the session, not the query string: ?owner_id=N previously let
    // anyone probe another owner's travel-time preference. This endpoint must keep
    // working for logged-out visitors browsing availability, so a missing session
    // is not an error — it just means no per-owner preference is applied.
    const sessionOwnerId = getOwnerIdFromSession(request);
    const ownerId = sessionOwnerId !== null ? String(sessionOwnerId) : null;

    if (!dateQuery) {
        return NextResponse.json(
            { error: "Date parameter is required" },
            { status: 400 }
        );
    }

    try {
        // 1. Get the target date using the TZDate constructor
        const targetDate = new TZDate(dateQuery, TIMEZONE);

        // NEW: 2. Check if it's a weekend for walk services
        const dayOfWeek = getDay(targetDate); // 0 = Sunday, 6 = Saturday
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

        // NEW: Block weekends for walk services
        if (isWeekend && serviceType && (serviceType.includes('walk') || serviceType.includes('greet'))) {
            return NextResponse.json({
                availableRanges: [],
                message: "Walk services are only available Monday to Friday"
            });
        }

        // 3. Check walk limit during multi-day sitting
        const isWalkService = serviceType && (serviceType.includes('walk') || serviceType.includes('solo') || serviceType.includes('quick'));
        if (isWalkService) {
            const limitResult = await getWalkLimitForDate(pool, dateQuery);
            if (limitResult.limitReached) {
                return NextResponse.json({
                    availableRanges: [],
                    walkLimitReached: true,
                    message: `Walk limit reached for this date (${limitResult.currentWalkCount}/${limitResult.walkLimit} during active sitting)`
                });
            }
        }

        // 4-8. Free ranges within working hours (shared with the booking routes).
        const availableRanges = await getWalkFreeRanges(dateQuery, {
            excludeBookingId: await allowedExclusion(request, excludeBookingId, sessionOwnerId),
        });

        // 9. Format the final ranges in London time.
        // range boundaries derived from calendar events are plain Date objects (UTC);
        // wrapping in TZDate ensures BST is respected when formatting.
        const finalRanges = availableRanges.map((range) => {
            return {
                start: format(new TZDate(range.start, TIMEZONE), "HH:mm"),
                end: format(new TZDate(range.end, TIMEZONE), "HH:mm"),
            };
        });

        return NextResponse.json({ availableRanges: finalRanges });

    } catch (error) {
        console.error("Error fetching availability:", error);
        return NextResponse.json(
            { error: "Failed to fetch availability" },
            { status: 500 }
        );
    }
}