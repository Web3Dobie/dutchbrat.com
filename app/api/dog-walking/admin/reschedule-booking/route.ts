import { NextResponse, type NextRequest } from "next/server";
import { sendEmail } from "@/lib/emailService";
import { format, differenceInDays } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { sendTelegramNotification } from "@/lib/telegram";
import { sendBookingEmail } from "@/lib/emailService";
import { getServiceDisplayName } from "@/lib/serviceTypes";
import { walkDisplayName, sharedWithSql } from "@/lib/sharedWalk";
import { generateCalendarEvent, type CalendarEventData } from "@/lib/calendarEvents";
import { getPool } from '@/lib/database';
import { getCalendar, getCalendarId } from '@/lib/googleCalendar';
import { isAuthenticated, unauthorizedResponse } from "@/lib/auth";
import { setBookingActor, adminActor } from "@/lib/bookingHistory";
import { repriceMovedWalk } from "@/lib/pricing";

// Database Connection
const pool = getPool();

// Google Calendar
const calendar = getCalendar();

interface RescheduleRequest {
    booking_id: number;
    new_start_time: string; // ISO string
    new_end_time: string;   // ISO string
}

export async function POST(request: NextRequest) {
    if (!isAuthenticated(request)) {
        return unauthorizedResponse();
    }

    const data: RescheduleRequest = await request.json();

    // Validation
    if (!data.booking_id || !data.new_start_time || !data.new_end_time) {
        return NextResponse.json(
            { error: "booking_id, new_start_time, and new_end_time are required" },
            { status: 400 }
        );
    }

    // Validate dates
    const newStartTime = new Date(data.new_start_time);
    const newEndTime = new Date(data.new_end_time);
    const now = new Date();

    if (isNaN(newStartTime.getTime()) || isNaN(newEndTime.getTime())) {
        return NextResponse.json(
            { error: "Invalid date format provided" },
            { status: 400 }
        );
    }

    if (newStartTime < now) {
        return NextResponse.json(
            { error: "Cannot reschedule to a time in the past" },
            { status: 400 }
        );
    }

    if (newEndTime <= newStartTime) {
        return NextResponse.json(
            { error: "End time must be after start time" },
            { status: 400 }
        );
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");
        await setBookingActor(client, adminActor(request));

        // First, fetch the current booking details
        const bookingQuery = `
            SELECT
                b.id,
                b.service_type,
                b.booking_type,
                b.start_time as old_start_time,
                b.end_time as old_end_time,
                b.duration_minutes,
                b.status,
                b.price_pounds,
                b.dog_id_2,
                b.shared_walk_id,
                b.google_event_id,
                o.owner_name,
                o.phone,
                o.email,
                o.address,
                -- Get dog names
                array_agg(
                    CASE
                        WHEN d1.id IS NOT NULL THEN d1.dog_name
                        WHEN d2.id IS NOT NULL THEN d2.dog_name
                        ELSE NULL
                    END
                ) FILTER (WHERE d1.id IS NOT NULL OR d2.id IS NOT NULL) as dog_names
            FROM hunters_hounds.bookings b
            JOIN hunters_hounds.owners o ON b.owner_id = o.id
            LEFT JOIN hunters_hounds.dogs d1 ON b.dog_id_1 = d1.id
            LEFT JOIN hunters_hounds.dogs d2 ON b.dog_id_2 = d2.id
            WHERE b.id = $1 AND b.status = 'confirmed'
            GROUP BY b.id, b.service_type, b.booking_type, b.start_time, b.end_time, b.duration_minutes,
                     b.status, b.price_pounds, b.google_event_id, b.dog_id_2, b.shared_walk_id, o.owner_name, o.phone, o.email, o.address;
        `;

        const bookingResult = await client.query(bookingQuery, [data.booking_id]);

        if (bookingResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return NextResponse.json(
                { error: "Booking not found or not available for rescheduling" },
                { status: 404 }
            );
        }

        const booking = bookingResult.rows[0];

        // Admin route: no walk limit check — admin can reschedule onto any date

        // Check for time conflicts with OTHER bookings (explicitly exclude the booking being rescheduled)
        // Also exclude long dog sittings (6+ hours) which can coexist with walks (per V11.1)
        const bookingIdNum = parseInt(String(data.booking_id));

        console.log(`[Admin] Reschedule check: booking_id=${bookingIdNum}, new_start=${data.new_start_time}, new_end=${data.new_end_time}`);

        const conflictQuery = `
            SELECT id, start_time, end_time, service_type, duration_minutes, shared_walk_id FROM hunters_hounds.bookings
            WHERE id != $1
            AND status = 'confirmed'
            AND (
                (start_time <= $2 AND end_time > $2) OR
                (start_time < $3 AND end_time >= $3) OR
                (start_time >= $2 AND end_time <= $3)
            );
        `;

        const conflictResult = await client.query(conflictQuery, [
            bookingIdNum,
            data.new_start_time,
            data.new_end_time
        ]);

        // Filter out conflicts that don't actually block this booking:
        // 1. The booking being rescheduled (shouldn't happen due to SQL, but double-check)
        // 2. Long dog sittings (6+ hours) - walks can coexist with these (V11.1)
        // 3. Multi-day dog sittings - walks can coexist with these
        // 4. Walk/quick/meet bookings never block a sitting reschedule (V11.1 bidirectional)
        const reschedulingServiceType = (booking.service_type || '').toLowerCase();
        const reschedulingIsSitting = reschedulingServiceType.includes('sitting');

        const actualConflicts = conflictResult.rows.filter(row => {
            if (Number(row.id) === bookingIdNum) return false;

            // The other half of the same shared walk is the same walk, not a
            // clash. Without this the second household could never follow the
            // first to a new time.
            if (booking.shared_walk_id && row.shared_walk_id === booking.shared_walk_id) return false;

            const serviceType = (row.service_type || '').toLowerCase();
            const isSitting = serviceType.includes('sitting');
            const isWalk = serviceType.includes('walk') || serviceType.includes('solo') || serviceType.includes('quick') || serviceType.includes('meet');

            // Rescheduling a sitting: walks can always coexist (bidirectional V11.1 rule)
            if (reschedulingIsSitting && isWalk) return false;

            if (isSitting) {
                const startTime = new Date(row.start_time);
                const endTime = new Date(row.end_time);
                const durationHours = (endTime.getTime() - startTime.getTime()) / (1000 * 60 * 60);

                if (durationHours >= 6) {
                    console.log(`Allowing coexistence: booking ${row.id} is a ${durationHours}h sitting, walks can coexist`);
                    return false;
                }
            }

            return true;
        });

        if (actualConflicts.length > 0) {
            console.log(`[Admin] Reschedule conflict found: booking ${bookingIdNum} conflicts with bookings:`,
                actualConflicts.map(r => `id=${r.id} (${r.start_time} - ${r.end_time})`).join(', '));
            await client.query("ROLLBACK");
            return NextResponse.json(
                { error: "The requested time slot conflicts with another booking" },
                { status: 409 }
            );
        }

        console.log(`[Admin] Reschedule check passed: no conflicts found for booking ${bookingIdNum}`);

        // Calculate new duration — only stored for single (walk) bookings;
        // multi_day and single_day_sitting must keep duration_minutes = NULL (DB constraint)
        const newDurationMinutes = Math.round((newEndTime.getTime() - newStartTime.getTime()) / (1000 * 60));
        const durationToStore = booking.booking_type === 'single' ? newDurationMinutes : null;

        // Rates go by the date of the walk: a walk at list price takes the list
        // price for its new date (and new length); a price set on purpose is
        // kept. See repriceMovedWalk. A shared walk has its own rate and is
        // left alone here.
        const currentPrice = booking.price_pounds === null ? null : parseFloat(booking.price_pounds);
        const newPrice = booking.booking_type === 'single' && !booking.shared_walk_id
            ? repriceMovedWalk({
                oldService: booking.service_type,
                newService: booking.service_type,
                oldDuration: booking.duration_minutes,
                newDuration: newDurationMinutes,
                dogCount: booking.dog_id_2 ? 2 : 1,
                oldStart: booking.old_start_time,
                newStart: newStartTime,
                currentPrice,
            })
            : currentPrice;
        if (newPrice !== currentPrice) {
            console.log(`[Admin] Reschedule re-priced booking ${bookingIdNum}: £${currentPrice} -> £${newPrice}`);
        }
        booking.price_pounds = newPrice; // the calendar, email and Telegram below show the new price

        // 1. Update booking in database
        const updateQuery = `
            UPDATE hunters_hounds.bookings
            SET
                start_time = $2,
                end_time = $3,
                duration_minutes = $4,
                price_pounds = $5
            WHERE id = $1;
        `;

        await client.query(updateQuery, [
            data.booking_id,
            data.new_start_time,
            data.new_end_time,
            durationToStore,
            newPrice,
        ]);

        // 2. Update Google Calendar event
        // A shared walk keeps its name and its "with <the other dog>" in the
        // diary and the email after a move; it used to turn into a plain
        // "Solo Walk".
        const serviceDisplayName = walkDisplayName(booking.service_type, booking.shared_walk_id);
        const dogNames = booking.dog_names?.join(" & ") || "dogs";
        let sharedWith: string | null = null;
        if (booking.shared_walk_id) {
            const partner = await client.query(
                `SELECT ${sharedWithSql('b')} AS shared_with FROM hunters_hounds.bookings b WHERE b.id = $1`,
                [data.booking_id]
            );
            sharedWith = partner.rows[0]?.shared_with ?? null;
        }
        const calendarDogNames = sharedWith ? `${dogNames} (with ${sharedWith})` : dogNames;
        let calendarUpdated = false;

        if (booking.google_event_id) {
            try {
                const isMultiDay = booking.booking_type === 'multi_day';
                const calendarEventData: CalendarEventData = {
                    service_type: serviceDisplayName,
                    dogNames: calendarDogNames,
                    ownerName: booking.owner_name,
                    phone: booking.phone,
                    email: booking.email,
                    address: booking.address,
                    duration_minutes: isMultiDay ? undefined : newDurationMinutes,
                    duration_days: isMultiDay ? differenceInDays(newEndTime, newStartTime) + 1 : undefined,
                    booking_type: isMultiDay ? 'multi_day' : 'single',
                    start_time: newStartTime,
                    end_time: newEndTime,
                    // The price after the move, not before it.
                    price: newPrice != null ? Number(newPrice) : undefined,
                    status: 'confirmed',
                    isRescheduled: true,
                    oldStartTime: new Date(booking.old_start_time),
                };

                const event = generateCalendarEvent(calendarEventData, newStartTime, newEndTime);

                await calendar.events.patch({
                    calendarId: getCalendarId(),
                    eventId: booking.google_event_id,
                    requestBody: event,
                });
                calendarUpdated = true;
                console.log("[Admin] Google Calendar event updated:", booking.google_event_id);
            } catch (calendarError) {
                console.error("Failed to update calendar event:", calendarError);
            }
        } else {
            console.warn(`[Admin] Booking ${data.booking_id} has no google_event_id - calendar not updated`);
        }

        // 3. Send reschedule confirmation email
        const oldFormattedDate = format(new TZDate(new Date(booking.old_start_time), "Europe/London"), "EEEE, MMMM d, yyyy");
        const oldFormattedTime = format(new TZDate(new Date(booking.old_start_time), "Europe/London"), "h:mm a");
        const newFormattedDate = format(new TZDate(newStartTime, "Europe/London"), "EEEE, MMMM d, yyyy");
        const newFormattedTime = format(new TZDate(newStartTime, "Europe/London"), "h:mm a");

        try {
            const emailSubject = `Booking Rescheduled - ${serviceDisplayName}`;
            const emailContent = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #059669;">Booking Rescheduled</h2>

                    <p>Dear ${booking.owner_name},</p>

                    <p>Your booking has been successfully rescheduled:</p>

                    <div style="background: #f3f4f6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                        <h3 style="margin-top: 0; color: #374151;">Updated Booking Details</h3>
                        <p><strong>Service:</strong> ${serviceDisplayName}</p>
                        <p><strong>New Date:</strong> ${newFormattedDate}</p>
                        <p><strong>New Time:</strong> ${newFormattedTime}</p>
                        <p><strong>Dogs:</strong> ${dogNames}</p>
                        ${booking.price_pounds ? `<p><strong>Price:</strong> £${parseFloat(booking.price_pounds).toFixed(2)}</p>` : ''}
                    </div>

                    <div style="background: #fef3c7; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #f59e0b;">
                        <p style="margin: 0; color: #92400e;"><strong>Previous booking time:</strong> ${oldFormattedDate} at ${oldFormattedTime}</p>
                    </div>

                    <p>Please make note of the new date and time. We look forward to seeing you and ${dogNames}!</p>

                    <p>If you need to make any further changes, please contact us as soon as possible.</p>

                    <hr style="margin: 30px 0; border: none; border-top: 1px solid #e5e7eb;">

                    <p style="color: #6b7280; font-size: 14px;">
                        <strong>Hunter's Hounds</strong><br>
                        Professional Dog Walking Service<br>
                        Phone: 07932749772<br>
                        Email: bookings@hunters-hounds.london
                    </p>
                </div>
            `;

            await sendBookingEmail(booking.id, emailSubject, emailContent);
            console.log(`[Admin] Reschedule confirmation emails sent for booking ${booking.id}`);
        } catch (emailError) {
            console.error(`Failed to send reschedule emails for booking ${booking.id}:`, emailError);
        }

        // 4. Send Telegram notification
        try {
            const telegramMessage = `
📅 **BOOKING RESCHEDULED** (ID: ${data.booking_id})

**Customer:** ${booking.owner_name}
**Phone:** ${booking.phone}
**Service:** ${serviceDisplayName}

**OLD TIME:** ${oldFormattedDate} at ${oldFormattedTime}
**NEW TIME:** ${newFormattedDate} at ${newFormattedTime}

**Dogs:** ${dogNames}
${booking.price_pounds ? `**Price:** £${parseFloat(booking.price_pounds).toFixed(2)}` : ''}

**Address:** ${booking.address}
            `.trim();

            await sendTelegramNotification(telegramMessage);
        } catch (telegramError) {
            console.error("Failed to send Telegram notification:", telegramError);
        }

        await client.query("COMMIT");

        return NextResponse.json({
            success: true,
            message: "Booking rescheduled successfully",
            booking_id: data.booking_id,
            new_start_time: data.new_start_time,
            new_end_time: data.new_end_time,
            calendar_updated: calendarUpdated,
        });

    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Admin reschedule booking error:", error);
        return NextResponse.json(
            { error: "Failed to reschedule booking. Please try again." },
            { status: 500 }
        );
    } finally {
        client.release();
    }
}
