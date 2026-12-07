import { NextResponse, type NextRequest } from "next/server";
import { sendTelegramNotification } from "@/lib/telegram";
import { isAuthenticated, unauthorizedResponse } from "@/lib/auth";
import { getPool } from '@/lib/database';
import { setBookingActor, adminActor } from '@/lib/bookingHistory';

// Database Connection
const pool = getPool();

interface MarkPaidRequest {
    booking_ids: number[];
}

export async function POST(request: NextRequest) {
    if (!isAuthenticated(request)) {
        return unauthorizedResponse();
    }

    try {
        const data: MarkPaidRequest = await request.json();

        if (!data.booking_ids || !Array.isArray(data.booking_ids) || data.booking_ids.length === 0) {
            return NextResponse.json(
                { error: "booking_ids array is required" },
                { status: 400 }
            );
        }

        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            await setBookingActor(client, adminActor(request));

            // First, validate that all bookings exist and are in 'completed' status
            const validateQuery = `
                SELECT
                    b.id,
                    b.status,
                    b.service_type,
                    b.price_pounds,
                    b.start_time,
                    b.owner_id,
                    o.owner_name,
                    COALESCE(d1.dog_name, '') as dog_name_1,
                    COALESCE(d2.dog_name, '') as dog_name_2,
                    COALESCE(d1.image_filename, '') as dog_image_1,
                    COALESCE(d2.image_filename, '') as dog_image_2
                FROM hunters_hounds.bookings b
                JOIN hunters_hounds.owners o ON b.owner_id = o.id
                LEFT JOIN hunters_hounds.dogs d1 ON b.dog_id_1 = d1.id
                LEFT JOIN hunters_hounds.dogs d2 ON b.dog_id_2 = d2.id
                WHERE b.id = ANY($1);
            `;

            const validateResult = await client.query(validateQuery, [data.booking_ids]);

            if (validateResult.rows.length !== data.booking_ids.length) {
                await client.query('ROLLBACK');
                return NextResponse.json(
                    { error: "One or more booking IDs not found" },
                    { status: 404 }
                );
            }

            // Check if all bookings are in 'completed' status
            // A cancelled booking carrying a late-cancellation fee is also collectable.
            const payableStatuses = ['completed', 'cancelled'];
            const invalidBookings = validateResult.rows.filter(booking => !payableStatuses.includes(booking.status));
            if (invalidBookings.length > 0) {
                await client.query('ROLLBACK');
                return NextResponse.json(
                    { error: `Cannot mark as paid. Some bookings are not in a payable status: ${invalidBookings.map(b => `#${b.id} (${b.status})`).join(', ')}` },
                    { status: 400 }
                );
            }

            // Update bookings to 'completed & paid'
            const updateQuery = `
                UPDATE hunters_hounds.bookings
                SET status = CASE WHEN status = 'cancelled' THEN 'cancelled & paid' ELSE 'completed & paid' END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ANY($1) AND status IN ('completed', 'cancelled')
                RETURNING id;
            `;

            const updateResult = await client.query(updateQuery, [data.booking_ids]);
            const updatedCount = updateResult.rows.length;

            if (updatedCount === 0) {
                await client.query('ROLLBACK');
                return NextResponse.json(
                    { error: "No bookings were updated. They may already be paid or in incorrect status." },
                    { status: 400 }
                );
            }

            await client.query('COMMIT');

            // Send Telegram notification
            try {
                const bookingDetails = validateResult.rows.map(booking => {
                    const dogNames = [booking.dog_name_1, booking.dog_name_2].filter(n => n).join(', ');
                    const price = booking.price_pounds ? `£${parseFloat(booking.price_pounds).toFixed(2)}` : 'FREE';
                    return `#${booking.id}: ${booking.owner_name} - ${booking.service_type} (${dogNames}) - ${price}`;
                }).join('\n');

                const telegramMessage = `
💰 <b>PAYMENTS RECEIVED</b> 💰

<b>Marked as Paid:</b> ${updatedCount} booking(s)

${bookingDetails}

<i>Status updated to 'completed & paid'</i>
                `.trim();

                await sendTelegramNotification(telegramMessage);
            } catch (telegramError) {
                console.error("Failed to send Telegram notification:", telegramError);
                // Don't fail the operation if Telegram fails
            }

            return NextResponse.json({
                success: true,
                updated_count: updatedCount,
                message: `${updatedCount} booking(s) marked as paid`
            });

        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }

    } catch (error) {
        console.error("Mark paid error:", error);
        return NextResponse.json(
            { error: "Failed to mark bookings as paid. Please try again." },
            { status: 500 }
        );
    }
}