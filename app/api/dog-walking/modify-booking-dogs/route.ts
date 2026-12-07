import { NextResponse, type NextRequest } from "next/server";
import { format } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { sendTelegramNotification } from "@/lib/telegram";
import { sendBookingEmail } from "@/lib/emailService";
import { getSoloWalkPrice } from "@/lib/pricing";
import { getServiceDisplayName } from "@/lib/serviceTypes";
import { getPool } from '@/lib/database';
import { getCalendar, getCalendarId } from '@/lib/googleCalendar';
import { requireOwner } from '@/lib/customerAuth';
import { SHARED_WALK_LOCKED_MESSAGE } from '@/lib/sharedWalk';
import { setBookingActor, clientActor } from '@/lib/bookingHistory';

// Database Connection
const pool = getPool();

// Google Calendar
const calendar = getCalendar();

interface ModifyDogsRequest {
    booking_id: number;
    dog_id_1: number;        // Required - must have at least 1 dog
    dog_id_2?: number | null; // Optional - null to remove second dog
}

export async function POST(request: NextRequest) {
    // Acted on any booking_id with no ownership check. Called only from the
    // customer dashboard (BookingManager).
    const auth = requireOwner(request);
    if ('response' in auth) return auth.response;

    const data: ModifyDogsRequest = await request.json();

    // Validation
    if (!data.booking_id) {
        return NextResponse.json(
            { error: "booking_id is required" },
            { status: 400 }
        );
    }

    if (!data.dog_id_1) {
        return NextResponse.json(
            { error: "Booking must have at least one dog" },
            { status: 400 }
        );
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");
        await setBookingActor(client, clientActor(request));

        // Fetch the current booking details with owner info
        const bookingQuery = `
            SELECT
                b.id,
                b.owner_id,
                b.service_type,
                b.start_time,
                b.end_time,
                b.duration_minutes,
                b.status,
                b.price_pounds,
                b.google_event_id,
                b.shared_walk_id,
                b.dog_id_1 as current_dog_id_1,
                b.dog_id_2 as current_dog_id_2,
                o.owner_name,
                o.phone,
                o.email,
                o.address
            FROM hunters_hounds.bookings b
            JOIN hunters_hounds.owners o ON b.owner_id = o.id
            WHERE b.id = $1 AND b.status = 'confirmed' AND b.owner_id = $2;
        `;

        const bookingResult = await client.query(bookingQuery, [data.booking_id, auth.ownerId]);

        if (bookingResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return NextResponse.json(
                { error: "Booking not found or not available for modification" },
                { status: 404 }
            );
        }

        const booking = bookingResult.rows[0];

        // A shared walk is one dog per household at an agreed price; changing
        // the dogs here would reprice it as a solo walk.
        if (booking.shared_walk_id) {
            await client.query("ROLLBACK");
            return NextResponse.json({ error: SHARED_WALK_LOCKED_MESSAGE }, { status: 409 });
        }

        // Check if booking is in the future
        const startTime = new Date(booking.start_time);
        const now = new Date();
        const twoHoursFromNow = new Date(now.getTime() + 2 * 60 * 60 * 1000);

        if (startTime < twoHoursFromNow) {
            await client.query("ROLLBACK");
            return NextResponse.json(
                { error: "Cannot modify dogs for bookings starting within 2 hours" },
                { status: 400 }
            );
        }

        // Validate that the dogs belong to this owner
        const dogsToValidate = [data.dog_id_1];
        if (data.dog_id_2) {
            dogsToValidate.push(data.dog_id_2);
        }

        const validateDogsQuery = `
            SELECT id, dog_name FROM hunters_hounds.dogs
            WHERE id = ANY($1) AND owner_id = $2;
        `;
        const validateResult = await client.query(validateDogsQuery, [dogsToValidate, booking.owner_id]);

        if (validateResult.rows.length !== dogsToValidate.length) {
            await client.query("ROLLBACK");
            return NextResponse.json(
                { error: "Selected dog(s) do not belong to your account" },
                { status: 400 }
            );
        }

        // Create a map of dog IDs to names for later use
        const dogMap = new Map<number, string>();
        validateResult.rows.forEach(row => dogMap.set(row.id, row.dog_name));

        // Calculate new price for Solo Walk service
        let newPrice = booking.price_pounds;
        const dogCount = data.dog_id_2 ? 2 : 1;
        const isSoloWalk = booking.service_type === 'solo' ||
                          booking.service_type.toLowerCase().includes('solo');

        console.log(`[Modify Dogs] Calculating price: service_type=${booking.service_type}, isSoloWalk=${isSoloWalk}, duration=${booking.duration_minutes}, dogCount=${dogCount}`);

        if (isSoloWalk) {
            // Use duration_minutes, default to 60 if null/undefined
            const duration = booking.duration_minutes || 60;
            // Priced on the booking's OWN date: a client adding a second dog in
            // December to a January walk gets January's price.
            const calculatedPrice = getSoloWalkPrice(duration, dogCount, booking.start_time);

            console.log(`[Modify Dogs] Solo Walk price calculation: duration=${duration}, dogCount=${dogCount}, date=${booking.start_time}, calculatedPrice=${calculatedPrice}`);

            // Only update if we got a valid price.
            //
            // The hardcoded fallback that used to live here is deliberately
            // gone: it was a second copy of the price table and would have
            // written 2026 prices for ever after the rate change, silently and
            // only on the path a client uses to add a dog. An unrecognised
            // duration now leaves the existing price alone and says so.
            if (calculatedPrice > 0) {
                newPrice = calculatedPrice;
            } else {
                console.warn(`[Modify Dogs] No price for duration=${duration} on booking ${booking.id}; leaving price_pounds at ${booking.price_pounds}`);
            }
        }

        console.log(`[Modify Dogs] Final price: ${newPrice} (was ${booking.price_pounds})`);

        // Check if anything actually changed
        const dog1Changed = data.dog_id_1 !== booking.current_dog_id_1;
        const dog2Changed = (data.dog_id_2 || null) !== booking.current_dog_id_2;

        if (!dog1Changed && !dog2Changed) {
            await client.query("ROLLBACK");
            return NextResponse.json(
                { error: "No changes detected" },
                { status: 400 }
            );
        }

        // Update booking in database
        const updateQuery = `
            UPDATE hunters_hounds.bookings
            SET
                dog_id_1 = $2,
                dog_id_2 = $3,
                price_pounds = $4
            WHERE id = $1;
        `;

        await client.query(updateQuery, [
            data.booking_id,
            data.dog_id_1,
            data.dog_id_2 || null,
            newPrice
        ]);

        // Build dog names string
        const dogNames = data.dog_id_2
            ? `${dogMap.get(data.dog_id_1)} & ${dogMap.get(data.dog_id_2)}`
            : dogMap.get(data.dog_id_1) || "dogs";

        // Update Google Calendar event
        const serviceDisplayName = getServiceDisplayName(booking.service_type);

        if (booking.google_event_id) {
            try {
                await calendar.events.patch({
                    calendarId: getCalendarId(),
                    eventId: booking.google_event_id,
                    requestBody: {
                        summary: `${serviceDisplayName} - ${dogNames} (${booking.owner_name})`,
                        description: `
Customer: ${booking.owner_name}
Phone: ${booking.phone}
Address: ${booking.address}
Dogs: ${dogNames}
Service: ${serviceDisplayName}
${newPrice ? `Price: £${parseFloat(newPrice).toFixed(2)}` : ''}

** DOGS MODIFIED **
                        `.trim(),
                    },
                });
                console.log("Google Calendar event updated:", booking.google_event_id);
            } catch (calendarError) {
                console.error("Failed to update calendar event:", calendarError);
                // Don't fail the whole operation if calendar update fails
            }
        }

        // Send confirmation email
        const formattedDate = format(new TZDate(new Date(booking.start_time), "Europe/London"), "EEEE, MMMM d, yyyy");
        const formattedTime = format(new TZDate(new Date(booking.start_time), "Europe/London"), "h:mm a");

        try {
            const emailSubject = `Booking Updated - ${serviceDisplayName}`;
            const emailContent = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #059669;">Booking Updated</h2>

                    <p>Dear ${booking.owner_name},</p>

                    <p>Your booking has been successfully updated:</p>

                    <div style="background: #f3f4f6; padding: 20px; border-radius: 8px; margin: 20px 0;">
                        <h3 style="margin-top: 0; color: #374151;">Updated Booking Details</h3>
                        <p><strong>Service:</strong> ${serviceDisplayName}</p>
                        <p><strong>Date:</strong> ${formattedDate}</p>
                        <p><strong>Time:</strong> ${formattedTime}</p>
                        <p><strong>Dogs:</strong> ${dogNames}</p>
                        ${newPrice ? `<p><strong>Price:</strong> £${parseFloat(newPrice).toFixed(2)}</p>` : ''}
                    </div>

                    <p>If you need to make any further changes, please contact us or use your dashboard.</p>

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
            console.log(`Booking update confirmation email sent for booking ${booking.id}`);
        } catch (emailError) {
            console.error(`Failed to send update email for booking ${booking.id}:`, emailError);
            // Don't fail the operation if email fails
        }

        // Send Telegram notification
        try {
            const telegramMessage = `
🐕 **BOOKING MODIFIED - Dogs Changed**

**Customer:** ${booking.owner_name}
**Phone:** ${booking.phone}
**Service:** ${serviceDisplayName}

**Date:** ${formattedDate}
**Time:** ${formattedTime}

**Dogs:** ${dogNames}
${newPrice ? `**Price:** £${parseFloat(newPrice).toFixed(2)}` : ''}

**Address:** ${booking.address}
            `.trim();

            await sendTelegramNotification(telegramMessage);
        } catch (telegramError) {
            console.error("Failed to send Telegram notification:", telegramError);
            // Don't fail the operation if Telegram fails
        }

        await client.query("COMMIT");

        return NextResponse.json({
            success: true,
            message: "Booking dogs updated successfully",
            booking_id: data.booking_id,
            dog_id_1: data.dog_id_1,
            dog_id_2: data.dog_id_2 || null,
            new_price: newPrice
        });

    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Modify booking dogs error:", error);
        return NextResponse.json(
            { error: "Failed to modify booking. Please try again." },
            { status: 500 }
        );
    } finally {
        client.release();
    }
}
