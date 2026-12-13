import { NextResponse, type NextRequest } from "next/server";
import { resolveActor, mayExceedBookingHorizon } from '@/lib/bookingActor';
import {
    format,
    addDays,
    addWeeks,
    getDay,
    parse,
    startOfDay,
    endOfDay,
    isBefore,
    max,
} from "date-fns";
import { TZDate } from "@date-fns/tz";
import { getPool } from '@/lib/database';
import { getCalendar, getCalendarId } from '@/lib/googleCalendar';
import { getWalkLimitForDate } from '@/lib/walkLimit';
import { getWalkFreeRanges } from '@/lib/walkAvailability';

// --- Configuration ---
const TIMEZONE = "Europe/London";
const TRAVEL_BUFFER_MINUTES = 15;
const WORKING_HOURS_START = 8;
const WORKING_HOURS_END = 20;
const MAX_WEEKS_AHEAD = 12;        // clients
const ADMIN_MAX_WEEKS_AHEAD = 52;  // Ernesto plans a standing roster half a year or more ahead
const DATES_CHECKED_AT_ONCE = 5;   // each date is a calendar lookup; a long series must not time out

// --- Database Connection ---
const pool = getPool();

// --- Google Calendar ---
const calendar = getCalendar();

interface TimeRange {
    start: Date;
    end: Date;
}

interface AvailableDate {
    date: string; // YYYY-MM-DD
    displayDate: string; // "Mon 10 Feb"
    time: string; // HH:mm
    status: 'available';
}

interface ConflictingDate {
    date: string;
    displayDate: string;
    requestedTime: string;
    status: 'conflict';
    reason: string;
    alternatives: Array<{
        time: string;
        displayTime: string;
    }>;
}

interface BlockedDate {
    date: string;
    displayDate: string;
    status: 'blocked';
    reason: string;
}

interface CheckAvailabilityRequest {
    owner_id: number;
    service_type: string;
    duration_minutes: number;
    recurrence_pattern: 'weekly' | 'biweekly' | 'custom';
    days_of_week?: number[]; // ISO weekday: 1=Mon, 7=Sun
    preferred_time: string; // HH:mm format
    start_date: string; // YYYY-MM-DD
    weeks_ahead?: number;
    /** Alternative to weeks_ahead (the admin page sends this): last day, YYYY-MM-DD, exclusive. */
    end_date?: string;
}

export async function POST(request: NextRequest) {
    // Was unauthenticated and took owner_id from the body on trust, which
    // exposed the diary to anyone. An admin may check any owner; a client only
    // their own.
    const bodyForAuth = await request.clone().json().catch(() => ({}));
    const actor = resolveActor(request, bodyForAuth?.owner_id ?? null);
    if ('response' in actor) return actor.response;
    // Every query below uses the VERIFIED owner, never the body's claim.
    const owner_id = actor.ownerId;

    try {
        const body: CheckAvailabilityRequest = await request.json();
        const {
            owner_id: _requestedOwnerId,
            service_type,
            duration_minutes,
            recurrence_pattern,
            days_of_week,
            preferred_time,
            start_date,
            weeks_ahead,
            end_date,
        } = body;

        // Validate required fields
        if (!owner_id || !service_type || !duration_minutes || !recurrence_pattern || !preferred_time || !start_date) {
            return NextResponse.json(
                { error: "Missing required fields" },
                { status: 400 }
            );
        }

        // Validate weeks_ahead
        // The length comes as weeks_ahead (client form) or as end_date (admin
        // page). Until 2026-12-13 end_date was not read, so every admin series
        // was 12 weeks whatever "Run for" said.
        let requestedWeeks = Number(weeks_ahead) || 0;
        if (!requestedWeeks && end_date && /^\d{4}-\d{2}-\d{2}$/.test(end_date)) {
            const days = (Date.parse(`${end_date}T12:00:00Z`) - Date.parse(`${start_date}T12:00:00Z`)) / 86400000;
            if (days > 0) requestedWeeks = Math.ceil(days / 7);
        }
        const maxWeeks = mayExceedBookingHorizon(actor) ? ADMIN_MAX_WEEKS_AHEAD : MAX_WEEKS_AHEAD;
        const validatedWeeksAhead = Math.min(requestedWeeks || 12, maxWeeks);

        // Get travel buffer based on owner's extended_travel_time preference
        let travelBufferMinutes = TRAVEL_BUFFER_MINUTES;
        const dbClient = await pool.connect();
        try {
            const ownerResult = await dbClient.query(
                'SELECT extended_travel_time FROM hunters_hounds.owners WHERE id = $1',
                [owner_id]
            );
            if (ownerResult.rows[0]?.extended_travel_time === true) {
                travelBufferMinutes = 30;
            }
        } finally {
            dbClient.release();
        }

        // Generate all target dates based on recurrence pattern
        const targetDates = generateTargetDates(
            start_date,
            validatedWeeksAhead,
            recurrence_pattern,
            days_of_week
        );

        // Check availability for each date
        const availableDates: AvailableDate[] = [];
        const conflictingDates: ConflictingDate[] = [];
        const blockedDates: BlockedDate[] = [];

        // Parse preferred time
        const [prefHour, prefMinute] = preferred_time.split(':').map(Number);

        const checkOne = async (dateStr: string): Promise<void> => {
            const targetDate = new TZDate(dateStr, TIMEZONE);
            const dayOfWeek = getDay(targetDate);
            const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

            // Check if it's a weekend (walks not available)
            if (isWeekend) {
                blockedDates.push({
                    date: dateStr,
                    displayDate: format(targetDate, "EEE d MMM"),
                    status: 'blocked',
                    reason: 'Walks not available on weekends'
                });
                return;
            }

            // Check walk limit during multi-day sitting
            const limitResult = await getWalkLimitForDate(pool, dateStr);
            if (limitResult.limitReached) {
                blockedDates.push({
                    date: dateStr,
                    displayDate: format(targetDate, "EEE d MMM"),
                    status: 'blocked',
                    reason: `Walk limit reached (${limitResult.currentWalkCount}/${limitResult.walkLimit} during active sitting)`
                });
                return;
            }

            // Get availability for this date
            const availability = await getWalkFreeRanges(dateStr);

            // Check if preferred time fits
            const preferredStart = new TZDate(targetDate, TIMEZONE);
            preferredStart.setHours(prefHour, prefMinute, 0, 0);
            const preferredEnd = new Date(preferredStart.getTime() + duration_minutes * 60000);

            const fitsPreferred = availability.some(range =>
                range.start.getTime() <= preferredStart.getTime() &&
                range.end.getTime() >= preferredEnd.getTime()
            );

            if (fitsPreferred) {
                availableDates.push({
                    date: dateStr,
                    displayDate: format(targetDate, "EEE d MMM"),
                    time: preferred_time,
                    status: 'available'
                });
            } else {
                // Find alternative times
                const alternatives = findAlternativeTimes(
                    availability,
                    duration_minutes,
                    prefHour * 60 + prefMinute
                );

                if (alternatives.length > 0) {
                    conflictingDates.push({
                        date: dateStr,
                        displayDate: format(targetDate, "EEE d MMM"),
                        requestedTime: preferred_time,
                        status: 'conflict',
                        reason: 'Requested time not available',
                        alternatives: alternatives // Show all available alternatives
                    });
                } else {
                    blockedDates.push({
                        date: dateStr,
                        displayDate: format(targetDate, "EEE d MMM"),
                        status: 'blocked',
                        reason: 'Fully booked on this date'
                    });
                }
            }
        };

        // A few dates at a time, then back into date order.
        for (let i = 0; i < targetDates.length; i += DATES_CHECKED_AT_ONCE) {
            await Promise.all(targetDates.slice(i, i + DATES_CHECKED_AT_ONCE).map(checkOne));
        }
        const byDate = (x: { date: string }, y: { date: string }) => x.date.localeCompare(y.date);
        availableDates.sort(byDate);
        conflictingDates.sort(byDate);
        blockedDates.sort(byDate);

        return NextResponse.json({
            success: true,
            summary: {
                total_requested: targetDates.length,
                available: availableDates.length,
                conflicts: conflictingDates.length,
                blocked: blockedDates.length,
            },
            available_dates: availableDates,
            conflicting_dates: conflictingDates,
            blocked_dates: blockedDates,
        });

    } catch (error) {
        console.error("Error checking recurring availability:", error);
        return NextResponse.json(
            { error: "Failed to check availability" },
            { status: 500 }
        );
    }
}

/**
 * Generate all target dates based on recurrence pattern
 */
function generateTargetDates(
    startDateStr: string,
    weeksAhead: number,
    pattern: 'weekly' | 'biweekly' | 'custom',
    daysOfWeek?: number[]
): string[] {
    const dates: string[] = [];
    const startDate = parse(startDateStr, 'yyyy-MM-dd', new Date());
    const endDate = addWeeks(startDate, weeksAhead);

    if (pattern === 'weekly') {
        // Same day every week
        let current = startDate;
        while (isBefore(current, endDate)) {
            dates.push(format(current, 'yyyy-MM-dd'));
            current = addWeeks(current, 1);
        }
    } else if (pattern === 'biweekly') {
        // Same day every 2 weeks
        let current = startDate;
        while (isBefore(current, endDate)) {
            dates.push(format(current, 'yyyy-MM-dd'));
            current = addWeeks(current, 2);
        }
    } else if (pattern === 'custom' && daysOfWeek && daysOfWeek.length > 0) {
        // Custom days of week (e.g., Mon, Wed, Fri)
        let current = startDate;
        while (isBefore(current, endDate)) {
            const currentIsoDay = getDay(current) === 0 ? 7 : getDay(current); // Convert to ISO (1-7)
            if (daysOfWeek.includes(currentIsoDay)) {
                dates.push(format(current, 'yyyy-MM-dd'));
            }
            current = addDays(current, 1);
        }
    }

    return dates;
}

/**
 * Get available time ranges for a specific date
 */

/**
 * Find alternative times within available ranges
 */
function findAlternativeTimes(
    availableRanges: TimeRange[],
    durationMinutes: number,
    preferredMinutes: number
): Array<{ time: string; displayTime: string }> {
    const alternatives: Array<{ time: string; displayTime: string; distance: number }> = [];

    for (const range of availableRanges) {
        // Generate possible start times on the quarter-hour grid the booking form offers
        let current = new Date(range.start);
        while (current.getTime() + durationMinutes * 60000 <= range.end.getTime()) {
            // London wall-clock time: the server runs in UTC, which is an hour
            // behind all summer.
            const local = new TZDate(current, TIMEZONE);
            const timeStr = format(local, 'HH:mm');
            const distance = Math.abs(local.getHours() * 60 + local.getMinutes() - preferredMinutes);

            alternatives.push({
                time: timeStr,
                displayTime: format(local, 'h:mm a'),
                distance
            });

            current = new Date(current.getTime() + 15 * 60000); // quarter-hour increments
        }
    }

    // Sort by distance from preferred time, then by time
    alternatives.sort((a, b) => {
        if (a.distance !== b.distance) return a.distance - b.distance;
        return a.time.localeCompare(b.time);
    });

    return alternatives.map(({ time, displayTime }) => ({ time, displayTime }));
}
