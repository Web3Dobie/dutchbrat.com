// lib/walkAvailability.ts
//
// When is a walk slot free? ONE place answers it, so the calendar a client is
// shown and the check made at the moment they book cannot disagree. Until
// 2026-12-13 only the calendar asked: the booking routes took the client's
// word for it, so a stale page (or two clients at the same minute) could both
// book one slot.
//
// The diary is the Google Calendar: it holds every booking and Ernesto's own
// commitments. Admin routes deliberately do NOT use the check: Ernesto books
// over existing walks on purpose.

import { startOfDay, endOfDay, isBefore, max, format } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { getPool } from '@/lib/database';
import { getCalendar, getCalendarId } from '@/lib/googleCalendar';

export const TIMEZONE = "Europe/London";
export const TRAVEL_BUFFER_MINUTES = 15;
// Walk services working hours (dog sitting has its own API)
export const WORKING_HOURS_START = 8;   // 8:00 AM
export const WORKING_HOURS_END = 20;    // 8:00 PM

export interface TimeRange {
    start: Date;
    end: Date;
}

interface Queryable {
    query: (text: string, params?: unknown[]) => Promise<unknown>;
}

const pool = getPool();
const calendar = getCalendar();

/** The London calendar day (YYYY-MM-DD) an instant falls on. */
export function londonDay(instant: Date | string): string {
    return format(new TZDate(new Date(instant), TIMEZONE), "yyyy-MM-dd");
}

/**
 * Free ranges for single walk / meet & greet bookings on one London day
 * (YYYY-MM-DD), inside working hours. Empty when the day is blocked.
 * excludeBookingId: a booking being moved, whose own calendar event must not
 * count against it.
 */
export async function getWalkFreeRanges(
    dateQuery: string,
    options: { excludeBookingId?: number | null } = {}
): Promise<TimeRange[]> {
    let excludedEventId: string | null = null;
    if (options.excludeBookingId) {
        const result = await pool.query(
            'SELECT google_event_id FROM hunters_hounds.bookings WHERE id = $1',
            [options.excludeBookingId]
        );
        if (result.rows.length > 0 && result.rows[0].google_event_id) {
            excludedEventId = result.rows[0].google_event_id;
        }
    }

    const targetDate = new TZDate(dateQuery, TIMEZONE);

    // 4. Define the day's boundaries
    const dayStart = startOfDay(targetDate);
    const dayEnd = endOfDay(targetDate);

    // 5. Fetch Google Calendar events
    const res = await calendar.events.list({
        calendarId: getCalendarId(),
        timeMin: dayStart.toISOString(),
        timeMax: dayEnd.toISOString(),
        singleEvents: true,
        orderBy: "startTime",
    });

    // Filter out the excluded event (for rescheduling)
    const rawBusyEvents = (res.data.items || []).filter(event =>
        !excludedEventId || event.id !== excludedEventId
    );

    // Cross-check DB: exclude events that belong to cancelled bookings.
    // Guards against Google Calendar deletion failures leaving stale events.
    let cancelledEventIds = new Set<string>();
    const calendarEventIds = rawBusyEvents.map(e => e.id).filter(Boolean) as string[];
    if (calendarEventIds.length > 0) {
        const cancelCheckClient = await pool.connect();
        try {
            const cancelResult = await cancelCheckClient.query(
                `SELECT google_event_id FROM hunters_hounds.bookings
                 WHERE google_event_id = ANY($1) AND status = 'cancelled'`,
                [calendarEventIds]
            );
            cancelledEventIds = new Set(cancelResult.rows.map((r: { google_event_id: string }) => r.google_event_id));
        } finally {
            cancelCheckClient.release();
        }
    }
    const busyEvents = rawBusyEvents.filter(e => !cancelledEventIds.has(e.id!));

    // Build a per-event travel buffer map: each existing booking uses ITS OWN client's
    // travel time, not the requesting client's. This prevents a short-travel-time client
    // from booking a slot that leaves insufficient gap before a far-away client's booking.
    const eventTravelBuffers = new Map<string, number>();
    if (calendarEventIds.length > 0) {
        const travelClient = await pool.connect();
        try {
            const travelResult = await travelClient.query(
                `SELECT b.google_event_id, o.extended_travel_time
                 FROM hunters_hounds.bookings b
                 JOIN hunters_hounds.owners o ON b.owner_id = o.id
                 WHERE b.google_event_id = ANY($1)
                   AND b.status != 'cancelled'`,
                [calendarEventIds]
            );
            for (const row of travelResult.rows) {
                eventTravelBuffers.set(
                    row.google_event_id,
                    row.extended_travel_time ? 30 : TRAVEL_BUFFER_MINUTES
                );
            }
        } finally {
            travelClient.release();
        }
    }

    // 5. Check for all-day blocking events (vacations, holidays, personal time)
    // Compare date strings directly to avoid BST/UTC overlap false positives —
    // Google all-day events use exclusive end date, so event covers [start.date, end.date)
    const hasAllDayBlock = busyEvents.some((event) => {
        if (!event.start?.date || !event.end?.date) return false;
        if (event.start.date > dateQuery) return false;   // starts after the requested date
        if (event.end.date <= dateQuery) return false;    // ends on or before the requested date
        const description = event.description || '';
        const summary = event.summary || '';
        if (summary.includes('Multi-Day Dog Sitting')) return false;
        if (summary.includes('Dog Sitting')) return false;
        if (description.includes('Multi-day booking')) return false;
        if (description.includes('Booking Type: Multi-Day')) return false;
        return true;
    });

    if (hasAllDayBlock) {
        return [];
    }

    // 6. Define working hours for walk services (9:00-20:00)
    const workDayStart = new TZDate(targetDate, TIMEZONE);
    workDayStart.setHours(WORKING_HOURS_START, 0, 0, 0);

    const workDayEnd = new TZDate(targetDate, TIMEZONE);
    workDayEnd.setHours(WORKING_HOURS_END, 0, 0, 0);

    // 6. Sanitize and "Pad" all busy events with conditional logic
    const paddedBusyTimes: TimeRange[] = busyEvents
        .filter((event) => event.start?.dateTime && event.end?.dateTime)
        // Skip dog sitting events where walks can occur:
        // - Multi-day sitting: dog stays at home, walker can go out
        // - Single-day sitting (6+ hours): long enough that dog rests at home
        // Checks both summary and description, standardized and legacy formats
        .filter((event) => {
            const description = event.description || '';
            const summary = event.summary || '';

            // Multi-day sitting: standardized and legacy format checks
            if (summary.includes('Multi-Day Dog Sitting')) return false;
            if (description.includes('Multi-day booking')) return false;
            if (description.includes('Booking Type: Multi-Day')) return false;

            // Single-day sittings (any duration) DO block walks — Hunter is physically present
            // with that dog. Only multi-day sittings are exempt (dog lives at client's home).

            return true; // Include everything else (blocks walks)
        })
        .map((event) => {
            const start = new Date(event.start!.dateTime!);
            const end = new Date(event.end!.dateTime!);

            // Use this booking's own client's travel time as the buffer.
            // Falls back to 15 min for non-booking calendar events (holidays, etc.)
            const eventBuffer = eventTravelBuffers.get(event.id!) ?? TRAVEL_BUFFER_MINUTES;

            const isFirstBooking = start.getTime() === workDayStart.getTime();
            const isLastBooking = end.getTime() === workDayEnd.getTime();

            const paddedStart = isFirstBooking
                ? start
                : new Date(start.getTime() - eventBuffer * 60000);

            const paddedEnd = isLastBooking
                ? end
                : new Date(end.getTime() + eventBuffer * 60000);

            return {
                start: paddedStart,
                end: paddedEnd,
            };
        });

    // 7. Merge overlapping padded events
    const mergedBusyTimes: TimeRange[] = [];
    if (paddedBusyTimes.length > 0) {
        paddedBusyTimes.sort((a, b) => a.start.getTime() - b.start.getTime());
        let currentMerge = { ...paddedBusyTimes[0] };
        for (let i = 1; i < paddedBusyTimes.length; i++) {
            const nextEvent = paddedBusyTimes[i];
            if (nextEvent.start.getTime() <= currentMerge.end.getTime()) {
                currentMerge.end = max([currentMerge.end, nextEvent.end]);
            } else {
                mergedBusyTimes.push(currentMerge);
                currentMerge = { ...nextEvent };
            }
        }
        mergedBusyTimes.push(currentMerge);
    }

    // 8. Invert: Find free ranges within working hours
    const availableRanges: TimeRange[] = [];
    let currentFreeStart = workDayStart;

    for (const busyBlock of mergedBusyTimes) {
        if (isBefore(currentFreeStart, busyBlock.start)) {
            availableRanges.push({
                start: currentFreeStart,
                end: busyBlock.start,
            });
        }
        currentFreeStart = max([currentFreeStart, busyBlock.end]);
    }

    if (isBefore(currentFreeStart, workDayEnd)) {
        availableRanges.push({
            start: currentFreeStart,
            end: workDayEnd,
        });
    }

    return availableRanges;
}

/**
 * Free ranges as the SERIES availability check works them out. Its rules differ
 * a little from getWalkFreeRanges (one travel gap for every event, and a
 * single-day sitting of 6+ hours does not block), so a series is checked at
 * booking time by the same rules it was offered under.
 */
export async function getSeriesFreeRanges(
    targetDate: Date,
    durationMinutes: number,
    travelBufferMinutes: number
): Promise<TimeRange[]> {
    const dayStart = startOfDay(targetDate);
    const dayEnd = endOfDay(targetDate);

    // Fetch Google Calendar events
    const res = await calendar.events.list({
        calendarId: getCalendarId(),
        timeMin: dayStart.toISOString(),
        timeMax: dayEnd.toISOString(),
        singleEvents: true,
        orderBy: "startTime",
    });

    const busyEvents = res.data.items || [];

    // Check for all-day blocking events (non-Hunter's Hounds events)
    const hasAllDayBlock = busyEvents.some((event) => {
        if (event.start?.date && event.end?.date) {
            // All-day event detected - check if it's a Hunter's Hounds business event
            const description = event.description || '';
            const summary = event.summary || '';

            // Allow walks during Dog Sitting events (check both summary and description)
            // Standardized format: summary includes "Dog Sitting" and description has "Booking Type: Multi-Day"
            // Legacy format: summary includes "Multi-Day Dog Sitting" or description has "Multi-day booking"
            if (summary.includes('Multi-Day Dog Sitting')) return false;
            if (summary.includes('Dog Sitting')) return false;
            if (description.includes('Multi-day booking')) return false;
            if (description.includes('Booking Type: Multi-Day')) return false;

            // Any other all-day event is a blocking event (vacation, personal time, etc.)
            return true;
        }
        return false;
    });

    // If there's an all-day block on this date, return no availability
    if (hasAllDayBlock) {
        return [];
    }

    // Define working hours
    const workDayStart = new TZDate(targetDate, TIMEZONE);
    workDayStart.setHours(WORKING_HOURS_START, 0, 0, 0);
    const workDayEnd = new TZDate(targetDate, TIMEZONE);
    workDayEnd.setHours(WORKING_HOURS_END, 0, 0, 0);

    // Process and pad busy events (only timed events)
    const paddedBusyTimes: TimeRange[] = busyEvents
        .filter((event) => event.start?.dateTime && event.end?.dateTime)
        .filter((event) => {
            // Skip multi-day and long single-day sitting (allow walks during these)
            const description = event.description || '';
            const summary = event.summary || '';

            // Multi-day sitting: standardized and legacy format checks
            // Standardized: "Booking Type: Multi-Day" in description
            // Legacy: "Multi-Day Dog Sitting" in summary or "Multi-day booking" in description
            if (summary.includes('Multi-Day Dog Sitting')) return false;
            if (description.includes('Multi-day booking')) return false;
            if (description.includes('Booking Type: Multi-Day')) return false;

            // Single-day long sitting (6+ hours): has "Dog Sitting" in summary and duration in description
            if (summary.includes('Dog Sitting')) {
                // Check duration from description
                // Standardized format: "Duration: 6 hours" or "Duration: 360 minutes"
                // Legacy format: same pattern
                const minutesMatch = description.match(/Duration:\s*(\d+)\s*minutes/i);
                const hoursMatch = description.match(/Duration:\s*(\d+)\s*hours?/i);

                if (minutesMatch) {
                    const minutes = parseInt(minutesMatch[1], 10);
                    if (minutes >= 360) return false; // 6+ hours
                } else if (hoursMatch) {
                    const hours = parseInt(hoursMatch[1], 10);
                    if (hours >= 6) return false;
                }
            }

            return true;
        })
        .map((event) => {
            const start = new Date(event.start!.dateTime!);
            const end = new Date(event.end!.dateTime!);

            const isFirstBooking = start.getTime() === workDayStart.getTime();
            const isLastBooking = end.getTime() === workDayEnd.getTime();

            const paddedStart = isFirstBooking
                ? start
                : new Date(start.getTime() - travelBufferMinutes * 60000);
            const paddedEnd = isLastBooking
                ? end
                : new Date(end.getTime() + travelBufferMinutes * 60000);

            return { start: paddedStart, end: paddedEnd };
        });

    // Merge overlapping busy times
    const mergedBusyTimes: TimeRange[] = [];
    if (paddedBusyTimes.length > 0) {
        paddedBusyTimes.sort((a, b) => a.start.getTime() - b.start.getTime());
        let currentMerge = { ...paddedBusyTimes[0] };
        for (let i = 1; i < paddedBusyTimes.length; i++) {
            const nextEvent = paddedBusyTimes[i];
            if (nextEvent.start.getTime() <= currentMerge.end.getTime()) {
                currentMerge.end = max([currentMerge.end, nextEvent.end]);
            } else {
                mergedBusyTimes.push(currentMerge);
                currentMerge = { ...nextEvent };
            }
        }
        mergedBusyTimes.push(currentMerge);
    }

    // Calculate free ranges
    const availableRanges: TimeRange[] = [];
    let currentFreeStart = workDayStart;

    for (const busyBlock of mergedBusyTimes) {
        if (isBefore(currentFreeStart, busyBlock.start)) {
            availableRanges.push({
                start: currentFreeStart,
                end: busyBlock.start,
            });
        }
        currentFreeStart = max([currentFreeStart, busyBlock.end]);
    }

    if (isBefore(currentFreeStart, workDayEnd)) {
        availableRanges.push({
            start: currentFreeStart,
            end: workDayEnd,
        });
    }

    // Filter out ranges too short for the requested duration
    return availableRanges.filter(range => {
        const rangeDuration = (range.end.getTime() - range.start.getTime()) / 60000;
        return rangeDuration >= durationMinutes;
    });
}

/**
 * Does [start, end] sit wholly inside one free range? Range edges are taken to
 * the minute, as the calendar shows them to the client.
 */
export function slotIsFree(ranges: TimeRange[], start: Date, end: Date): boolean {
    const floorMinute = (d: Date) => Math.floor(d.getTime() / 60000) * 60000;
    return ranges.some(r => floorMinute(r.start) <= start.getTime() && floorMinute(r.end) >= end.getTime());
}

/**
 * Take the booking lock for these London days, inside the caller's transaction.
 * Two clients booking the same day are then handled one after the other, and
 * because each route writes its calendar event before COMMIT, the second sees
 * the first. Days are locked in sorted order so two series cannot deadlock.
 */
export async function lockBookingDays(client: Queryable, days: string[]): Promise<void> {
    const unique = Array.from(new Set(days)).sort();
    for (const day of unique) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('hh-book-day:' || $1))`, [day]);
    }
}
