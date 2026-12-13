// Enhanced booking API route with duration-based pricing for solo walks and secondary address support
// This is the updated /app/api/dog-walking/book/route.ts

import { NextResponse, type NextRequest } from "next/server";
import { format, differenceInDays, differenceInHours, isSameDay, startOfDay, endOfDay } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { sendEmail } from "@/lib/emailService";
import { getServicePrice, getSoloWalkPrice, getQuickWalkPrice } from '@/lib/pricing';
import { sendBookingEmail } from "@/lib/emailService";
import { formatDurationForEmail } from "@/lib/emailTemplates";
import { normalizeServiceType, getServiceDisplayName } from "@/lib/serviceTypes";
import { generateCalendarEvent, type CalendarEventData } from "@/lib/calendarEvents";
import { getPool } from '@/lib/database';
import { getCalendar, getCalendarId } from '@/lib/googleCalendar';
import { getWalkLimitForDate } from '@/lib/walkLimit';
import { requireOwner } from '@/lib/customerAuth';
import { setBookingActor, clientActor } from '@/lib/bookingHistory';
import { getWalkFreeRanges, slotIsFree, lockBookingDays, londonDay } from '@/lib/walkAvailability';

// --- Database Connection ---
const pool = getPool();

// --- Google Calendar ---
const calendar = getCalendar();

export async function POST(request: NextRequest) {
    // Was unauthenticated with ownerId taken from the body, so anyone could create
    // bookings on any client's account — and trigger the confirmation emails and
    // Telegram notifications that go with them. Admin-created bookings use
    // admin/create-booking, so a customer session is the right requirement here.
    const auth = requireOwner(request);
    if ('response' in auth) return auth.response;

    try {
        const body = await request.json();
        // The session decides the owner; any ownerId in the body is ignored.
        body.ownerId = auth.ownerId;
        const {
            ownerId,
            dog_id_1,
            dog_id_2,
            service_type,
            start_time,
            end_time,
            duration_minutes,
            owner_name,
            phone,
            email,
            address,
            dog_name_1,
            dog_name_2,
            secondary_address_id // NEW: Secondary address selection
        } = body;

        // Normalize service type for consistent storage
        const normalizedServiceType = normalizeServiceType(service_type);

        // The dogs must be this client's own. The ids came from the request
        // and were stored as given.
        const requestedDogIds = [dog_id_1, dog_id_2].filter((id) => id !== null && id !== undefined && id !== '').map(Number);
        if (requestedDogIds.length === 0 || requestedDogIds.some((id) => !Number.isInteger(id))) {
            return NextResponse.json({ error: "Please choose a dog for this booking" }, { status: 400 });
        }
        const ownedDogs = await pool.query(
            `SELECT id FROM hunters_hounds.dogs WHERE id = ANY($1::int[]) AND owner_id = $2`,
            [requestedDogIds, ownerId]
        );
        if (ownedDogs.rows.length !== new Set(requestedDogIds).size) {
            return NextResponse.json({ error: "Selected dog(s) do not belong to your account" }, { status: 400 });
        }

        // A walk has one of the lengths on the rate card. Any other length had
        // no price, and a booking with no price was stored as free (£0).
        if (!end_time) {
            const allowedMinutes: Record<string, number[]> = { solo: [60, 120], quick: [30], meetgreet: [30] };
            const allowed = allowedMinutes[normalizedServiceType];
            if (allowed && !allowed.includes(Number(duration_minutes))) {
                return NextResponse.json({ error: "That walk length is not available. Please choose again." }, { status: 400 });
            }
        }
        console.log(`[Booking] Service type: "${service_type}" -> normalized: "${normalizedServiceType}"`);

        // Walk limit check during multi-day sitting
        if (normalizedServiceType === 'solo' || normalizedServiceType === 'quick') {
            const bookingDate = new Date(start_time).toISOString().split('T')[0];
            const limitResult = await getWalkLimitForDate(pool, bookingDate);
            if (limitResult.limitReached) {
                console.log(`[Booking] Walk limit reached on ${bookingDate}: ${limitResult.currentWalkCount}/${limitResult.walkLimit}`);
                return NextResponse.json(
                    { error: `Walk limit reached for this date (${limitResult.currentWalkCount}/${limitResult.walkLimit} during active sitting). Contact admin for override.` },
                    { status: 409 }
                );
            }
        }

        // Meet & Greet is a one-off introduction for new clients. Block a second one
        // regardless of whether the client registered before or during booking.
        // Cancelled ones don't count, so a cancelled intro can be rebooked.
        if (normalizedServiceType === 'meetgreet' && ownerId) {
            const existingMeetGreet = await pool.query(
                `SELECT id, start_time FROM hunters_hounds.bookings
                 WHERE owner_id = $1
                   AND service_type = 'meetgreet'
                   AND status <> 'cancelled'
                 LIMIT 1`,
                [ownerId]
            );
            if (existingMeetGreet.rows.length > 0) {
                console.log(`[Booking] Duplicate meet & greet blocked for owner ${ownerId} (existing booking #${existingMeetGreet.rows[0].id})`);
                return NextResponse.json(
                    { error: "A meet & greet has already been booked for this account. Please choose a walk service, or get in touch if you need another introduction." },
                    { status: 409 }
                );
            }
        }

        // Log secondary address selection
        if (secondary_address_id) {
            console.log(`[Booking] Using secondary address ID: ${secondary_address_id}`);
        } else {
            console.log(`[Booking] Using primary address`);
        }

        // Determine booking type based on actual date comparison (FIXED)
        let booking_type: string;
        if (end_time && duration_minutes) {
            // Has both end_time AND duration_minutes (shouldn't happen, but handle it)
            booking_type = 'single';
        } else if (end_time && !duration_minutes) {
            // Has end_time but no duration_minutes - check if same day
            const startDate = new Date(start_time);
            const endDate = new Date(end_time);
            booking_type = isSameDay(startDate, endDate) ? 'single_day_sitting' : 'multi_day';
        } else {
            // Has duration_minutes or neither (standard walk booking)
            booking_type = 'single';
        }

        // Validate multi-day booking logic
        if (service_type === 'Dog Sitting' && booking_type !== 'multi_day') {
            if (booking_type === 'single') {
                // No action, rely on duration_minutes for single day walk logic below
            } else {
                return NextResponse.json(
                    { error: "Dog Sitting must be booked with an end time (multi-day flow)" },
                    { status: 400 }
                );
            }
        }

        if (booking_type === 'multi_day' && service_type !== 'Dog Sitting') {
            if (service_type.toLowerCase().includes('walk') || service_type.toLowerCase().includes('greet')) {
                return NextResponse.json(
                    { error: `Multi-day bookings are only available for Dog Sitting. Service received: ${service_type}` },
                    { status: 400 }
                );
            }
        }

        // Server-side guard: reject if a holiday/personal all-day calendar block covers any part of the booking
        {
            const blockCheckStart = startOfDay(new Date(start_time));
            const blockCheckEnd = endOfDay(end_time ? new Date(end_time) : new Date(start_time));
            const blockCheckRes = await calendar.events.list({
                calendarId: getCalendarId(),
                timeMin: blockCheckStart.toISOString(),
                timeMax: blockCheckEnd.toISOString(),
                singleEvents: true,
            });
            // Use the booking date in London time (YYYY-MM-DD) for comparison
            const bookingDateStr = new TZDate(new Date(start_time), "Europe/London").toISOString().slice(0, 10);
            const hasHolidayBlock = (blockCheckRes.data.items || []).some(event => {
                if (!event.start?.date || !event.end?.date) return false;
                // Compare date strings directly — avoids BST/UTC overlap false positives
                // Google all-day events use exclusive end date, so event covers [start.date, end.date)
                if (event.start.date > bookingDateStr) return false;   // starts after booking date
                if (event.end.date <= bookingDateStr) return false;    // ends on or before booking date
                const summary = event.summary || '';
                const description = event.description || '';
                if (summary.includes('Multi-Day Dog Sitting')) return false;
                if (summary.includes('Dog Sitting')) return false;
                if (description.includes('Multi-day booking')) return false;
                if (description.includes('Booking Type: Multi-Day')) return false;
                return true;
            });
            if (hasHolidayBlock) {
                return NextResponse.json(
                    { error: "This date is not available for bookings" },
                    { status: 409 }
                );
            }
        }

        // Validate: Single-day sitting overlapping walks must be 6+ hours
        // (Backup validation - frontend should prevent invalid selections)
        if (booking_type === 'single_day_sitting' && end_time) {
            const sittingDuration = differenceInHours(new Date(end_time), new Date(start_time));

            if (sittingDuration < 6) {
                // Check if there are walks on this day via Google Calendar
                // Use TZDate for consistent London timezone handling
                const startDateObj = new Date(start_time);
                const dayStart = new TZDate(
                    startDateObj.getFullYear(),
                    startDateObj.getMonth(),
                    startDateObj.getDate(),
                    0, 0, 0,
                    "Europe/London"
                );
                const dayEnd = new TZDate(
                    startDateObj.getFullYear(),
                    startDateObj.getMonth(),
                    startDateObj.getDate(),
                    23, 59, 59,
                    "Europe/London"
                );

                const calendarEvents = await calendar.events.list({
                    calendarId: getCalendarId(),
                    timeMin: dayStart.toISOString(),
                    timeMax: dayEnd.toISOString(),
                    singleEvents: true,
                });

                const hasWalks = (calendarEvents.data.items || []).some(event => {
                    const summary = (event.summary || '').toLowerCase();
                    return summary.includes('walk') || summary.includes('meet');
                });

                if (hasWalks) {
                    return NextResponse.json(
                        { error: "Single-day sitting must be at least 6 hours when walks are booked on the same day" },
                        { status: 400 }
                    );
                }
            }
        }

        // Generate cancellation token
        const cancellation_token = crypto.randomUUID();

        // --- Calculate Price Based on Service Type (UPDATED for Duration-Based Pricing) ---
        let finalPrice: number | null = null;

        const isSoloWalk = service_type.toLowerCase().includes('solo walk');
        const isQuickWalk = service_type.toLowerCase().includes('quick walk');
        const dogCount = dog_id_2 ? 2 : 1;

        // Priced on the date of the walk, so a booking made before a price
        // change for a date after it carries the new price.
        const priceDate = new Date(start_time);

        if (isSoloWalk && duration_minutes) {
            finalPrice = getSoloWalkPrice(duration_minutes, dogCount, priceDate);
            console.log(`Solo Walk Duration Pricing: ${duration_minutes}min, ${dogCount} dogs -> £${finalPrice}`);
        } else if (isQuickWalk) {
            finalPrice = getQuickWalkPrice(dogCount, priceDate);
            console.log(`Quick Walk Pricing: ${dogCount} dogs -> £${finalPrice}`);
        } else {
            const serviceTypeMap: Record<string, string> = {
                'Meet & Greet - for new clients': 'meetgreet',
                'Solo Walk (60 min)': 'solo',
                'Dog Sitting (Variable)': 'sitting'
            };
            const pricingServiceId = serviceTypeMap[service_type];
            if (pricingServiceId) {
                finalPrice = getServicePrice(pricingServiceId, priceDate);
            }
        }

        console.log(`Service: ${service_type} -> Final Price: £${finalPrice}`);

        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            await setBookingActor(client, clientActor(request));

            // Is the slot still free? The calendar the client chose from may be
            // minutes or hours old. Sittings are arranged by hand and skip this.
            if (booking_type === 'single' && duration_minutes) {
                const slotStart = new Date(start_time);
                const slotEnd = new Date(slotStart.getTime() + duration_minutes * 60 * 1000);
                const slotDay = londonDay(slotStart);
                await lockBookingDays(client, [slotDay]);
                const freeRanges = await getWalkFreeRanges(slotDay);
                if (!slotIsFree(freeRanges, slotStart, slotEnd)) {
                    await client.query('ROLLBACK');
                    console.log(`[Booking] Slot no longer free: ${start_time} (${duration_minutes} min), owner ${ownerId}`);
                    return NextResponse.json(
                        { error: "Sorry, that time has just been taken. Please go back and pick another time." },
                        { status: 409 }
                    );
                }
            }

            // --- NEW: Validate secondary address if provided ---
            if (secondary_address_id) {
                const addressCheck = await client.query(
                    `SELECT id, address_label, is_active FROM hunters_hounds.secondary_addresses 
                     WHERE id = $1 AND owner_id = $2`,
                    [secondary_address_id, ownerId]
                );

                if (addressCheck.rows.length === 0) {
                    await client.query('ROLLBACK');
                    return NextResponse.json(
                        { error: "Selected address not found or doesn't belong to this customer" },
                        { status: 400 }
                    );
                }

                if (!addressCheck.rows[0].is_active) {
                    await client.query('ROLLBACK');
                    return NextResponse.json(
                        { error: "Selected address is inactive. Please choose a different address." },
                        { status: 400 }
                    );
                }

                console.log(`[Booking] Validated secondary address: ${addressCheck.rows[0].address_label}`);
            }

            // --- 1. Insert Booking Record (UPDATED with secondary_address_id) ---
            const insertBookingQuery = `
                INSERT INTO hunters_hounds.bookings 
                (owner_id, dog_id_1, dog_id_2, service_type, start_time, end_time, duration_minutes, 
                 price_pounds, booking_type, cancellation_token, secondary_address_id, status) 
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'confirmed') 
                RETURNING id
            `;

            // Calculate end_time for single bookings
            let calculatedEndTime;
            if (booking_type === 'single' && duration_minutes) {
                // Calculate end_time = start_time + duration_minutes
                const startDateTime = new Date(start_time);
                const endDateTime = new Date(startDateTime.getTime() + (duration_minutes * 60 * 1000));
                calculatedEndTime = endDateTime.toISOString();
            } else {
                // Multi-day booking uses the provided end_time
                calculatedEndTime = end_time;
            }

            const bookingValues = [
                ownerId,
                dog_id_1,
                dog_id_2 || null,
                normalizedServiceType,
                start_time,
                calculatedEndTime,
                booking_type === 'single' ? duration_minutes : null,
                finalPrice, // ✅ Now includes duration-based pricing for solo walks
                booking_type,
                cancellation_token,
                secondary_address_id || null // NEW: Store secondary address selection
            ];

            const bookingResult = await client.query(insertBookingQuery, bookingValues);
            const bookingId = bookingResult.rows[0].id;

            console.log(`[Booking] Created booking ${bookingId} with ${secondary_address_id ? 'secondary' : 'primary'} address`);

            // --- 2. Create Google Calendar Event ---
            const dogNames = dog_name_2 ? `${dog_name_1} & ${dog_name_2}` : dog_name_1;

            // NEW: Get address info for calendar event
            let eventAddress = address; // Default to primary address
            let addressLabel = "Primary Address";

            if (secondary_address_id) {
                const addressInfo = await client.query(
                    `SELECT address, address_label FROM hunters_hounds.secondary_addresses WHERE id = $1`,
                    [secondary_address_id]
                );

                if (addressInfo.rows.length > 0) {
                    eventAddress = addressInfo.rows[0].address;
                    addressLabel = addressInfo.rows[0].address_label;
                }
            }

            // Calculate duration for calendar event
            let calculatedDurationMinutes = duration_minutes;
            let calculatedDurationDays: number | undefined;
            let calendarBookingType: 'single' | 'multi_day' = 'single';

            if (booking_type === 'multi_day') {
                calculatedDurationDays = differenceInDays(new Date(end_time), new Date(start_time)) + 1;
                calendarBookingType = 'multi_day';
            } else if (booking_type === 'single_day_sitting') {
                // Single-day sitting: calculate minutes from hours
                const numHours = differenceInHours(new Date(end_time), new Date(start_time));
                calculatedDurationMinutes = numHours * 60;
                calendarBookingType = 'single';
            }

            // Calculate end time
            const endDateTime = (booking_type === 'multi_day' || booking_type === 'single_day_sitting')
                ? new Date(end_time)
                : new Date(new Date(start_time).getTime() + (duration_minutes || 0) * 60000);

            // Generate standardized calendar event using shared utility
            const calendarEventData: CalendarEventData = {
                service_type,
                dogNames,
                ownerName: owner_name,
                phone,
                email,
                address: eventAddress,
                addressLabel,
                duration_minutes: calculatedDurationMinutes,
                duration_days: calculatedDurationDays,
                booking_type: calendarBookingType,
                start_time: new Date(start_time),
                end_time: endDateTime,
                price: finalPrice !== null ? finalPrice : undefined,
                status: 'confirmed',
            };

            const event = generateCalendarEvent(calendarEventData, new Date(start_time), endDateTime);

            const calendarResponse = await calendar.events.insert({
                calendarId: getCalendarId(),
                requestBody: event,
            });

            const googleEventId = calendarResponse.data.id;

            // Update booking with Google Event ID
            await client.query(
                `UPDATE hunters_hounds.bookings SET google_event_id = $1 WHERE id = $2`,
                [googleEventId, bookingId]
            );

            // --- 3. Send Confirmation Email (ENHANCED with Address Info) ---
            const cancellationLink = `https://hunters-hounds.com/dog-walking/cancel?token=${cancellation_token}`;
            const dashboardLink = `https://hunters-hounds.com/my-account`;

            let emailSubject, emailContent;

            if (booking_type === 'multi_day') {
                const numDays = differenceInDays(new Date(end_time), new Date(start_time)) + 1;
                emailSubject = `Hunter's Hounds Multi-Day Dog Sitting Confirmed: ${numDays} days`;
                emailContent = `
                    <h1>Multi-Day Dog Sitting Confirmed!</h1>
                    <p>Hi ${owner_name},</p>
                    <p>Your <strong>${numDays}-day dog sitting booking</strong> is confirmed!</p>
                    <p><strong>Start:</strong> ${format(new TZDate(new Date(start_time), "Europe/London"), "EEEE, MMMM d 'at' HH:mm")}</p>
                    <p><strong>End:</strong> ${format(new TZDate(new Date(end_time), "Europe/London"), "EEEE, MMMM d 'at' HH:mm")}</p>
                    <p><strong>Dog(s):</strong> ${dogNames}</p>
                    <p><strong>Duration:</strong> ${numDays} days</p>
                    <p><strong>Location:</strong> ${addressLabel}</p>
                    <p><strong>Address:</strong> ${eventAddress}</p>
                    <br>
                    <p>This is a multi-day booking where I'll be providing continuous care for your dog(s). We'll discuss the specific arrangements and pricing (POA) before the start date.</p>
                    <br>
                    <p>Please save this confirmation email for your records. I'll be in touch closer to the start date to coordinate details.</p>
                    <br>
                    
                    <p><strong>Manage Your Booking:</strong></p>
                    <a href="${dashboardLink}" style="
                        display: inline-block;
                        padding: 10px 20px;
                        font-weight: bold;
                        color: white;
                        background-color: #3b82f6;
                        border-radius: 4px;
                        text-decoration: none;
                        margin-right: 10px;
                        margin-bottom: 10px;">
                        View Dashboard
                    </a>
                    
                    <p>If you need to cancel this appointment, please click the button below:</p>
                    <a href="${cancellationLink}" style="
                        display: inline-block;
                        padding: 10px 20px;
                        font-weight: bold;
                        color: white;
                        background-color: #ef4444;
                        border-radius: 4px;
                        text-decoration: none;">
                        Cancel Booking
                    </a>
                    <br><br>
                    <p><strong>Cancellation Policy:</strong> Walks and day visits can be cancelled at any time, even on the same day, with no fee. <strong>Multi-day sittings longer than 2 days require 7 days' notice</strong> — cancelled inside that window, a 50% fee applies.</p>
                    <p>Thank you!</p>
                `;
            } else if (booking_type === 'single_day_sitting') {
                // NEW: Same-day dog sitting (like 10:30-19:30)
                const numHours = differenceInHours(new Date(end_time), new Date(start_time));
                const displayDate = format(new TZDate(new Date(start_time), "Europe/London"), "EEEE, dd MMMM");
                const startTimeOnly = format(new TZDate(new Date(start_time), "Europe/London"), "HH:mm");
                const endTimeOnly = format(new TZDate(new Date(end_time), "Europe/London"), "HH:mm");

                emailSubject = `Hunter's Hounds ${numHours} Hour Dog Sitting Confirmed`;
                emailContent = `
                    <h1>${numHours} Hour Dog Sitting Confirmed!</h1>
                    <p>Hi ${owner_name},</p>
                    <p>Your <strong>${numHours}-hour dog sitting booking</strong> is confirmed!</p>
                    <p><strong>Date:</strong> ${displayDate}</p>
                    <p><strong>Time:</strong> ${startTimeOnly} - ${endTimeOnly}</p>
                    <p><strong>Dog(s):</strong> ${dogNames}</p>
                    <p><strong>Duration:</strong> ${numHours} hours</p>
                    <p><strong>Location:</strong> ${addressLabel}</p>
                    <p><strong>Address:</strong> ${eventAddress}</p>
                    <br>
                    <p>I'll be providing dedicated care for your dog(s) during this ${numHours}-hour session. We'll discuss the specific arrangements and pricing (POA) before the scheduled time.</p>
                    <br>
                    <p>Please save this confirmation email for your records. I'll be in touch if I need any additional details.</p>
                    <br>
                    
                    <p><strong>Manage Your Booking:</strong></p>
                    <a href="${dashboardLink}" style="
                        display: inline-block;
                        padding: 10px 20px;
                        font-weight: bold;
                        color: white;
                        background-color: #3b82f6;
                        border-radius: 4px;
                        text-decoration: none;
                        margin-right: 10px;
                        margin-bottom: 10px;">
                        View Dashboard
                    </a>
                    
                    <p>If you need to cancel this appointment, please click the button below:</p>
                    <a href="${cancellationLink}" style="
                        display: inline-block;
                        padding: 10px 20px;
                        font-weight: bold;
                        color: white;
                        background-color: #ef4444;
                        border-radius: 4px;
                        text-decoration: none;">
                        Cancel Booking
                    </a>
                    <br><br>
                    <p><strong>Cancellation Policy:</strong> Walks and day visits can be cancelled at any time, even on the same day, with no fee. <strong>Multi-day sittings longer than 2 days require 7 days' notice</strong> — cancelled inside that window, a 50% fee applies.</p>
                    <p>Thank you!</p>
                `;
            } else {
                // Standard walk bookings
                const displayDate = format(new TZDate(new Date(start_time), "Europe/London"), "EEEE, dd MMMM 'at' HH:mm");
                emailSubject = `Hunter's Hounds Booking Confirmation: ${displayDate}`;

                // Include pricing in email for confirmed bookings
                const priceDisplay = finalPrice ? `<p><strong>Total Price:</strong> £${finalPrice.toFixed(2)}</p>` : '';

                emailContent = `
                    <h1>Booking Confirmed!</h1>
                    <p>Hi ${owner_name},</p>
                    <p>Your booking for a <strong>${service_type}</strong> is confirmed!</p>
                    <p><strong>Date & Time:</strong> ${displayDate}</p>
                    <p><strong>Dog(s):</strong> ${dogNames}</p>
                    <p><strong>Duration:</strong> ${formatDurationForEmail(duration_minutes)}</p>
                    <p><strong>Location:</strong> ${addressLabel}</p>
                    <p><strong>Address:</strong> ${eventAddress}</p>
                    ${priceDisplay}
                    <p>Please save this confirmation email for your records. We'll see you at the scheduled time!</p>
                    <br>
                    
                    <p><strong>Manage Your Booking:</strong></p>
                    <a href="${dashboardLink}" style="
                        display: inline-block;
                        padding: 10px 20px;
                        font-weight: bold;
                        color: white;
                        background-color: #3b82f6;
                        border-radius: 4px;
                        text-decoration: none;
                        margin-right: 10px;
                        margin-bottom: 10px;">
                        View Dashboard
                    </a>
                    
                    <p>If you need to cancel this appointment, please click the button below:</p>
                    <a href="${cancellationLink}" style="
                        display: inline-block;
                        padding: 10px 20px;
                        font-weight: bold;
                        color: white;
                        background-color: #ef4444;
                        border-radius: 4px;
                        text-decoration: none;">
                        Cancel Booking
                    </a>
                    <br><br>
                    <p><strong>Cancellation Policy:</strong> Walks and day visits can be cancelled at any time, even on the same day, with no fee. <strong>Multi-day sittings longer than 2 days require 7 days' notice</strong> — cancelled inside that window, a 50% fee applies.</p>
                    <p>Thank you!</p>
                `;
            }

            // --- 4. Send Telegram Notification (ENHANCED with proper booking types) ---
            let telegramMessage;

            if (booking_type === 'multi_day') {
                const numDays = differenceInDays(new Date(end_time), new Date(start_time)) + 1;
                telegramMessage = `
🐕 NEW MULTI-DAY DOG SITTING BOOKING (#${bookingId})

📅 ${numDays} days: ${format(new TZDate(new Date(start_time), "Europe/London"), "MMM d HH:mm")} → ${format(new TZDate(new Date(end_time), "Europe/London"), "MMM d HH:mm")}
👤 ${owner_name} (${phone})
🐾 ${dogNames}
📍 ${addressLabel}: ${eventAddress}
📧 ${email}
                `;
            } else if (booking_type === 'single_day_sitting') {
                // NEW: Same-day dog sitting notification
                const numHours = differenceInHours(new Date(end_time), new Date(start_time));
                telegramMessage = `
🐕 NEW ${numHours}H DOG SITTING BOOKING (#${bookingId})

📅 ${format(new TZDate(new Date(start_time), "Europe/London"), "EEE, MMM d")} ${format(new TZDate(new Date(start_time), "Europe/London"), "HH:mm")} → ${format(new TZDate(new Date(end_time), "Europe/London"), "HH:mm")}
👤 ${owner_name} (${phone})
🐾 ${dogNames}
⏱️ ${numHours} hours
📍 ${addressLabel}: ${eventAddress}
📧 ${email}
                `;
            } else {
                // Standard walk bookings
                const priceInfo = finalPrice ? `💰 £${finalPrice.toFixed(2)}` : '';
                telegramMessage = `
🐕 NEW BOOKING: ${service_type.toUpperCase()} (#${bookingId})

📅 ${format(new TZDate(new Date(start_time), "Europe/London"), "EEE, MMM d 'at' HH:mm")}
👤 ${owner_name} (${phone})
🐾 ${dogNames}
⏱️ ${duration_minutes} minutes
${priceInfo}
📍 ${addressLabel}: ${eventAddress}
📧 ${email}
                `;
            }

            if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
                await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chat_id: process.env.TELEGRAM_CHAT_ID,
                        text: telegramMessage,
                        parse_mode: 'HTML'
                    })
                });
            }

            await client.query('COMMIT');

            // --- 5. Send Confirmation Email Using New Email Service (MOVED AFTER COMMIT) ---
            try {
                await sendBookingEmail(bookingId, emailSubject, emailContent);
                console.log(`Confirmation emails sent to all recipients for booking ${bookingId}`);
            } catch (emailError) {
                console.error("Failed to send confirmation email:", emailError);
                // Don't fail the booking if email fails - booking is already committed
            }

            return NextResponse.json({
                success: true,
                booking_id: bookingId,
                google_event_id: googleEventId,
                cancellation_token: cancellation_token,
                booking_type: booking_type,
                price: finalPrice, // NEW: Return calculated price
                secondary_address_used: !!secondary_address_id, // NEW: Indicate if secondary address was used
                address_label: secondary_address_id ? addressLabel : "Primary Address", // NEW: Return address label
                message: booking_type === 'multi_day'
                    ? "Multi-day dog sitting booking confirmed!"
                    : booking_type === 'single_day_sitting'
                        ? "Same-day dog sitting booking confirmed!"
                        : "Single-day booking confirmed!"
            });

        } catch (error) {
            await client.query('ROLLBACK');

            // Log the error detail for debugging
            console.error("Error creating booking:", error);

            return NextResponse.json(
                { error: "Error creating booking. Please check console for details." },
                { status: 500 }
            );
        } finally {
            client.release();
        }

    } catch (error) {
        console.error("Error parsing request body or general server failure:", error);
        return NextResponse.json(
            { error: "Failed to process request" },
            { status: 400 }
        );
    }
}