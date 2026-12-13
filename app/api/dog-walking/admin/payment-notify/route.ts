import { NextResponse, type NextRequest } from "next/server";
import { getPool } from '@/lib/database';
import { markBookingsPaid, systemActor } from '@/lib/bookingHistory';
import { matchPaymentToOwner, possibleMatchMessage, type MatchedBooking } from '@/lib/paymentMatcher';
import { sendTelegramNotification } from '@/lib/telegram';
import { format } from 'date-fns';
import { createHash, timingSafeEqual } from 'crypto';
import { TZDate } from "@date-fns/tz";
import { getServiceDisplayName } from '@/lib/serviceTypes';

const pool = getPool();

const DUPLICATE_WINDOW_MINUTES = 10;

/**
 * Record this notification and say whether the same one (same title and text)
 * already arrived in the last few minutes. See sql/create_payment_notifications.sql.
 * A failure here must never stop a payment being processed: it is logged and
 * the notification is treated as new.
 */
async function alreadyHandled(rawTitle: string, rawText: string, senderName: string, amountPounds: number): Promise<boolean> {
    const fingerprint = createHash('sha256').update(`${rawTitle}\n${rawText}`).digest('hex');
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Two copies arriving in the same instant are taken one after the other.
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('hh-payment:' || $1))`, [fingerprint]);
        const prior = await client.query(
            `SELECT 1 FROM hunters_hounds.payment_notifications
              WHERE fingerprint = $1 AND received_at > now() - make_interval(mins => $2) LIMIT 1`,
            [fingerprint, DUPLICATE_WINDOW_MINUTES]
        );
        await client.query(
            `INSERT INTO hunters_hounds.payment_notifications (fingerprint, sender_name, amount_pounds)
             VALUES ($1, $2, $3)`,
            [fingerprint, senderName.slice(0, 200), amountPounds]
        );
        await client.query(`DELETE FROM hunters_hounds.payment_notifications WHERE received_at < now() - interval '90 days'`);
        await client.query('COMMIT');
        return prior.rows.length > 0;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        console.error('[payment-notify] duplicate check failed, treating as new:', (err as Error).message);
        return false;
    } finally {
        client.release();
    }
}

/** Compare two secrets without leaking, through timing, how much of a guess was right. */
function safeEqual(a: string, b: string): boolean {
    const x = createHash('sha256').update(a).digest();
    const y = createHash('sha256').update(b).digest();
    return timingSafeEqual(x, y);
}

/** The notification's title and text, from valid JSON or from the phone's template with awkward characters in it. */
function readNotification(raw: string): PaymentNotifyRequest | null {
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed as PaymentNotifyRequest;
    } catch {
        // fall through to the forgiving reading
    }
    const field = (name: string): string | undefined => {
        // Everything between "name":" and the quote that closes the value: the
        // one followed by a comma and the next key, or by the closing brace.
        const m = raw.match(new RegExp(`"${name}"\\s*:\\s*"([\\s\\S]*?)"\\s*(?:,\\s*"raw_(?:title|text)"\\s*:|\\}\\s*$)`));
        return m ? m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"') : undefined;
    };
    const raw_title = field('raw_title');
    const raw_text = field('raw_text');
    if (raw_title === undefined && raw_text === undefined) return null;
    return { raw_title: raw_title ?? '', raw_text: raw_text ?? '' };
}

interface PaymentNotifyRequest {
    raw_title?: string;
    raw_text?: string;
}

export async function POST(request: NextRequest) {
    // Bearer token auth — called by Tasker on the phone, not a browser
    // Also accepts ?secret= query param since Tasker cannot send custom Authorization headers
    // The secret is accepted in the Authorization header ("Bearer <secret>") or,
    // for now, as ?secret= in the address. PAYMENT_CHECK_SECRET_NEXT is a second
    // secret accepted during a changeover, so the phone can be switched to the
    // new one without a gap; it is then promoted and this line's twin removed.
    const authHeader = request.headers.get('Authorization') || '';
    const offered = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : (request.nextUrl.searchParams.get('secret') || '');
    const accepted = [process.env.PAYMENT_CHECK_SECRET, process.env.PAYMENT_CHECK_SECRET_NEXT]
        .filter((v): v is string => !!v && v.length >= 8);
    if (!offered || !accepted.some((v) => safeEqual(v, offered))) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // The phone builds the body by pasting the notification's words into a
    // JSON template. A quotation mark or a line break in those words makes it
    // invalid JSON, and about a third of notifications were being refused with
    // "Invalid JSON" before anyone saw them. Read it strictly first, then
    // forgivingly.
    const rawBody = await request.text();
    const data = readNotification(rawBody);
    if (!data) {
        console.warn(`[payment-notify] body not readable (${rawBody.length} characters)`);
        return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const { raw_title = '', raw_text = '' } = data;

    let sender_name = '';
    let amount_pounds = NaN;

    // Bank transfer: "You've received £25.00 from Client Name. Tap to view"
    const bankMatch = raw_text.match(/received\s+\D{0,3}(\d+(?:\.\d+)?)\s+from\s+(.+?)(?:\.\s*tap\b.*)?$/i);
    if (bankMatch) {
        amount_pounds = parseFloat(bankMatch[1]);
        sender_name = bankMatch[2].replace(/\.\s*tap\b.*/i, '').trim();
    }

    // Revolut-to-Revolut: body = "Sent you £25.00", title = sender name
    if (!bankMatch) {
        const p2pMatch = raw_text.match(/sent\s+you\s+\D{0,3}(\d+(?:\.\d+)?)/i);
        if (p2pMatch) {
            amount_pounds = parseFloat(p2pMatch[1]);
            sender_name = raw_title.trim();
        }
    }

    // Monzo: "💸 £25.00 from Ernesto Becker: Sent from Revolut"
    // Check both raw_text and raw_title — Monzo may put the amount/sender in the title
    if (!bankMatch && isNaN(amount_pounds)) {
        const monzoPattern = /\D{0,3}(\d+(?:\.\d+)?)\s+from\s+(.+?):/i;
        const monzoMatch = raw_text.match(monzoPattern) || raw_title.match(monzoPattern);
        if (monzoMatch) {
            amount_pounds = parseFloat(monzoMatch[1]);
            sender_name = monzoMatch[2].trim();
        }
    }

    // Split format: amount in title ("You received £35"), name in body ("Payment received from Name. Tap for details")
    if (isNaN(amount_pounds) || !sender_name) {
        const titleAmountMatch = raw_title.match(/received\s+\D{0,3}(\d+(?:\.\d+)?)/i);
        const textNameMatch = raw_text.match(/(?:payment\s+)?received\s+from\s+(.+?)(?:\s*\.|$)/i);
        if (titleAmountMatch && textNameMatch) {
            amount_pounds = parseFloat(titleAmountMatch[1]);
            sender_name = textNameMatch[1].trim();
        }
    }

    if (!sender_name || isNaN(amount_pounds)) {
        // Silently ignore outbound notifications (e.g. Revolut "Transfer successful")
        const isOutbound = /transfer successful|has been sent|you sent|payment sent/i.test(raw_title + ' ' + raw_text);
        if (!isOutbound) {
            // Send a debug Telegram for unrecognised inbound-looking notifications
            await sendTelegramNotification(
                `⚠️ UNRECOGNISED PAYMENT NOTIFICATION\n\nTitle: ${raw_title || '(empty)'}\nText: ${raw_text || '(empty)'}\n\nPlease check and update the parser if needed.`
            );
        }
        return NextResponse.json({ ignored: true }, { status: 200 });
    }

    if (await alreadyHandled(raw_title, raw_text, sender_name, amount_pounds)) {
        await sendTelegramNotification(
            `♻️ DUPLICATE PAYMENT NOTIFICATION IGNORED\n\nFrom: ${sender_name}\nAmount: £${amount_pounds.toFixed(2)}\n\nThe same notification arrived less than ${DUPLICATE_WINDOW_MINUTES} minutes ago and was already handled, so nothing was marked paid this time. If the client really did pay the same amount twice, mark the second one in the admin console.`
        );
        return NextResponse.json({ success: true, duplicate: true });
    }

    try {
        const matchResult = await matchPaymentToOwner(pool, sender_name, amount_pounds);

        if (!matchResult) {
            await sendTelegramNotification(
                `⚠️ UNMATCHED PAYMENT\n\nFrom: ${sender_name}\nAmount: £${amount_pounds.toFixed(2)}\n\nNo client found. Please mark manually in admin console.`
            );
            return NextResponse.json({ success: true, matched: false });
        }

        // Only a guess at who paid: say so and mark nothing.
        if (!matchResult.owner) {
            await sendTelegramNotification(possibleMatchMessage(sender_name, amount_pounds, matchResult.candidates));
            return NextResponse.json({ success: true, matched: false, possible: matchResult.candidates.map(c => c.id) });
        }

        const { bookings, expectedTotal, wasNewAccountName } = matchResult;
        const owner = matchResult.owner;

        const preferenceLabel = owner.payment_preference === 'per_service'
            ? 'per-service payer'
            : `${owner.payment_preference} payer`;

        const formatBookingLine = (b: MatchedBooking) => {
            const dateLabel = b.end_time && new Date(b.end_time).getTime() !== new Date(b.start_time).getTime()
                ? `${format(new TZDate(new Date(b.start_time), "Europe/London"), 'd MMM')}–${format(new TZDate(new Date(b.end_time), "Europe/London"), 'd MMM')}`
                : format(new TZDate(new Date(b.start_time), "Europe/London"), 'd MMM');
            return `  #${b.id} ${getServiceDisplayName(b.service_type)} ${dateLabel} £${b.price_pounds.toFixed(2)}`;
        };

        if (bookings.length === 0) {
            await sendTelegramNotification(
                `⚠️ PAYMENT RECEIVED — NO OUTSTANDING BOOKINGS\n\nFrom: ${sender_name}\nAmount: £${amount_pounds.toFixed(2)}\n\nMatched to: ${owner.owner_name} (#${owner.id})\nNo completed unpaid bookings found.\n\nPlease review manually.`
            );
            return NextResponse.json({ success: true, matched: true, marked_paid: [] });

        } else if (amount_pounds > expectedTotal + 0.01) {
            // Overpayment — do not mark anything paid
            const bookingLines = bookings.map(formatBookingLine).join('\n');
            await sendTelegramNotification(
                `⚠️ OVERPAYMENT — action required\n\nFrom: ${sender_name}\nAmount received: £${amount_pounds.toFixed(2)}\n\nMatched to: ${owner.owner_name} (#${owner.id}) — ${preferenceLabel}\nAll outstanding bookings:\n${bookingLines}\n\nTotal outstanding: £${expectedTotal.toFixed(2)} — Overpaid by: £${(amount_pounds - expectedTotal).toFixed(2)}\nBookings NOT marked paid. Please review in admin console.`
            );
            return NextResponse.json({ success: true, matched: true, marked_paid: [] });

        } else {
            // Payment ≤ outstanding: greedy oldest-first allocation
            let remaining = amount_pounds;
            const bookingsToPay: MatchedBooking[] = [];
            for (const b of bookings) {
                if (remaining >= b.price_pounds - 0.01) {
                    bookingsToPay.push(b);
                    remaining -= b.price_pounds;
                } else {
                    break;
                }
            }

            if (bookingsToPay.length > 0) {
                const bookingIds = bookingsToPay.map(b => b.id);
                await markBookingsPaid(pool, bookingIds, systemActor('payment-notify', 'bank payment matched to client'));
            }

            const paidTotal = bookingsToPay.reduce((s, b) => s + b.price_pounds, 0);
            const unpaidBookings = bookings.filter(b => !bookingsToPay.find(p => p.id === b.id));
            const remainingBalance = expectedTotal - paidTotal;
            const isFullMatch = unpaidBookings.length === 0;

            const paidLines = bookingsToPay.map(formatBookingLine).join('\n');

            let message: string;
            if (isFullMatch) {
                message = `💰 PAYMENT RECEIVED ✅\n\nFrom: ${sender_name}\nAmount: £${amount_pounds.toFixed(2)}\n\nMatched to: ${owner.owner_name} (#${owner.id}) — ${preferenceLabel}\nBookings marked as paid:\n${paidLines}\n\nTotal: £${paidTotal.toFixed(2)} — Received: £${amount_pounds.toFixed(2)} ✅`;
            } else {
                const unpaidLines = unpaidBookings.map(formatBookingLine).join('\n');
                message = `💰 PARTIAL PAYMENT RECEIVED ✅\n\nFrom: ${sender_name}\nAmount: £${amount_pounds.toFixed(2)}\n\nMatched to: ${owner.owner_name} (#${owner.id}) — ${preferenceLabel}\nBookings marked as paid:\n${paidLines}\n\nStill outstanding (£${remainingBalance.toFixed(2)}):\n${unpaidLines}`;
            }

            if (wasNewAccountName) {
                message += `\n\n📌 Account name '${sender_name}' saved to ${owner.owner_name}'s profile.\nFuture payments will match automatically.`;
            }

            await sendTelegramNotification(message);
            return NextResponse.json({ success: true, matched: true, marked_paid: bookingsToPay.map(b => b.id) });
        }

    } catch (error) {
        console.error('[payment-notify] Error:', error);
        return NextResponse.json(
            { error: 'Payment processing failed', details: error instanceof Error ? error.message : 'Unknown error' },
            { status: 500 }
        );
    }
}
