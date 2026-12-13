import { Pool } from 'pg';

export interface MatchedOwner {
    id: number;
    owner_name: string;
    payment_preference: string;
    payment_account_names: string[];
}

export interface MatchedBooking {
    id: number;
    service_type: string;
    start_time: Date;
    end_time: Date | null;
    price_pounds: number;
}

export interface PaymentMatchResult {
    /** The client the payment belongs to; null when it is only a guess. */
    owner: MatchedOwner | null;
    bookings: MatchedBooking[];
    expectedTotal: number;
    /** True only when the sender name was actually saved to the client's profile. */
    wasNewAccountName: boolean;
    /**
     * Clients the sender MIGHT be (a word of the sender name is a word of their
     * name). Set only when owner is null. Nothing may be marked paid from these.
     */
    candidates: MatchedOwner[];
}

/** Telegram text for a payment that could only be guessed at. Nothing was marked paid. */
export function possibleMatchMessage(senderName: string, amountPounds: number, candidates: MatchedOwner[]): string {
    const lines = candidates.map(c => `  ${c.owner_name} (#${c.id})`).join('\n');
    return `❓ PAYMENT RECEIVED: CLIENT NOT CERTAIN\n\nFrom: ${senderName}\nAmount: £${amountPounds.toFixed(2)}\n\nPossibly from:\n${lines}\n\nNothing marked paid. Please mark it in the admin console. To match this payer automatically next time, add '${senderName}' as a payment account name on the client's profile.`;
}

export async function matchPaymentToOwner(
    pool: Pool,
    senderName: string,
    amountPounds: number
): Promise<PaymentMatchResult | null> {
    const client = await pool.connect();

    // Normalize whitespace: trim and collapse multiple consecutive spaces to one.
    // Revolut sometimes appends a payment reference (e.g. "Hicks S M    S96") after
    // extra spaces — normalising lets us match against the stored clean name.
    const normalizedSender = senderName.trim().replace(/\s+/g, ' ');

    try {
        // Tier 1: match on any stored payment_account_names (most reliable).
        // Two sub-checks (both case-insensitive, both on normalized strings):
        //   a) exact match: normalized sender == stored name
        //   b) prefix match: normalized sender starts with stored name + space
        //      (handles bank references appended after the real name, e.g. "Hicks S M S96")
        // The sender is compared as text, never as a pattern (the stored name is
        // escaped), and LIMIT 2 so that two clients claiming the same payer name
        // is seen as ambiguous instead of silently picking one.
        let ownerResult = await client.query<MatchedOwner>(
            `SELECT id, owner_name, payment_preference, payment_account_names
             FROM hunters_hounds.owners
             WHERE EXISTS (
                 SELECT 1 FROM unnest(payment_account_names) AS n
                 WHERE lower($1) = lower(regexp_replace(btrim(n), '\\s+', ' ', 'g'))
                    OR left(lower($1), length(regexp_replace(btrim(n), '\\s+', ' ', 'g')) + 1)
                       = lower(regexp_replace(btrim(n), '\\s+', ' ', 'g')) || ' '
             )
             ORDER BY id
             LIMIT 2`,
            [normalizedSender]
        );

        let matchedOnOwnerName = false;

        // Tier 2: the sender is exactly a client's full name.
        if (ownerResult.rows.length === 0) {
            ownerResult = await client.query<MatchedOwner>(
                `SELECT id, owner_name, payment_preference, payment_account_names
                 FROM hunters_hounds.owners
                 WHERE lower(regexp_replace(btrim(owner_name), '\\s+', ' ', 'g')) = lower($1)
                 ORDER BY id
                 LIMIT 2`,
                [normalizedSender]
            );
            matchedOnOwnerName = ownerResult.rows.length === 1;
        }

        if (ownerResult.rows.length !== 1) {
            // No certain match (or two clients fit). Offer guesses, but only as
            // guesses: until 2026-12-13 a match on the first word alone ("S" from
            // "S Hicks") marked the first such client's bookings paid and could
            // save the payer name against them for good.
            let candidates: MatchedOwner[] = ownerResult.rows;
            if (candidates.length === 0) {
                const words = normalizedSender.toLowerCase().split(/[^a-z\u00c0-\u024f]+/).filter(w => w.length >= 3);
                if (words.length > 0) {
                    const guess = await client.query<MatchedOwner>(
                        `SELECT id, owner_name, payment_preference, payment_account_names
                         FROM hunters_hounds.owners
                         WHERE regexp_split_to_array(lower(owner_name), '[^[:alpha:]]+') && $1::text[]
                         ORDER BY owner_name
                         LIMIT 5`,
                        [words]
                    );
                    candidates = guess.rows;
                }
            }
            if (candidates.length === 0) return null;
            return { owner: null, bookings: [], expectedTotal: 0, wasNewAccountName: false, candidates };
        }

        const owner = ownerResult.rows[0];

        // All outstanding unpaid bookings, oldest first.
        const bookingsResult = await client.query(`
            SELECT id, service_type, start_time, end_time,
                   price_pounds::numeric::float8 as price_pounds
            FROM hunters_hounds.bookings
            WHERE owner_id = $1
              AND status IN ('completed', 'confirmed')
              AND price_pounds > 0
              AND COALESCE(end_time, start_time) <= NOW()
            ORDER BY COALESCE(end_time, start_time) ASC
        `, [owner.id]);
        const bookings: MatchedBooking[] = bookingsResult.rows;

        const expectedTotal = bookings.reduce((sum, b) => sum + b.price_pounds, 0);

        // Matched on the client's exact full name AND the amount is exactly what
        // they owe: remember the sender as one of their payer names.
        let wasNewAccountName = false;
        if (matchedOnOwnerName && Math.abs(amountPounds - expectedTotal) < 0.01) {
            const saved = await client.query(
                `UPDATE hunters_hounds.owners
                 SET payment_account_names = array_append(COALESCE(payment_account_names, '{}'), $1)
                 WHERE id = $2 AND NOT (lower($1) = ANY(SELECT lower(n) FROM unnest(COALESCE(payment_account_names, '{}')) n))`,
                [normalizedSender, owner.id]
            );
            wasNewAccountName = (saved.rowCount ?? 0) > 0;
            if (wasNewAccountName) owner.payment_account_names = [...(owner.payment_account_names || []), normalizedSender];
        }

        return { owner, bookings, expectedTotal, wasNewAccountName, candidates: [] };

    } finally {
        client.release();
    }
}
