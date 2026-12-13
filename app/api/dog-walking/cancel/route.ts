import { NextResponse, type NextRequest } from "next/server";
import { format } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { sendTelegramNotification } from "@/lib/telegram";
import { sendEmail, sendBookingEmail } from "@/lib/emailService";
import { getServiceDisplayName } from "@/lib/serviceTypes";
import { getPool } from '@/lib/database';
import { getCalendar, getCalendarId } from '@/lib/googleCalendar';
import { calculateCancellationFee, describeCancellationFee } from '@/lib/cancellationPolicy';
import { getOwnerIdFromSession } from '@/lib/customerAuth';
import { isAuthenticated } from '@/lib/auth';
import { setBookingActor, adminActor, clientActor, linkActor } from '@/lib/bookingHistory';

// --- Initialization ---

// Database Connection
const pool = getPool();

// Google Calendar
const calendar = getCalendar();

// --- Helper Types ---
interface CancelRequest {
    bookingId?: number;           // For dashboard cancellations
    cancellation_token?: string; // For email link cancellations
    cancel_series?: 'single' | 'series' | 'future'; // For recurring bookings
    acknowledge_fee?: boolean;   // Client has been shown the fee and accepted it
}

interface BookingRow {
    id: number;
    owner_id: number;
    google_event_id: string;
    start_time: string;
    end_time: string;
    service_type: string;
    series_id: number | null;
    series_index: number | null;
    booking_type: string | null;
    price_pounds: string | null;
    shared_walk_id: number | null;
    owner_name: string;
    phone: string;
    email: string;
    dog_name_1: string;
    dog_name_2: string | null;
}

// --- Main POST Function ---
export async function POST(request: NextRequest) {
    const data: CancelRequest = await request.json();

    // Validate that we have either bookingId OR cancellation_token
    if (!data.bookingId && !data.cancellation_token) {
        return NextResponse.json(
            { error: "Either booking ID or cancellation token is required." },
            { status: 400 }
        );
    }

    // Authorise the bookingId path.
    //
    // The token path is self-authorising: cancellation_token is a crypto.randomUUID
    // only the booking's owner receives by email. The bookingId path had NO check,
    // so anyone could cancel any of ~1,120 bookings by guessing integers.
    //
    // It cannot simply be removed: the customer dashboard and the admin
    // manage-bookings page both use it. So it is authorised instead — an admin
    // session may cancel anything, a customer only their own bookings, enforced in
    // the SQL below rather than in a comparison after the fact.
    let cancelAsAdmin = false;
    let cancelOwnerId: number | null = null;

    if (!data.cancellation_token) {
        cancelAsAdmin = isAuthenticated(request);
        if (!cancelAsAdmin) {
            cancelOwnerId = getOwnerIdFromSession(request);
            if (cancelOwnerId === null) {
                return NextResponse.json(
                    { error: "Not authenticated." },
                    { status: 401 }
                );
            }
        }
    }

    const client = await pool.connect();

    let committed = false;
    try {
        await client.query("BEGIN");

        // --- 1. Fetch Booking Details ---
        let bookingResult;

        if (data.cancellation_token) {
            // Email-based cancellation using token
            const selectByTokenQuery = `
                SELECT
                    b.id, b.google_event_id, b.start_time, b.end_time, b.service_type,
                    b.series_id, b.series_index, b.booking_type, b.price_pounds, b.shared_walk_id, b.owner_id,
                    o.owner_name, o.phone, o.email,
                    d1.dog_name AS dog_name_1, d2.dog_name AS dog_name_2
                FROM hunters_hounds.bookings b
                JOIN hunters_hounds.owners o ON b.owner_id = o.id
                JOIN hunters_hounds.dogs d1 ON b.dog_id_1 = d1.id
                LEFT JOIN hunters_hounds.dogs d2 ON b.dog_id_2 = d2.id
                WHERE b.cancellation_token = $1 AND b.status = 'confirmed'
                FOR UPDATE OF b;
            `;
            bookingResult = await client.query(selectByTokenQuery, [data.cancellation_token]);
        } else {
            // Dashboard-based cancellation using booking ID (keep original query)
            const selectByIdQuery = `
                SELECT
                    b.id, b.google_event_id, b.start_time, b.end_time, b.service_type,
                    b.series_id, b.series_index, b.booking_type, b.price_pounds, b.shared_walk_id, b.owner_id,
                    o.owner_name, o.phone, o.email,
                    d1.dog_name AS dog_name_1, d2.dog_name AS dog_name_2
                FROM hunters_hounds.bookings b
                JOIN hunters_hounds.owners o ON b.owner_id = o.id
                JOIN hunters_hounds.dogs d1 ON b.dog_id_1 = d1.id
                LEFT JOIN hunters_hounds.dogs d2 ON b.dog_id_2 = d2.id
                WHERE b.id = $1 AND b.status = 'confirmed'
                  AND ($2::int IS NULL OR b.owner_id = $2::int)
                FOR UPDATE OF b;
            `;
            // cancelOwnerId is null for an admin, which disables the owner filter.
            bookingResult = await client.query(selectByIdQuery, [data.bookingId, cancelOwnerId]);
        }

        if (bookingResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return NextResponse.json(
                { error: "Booking not found or already cancelled." },
                { status: 404 }
            );
        }

        // Properly type the booking result
        const booking = bookingResult.rows[0] as BookingRow;

        // --- 1b. Late-cancellation fee (multi-day sittings only) ---
        // Computed before anything is destroyed, so an unacknowledged fee can
        // abort the cancellation with the calendar event still intact.
        // The late-cancellation fee is for a CLIENT cancelling at short notice.
        // When Ernesto cancels from the admin console no fee applies, and the
        // "accept the fee" step is skipped (decided 2026-12-13). That step used
        // to leave the admin screen unable to cancel such a sitting at all.
        const feeResult = cancelAsAdmin
            ? { ...calculateCancellationFee(booking), feeApplies: false }
            : calculateCancellationFee(booking);

        if (feeResult.feeApplies && !data.acknowledge_fee) {
            await client.query("ROLLBACK");
            return NextResponse.json(
                {
                    requires_fee_acknowledgement: true,
                    fee_pounds: feeResult.feePounds,
                    days_until_start: feeResult.daysUntilStart,
                    message: describeCancellationFee(feeResult),
                },
                { status: 409 }
            );
        }
        const dogs = booking.dog_name_2 ? `${booking.dog_name_1} & ${booking.dog_name_2}` : booking.dog_name_1;
        const displayDate = format(new TZDate(new Date(booking.start_time), "Europe/London"), "EEEE, dd MMMM 'at' HH:mm");

        // --- 3. Update Database Status ---
        // Tell the booking history who is cancelling. The email link proves
        // only that someone had the email, so it is recorded as the link.
        await setBookingActor(
            client,
            data.cancellation_token
                ? linkActor(request, booking.owner_id, 'email cancellation link')
                : cancelAsAdmin
                    ? adminActor(request)
                    : clientActor(request, 'client dashboard')
        );
        const updateQuery = `
            UPDATE hunters_hounds.bookings
            SET status = 'cancelled',
                cancellation_fee_pounds = $2,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1;
        `;
        await client.query(updateQuery, [
            booking.id,
            feeResult.feeApplies ? feeResult.feePounds : null,
        ]);

        // The cancellation is saved BEFORE anything is sent or removed. It used
        // to be the other way round: the calendar event was deleted and the
        // client emailed first, so a failure after that left a booking that
        // was announced as cancelled but still confirmed, and a booking whose
        // calendar event had already gone could not be cancelled at all.
        await client.query("COMMIT");
        committed = true;

        // --- Delete Google Calendar Event ---
        if (booking.google_event_id) {
            try {
                await calendar.events.delete({
                    calendarId: getCalendarId(),
                    eventId: booking.google_event_id,
                });
            } catch (calendarError: any) {
                // Already gone is fine. Anything else leaves a stale event, which
                // the availability check ignores for cancelled bookings.
                const code = calendarError?.code ?? calendarError?.response?.status;
                if (code !== 404 && code !== 410) {
                    console.error(`Cancel: calendar event ${booking.google_event_id} for booking ${booking.id} was not deleted:`, calendarError?.message || calendarError);
                }
            }
        }

        // --- 4. Send Cancellation Email to Customer ---
        const dogNames = booking.dog_name_2
            ? `${booking.dog_name_1} & ${booking.dog_name_2}`
            : booking.dog_name_1;
        const serviceDisplayName = getServiceDisplayName(booking.service_type);

        try {
            const emailSubject = `Booking Cancelled - ${displayDate}`;
            const emailContent = `
                <h1>Booking Cancellation Confirmed</h1>
                <p>Hi ${booking.owner_name},</p>
                <p>Your booking for a <strong>${serviceDisplayName}</strong> has been successfully cancelled.</p>

                <h3>Cancelled Booking Details:</h3>
                <p><strong>Service:</strong> ${serviceDisplayName}</p>
                <p><strong>Date & Time:</strong> ${displayDate}</p>
                <p><strong>Dog(s):</strong> ${dogNames}</p>
                <p><strong>Booking ID:</strong> ${booking.id}</p>
                
                ${feeResult.feeApplies
                    ? `<div style="background:#fef3c7;border-left:4px solid #f59e0b;padding:15px;border-radius:0 8px 8px 0;margin:16px 0;">
                           <p style="margin:0;color:#92400e;"><strong>Cancellation fee: £${feeResult.feePounds.toFixed(2)}</strong><br>
                           ${describeCancellationFee(feeResult)}<br>
                           We will be in touch about settling this.</p>
                       </div>`
                    : `<p><strong>No charges apply.</strong> Your time slot is now available for other customers.</p>`}
                
                <br>
                <p>If you'd like to book another appointment, please visit our booking page.</p>
                <p><strong>Questions?</strong> Feel free to reach out at 07932749772.</p>
                
                <br>
                <p>Thank you for choosing Hunter's Hounds!</p>
                <p><em>Ernesto</em></p>
                
                <hr style="margin: 30px 0; border: none; border-top: 1px solid #e5e7eb;">
                
                <p style="color: #6b7280; font-size: 14px;">
                    <strong>Hunter's Hounds</strong><br>
                    Professional Dog Walking & Pet Care<br>
                    Phone: 07932749772<br>
                    Email: bookings@hunters-hounds.london
                </p>
            `;

            await sendBookingEmail(booking.id, emailSubject, emailContent);
            console.log(`Cancellation confirmation emails sent to all recipients for booking ${booking.id}`);
        } catch (emailError) {
            console.error(`Failed to send cancellation emails for booking ${booking.id}:`, emailError);
            // Continue with the rest of the cancellation process even if email fails
        }

        // --- 5. Send Telegram Notification ---
        // If this was half of a shared walk, the other household is still booked.
        let sharedPartner: { id: number; owner_name: string; dogs: string; price_pounds: string | null } | null = null;
        if (booking.shared_walk_id) {
            const partnerResult = await client.query(
                `SELECT pb.id, po.owner_name, pb.price_pounds,
                        concat_ws(' & ', pd1.dog_name, pd2.dog_name) AS dogs
                   FROM hunters_hounds.bookings pb
                   JOIN hunters_hounds.owners po ON po.id = pb.owner_id
                   JOIN hunters_hounds.dogs pd1 ON pd1.id = pb.dog_id_1
                   LEFT JOIN hunters_hounds.dogs pd2 ON pd2.id = pb.dog_id_2
                  WHERE pb.shared_walk_id = $1 AND pb.id <> $2 AND pb.status = 'confirmed'
                  LIMIT 1`,
                [booking.shared_walk_id, booking.id]
            );
            sharedPartner = partnerResult.rows[0] ?? null;
        }
        const telegramMessage = `
            ❌ <b>BOOKING CANCELLED</b> ❌

            <b>Service:</b> ${serviceDisplayName}
            <b>Time:</b> ${displayDate}
            <b>Client:</b> ${booking.owner_name} (${booking.phone})
            <b>Dog(s):</b> ${dogs}
            
            ${feeResult.feeApplies
                ? `<b>\u26a0\ufe0f LATE CANCELLATION FEE: \u00a3${feeResult.feePounds.toFixed(2)}</b> (${feeResult.daysUntilStart}d notice)`
                : feeResult.reason === 'inside-notice-period-unpriced'
                    ? `<b>\u26a0\ufe0f Inside notice period but UNPRICED</b> \u2014 no fee charged (${feeResult.daysUntilStart}d notice)`
                    : ''}

            ${sharedPartner
                ? `<b>\u26a0\ufe0f This was a SHARED WALK.</b> ${sharedPartner.dogs} (${sharedPartner.owner_name}, booking #${sharedPartner.id}) is still booked at this time for \u00a3${Number(sharedPartner.price_pounds ?? 0).toFixed(2)}. The slot is NOT free, and you may want to tell them or change their price.`
                : '<i>Slot is now free for re-booking.</i>'}
        `;
        try {
            await sendTelegramNotification(telegramMessage);
        } catch (telegramError) {
            console.error("Cancel: Telegram notification failed:", telegramError);
        }

        return NextResponse.json(
            { success: true, message: "Booking successfully cancelled." },
            { status: 200 }
        );

    } catch (error) {
        if (committed) {
            // The booking IS cancelled; only a notification step failed.
            console.error("Cancellation saved, but a follow-up step failed:", error);
            return NextResponse.json(
                { success: true, message: "Booking successfully cancelled." },
                { status: 200 }
            );
        }
        await client.query("ROLLBACK").catch(() => undefined);
        console.error("Cancellation pipeline failed:", error);

        return NextResponse.json(
            { error: "Cancellation failed due to a server error." },
            { status: 500 }
        );
    } finally {
        client.release();
    }
}