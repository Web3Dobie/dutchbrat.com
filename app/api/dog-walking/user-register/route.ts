import { NextResponse, type NextRequest } from "next/server";
import { sendTelegramNotification } from "@/lib/telegram";
import { sendEmail } from "@/lib/emailService";
import { generateWelcomeEmail, type WelcomeEmailData } from "@/lib/emailTemplates";
import { getPool } from '@/lib/database';
import { formatDogAge, formatDogBirthday } from '@/lib/dogAge';
import { isAuthenticated } from '@/lib/auth';
import { clientIp, rateLimit, tooManyRequests } from '@/lib/rateLimit';
import { CUSTOMER_COOKIE, CUSTOMER_COOKIE_OPTIONS, CUSTOMER_TTL_SECONDS, signSession } from '@/lib/session';

// --- Database Connection ---
const pool = getPool();

// --- Helper Type ---
interface RegisterRequest {
    ownerName: string;
    phone: string;
    email: string;
    address: string;
    dogName: string;
    dogBreed: string;
    dogBirthday?: string; // YYYY-MM-01 format (month/year)
    dogAge?: number;      // Legacy fallback
    /**
     * Required. Not optional-with-a-default, because `undefined || false`
     * silently records a refusal nobody made -- see the note on the form.
     */
    photoSharingConsent?: boolean | null;
}

// --- Abuse limits -----------------------------------------------------------
// This endpoint is open to the world by design (a new client registers while
// booking) and sends a welcome email FROM the business address TO whatever
// address was typed, containing the names that were typed. Unlimited, that is a
// way to send strangers text of the caller's choosing under Hunter's Hounds'
// name. So: few registrations per visitor and overall (real ones run at about
// one or two a month), and names that can only be names.
const PER_IP_LIMIT = 3;          // per hour
const OVERALL_LIMIT = 10;        // per hour, everyone together
const WINDOW_SECONDS = 3600;

const LETTERS = "A-Za-z\\u00C0-\\u024F";
// A dot only where an initial or title ends ("J. Smith", "St. Bernard"): never
// inside a word, which is what makes text into a web address.
const NO_ADDRESS_DOT = /\.(?=\S)/;
const NAME_RE = new RegExp(`^[${LETTERS}][${LETTERS}0-9' .&-]*$`);
// Dog names get brackets too: "(Big) Teddy" is a real one.
const DOG_NAME_RE = new RegExp(`^[${LETTERS}(][${LETTERS}0-9' .&()-]*$`);
const BREED_RE = new RegExp(`^[${LETTERS}][${LETTERS}0-9' .,&()/-]*$`);
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;
const PHONE_RE = /^[+0-9][0-9 ()-]{6,19}$/;
const LINK_RE = /https?:|www\.|[<>]/i;

/** Returns what is wrong with the form, in words for the person filling it in, or null. */
function invalidReason(d: RegisterRequest): string | null {
    const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const name = s(d.ownerName), dog = s(d.dogName), breed = s(d.dogBreed);
    if (name.length > 60 || !NAME_RE.test(name) || NO_ADDRESS_DOT.test(name)) {
        return "Please enter your name using letters only (up to 60 characters).";
    }
    if (dog.length > 40 || !DOG_NAME_RE.test(dog) || NO_ADDRESS_DOT.test(dog)) {
        return "Please enter your dog's name using letters only (up to 40 characters).";
    }
    if (breed.length > 60 || !BREED_RE.test(breed) || NO_ADDRESS_DOT.test(breed)) {
        return "Please enter your dog's breed using letters only (up to 60 characters).";
    }
    if (s(d.email).length > 120 || !EMAIL_RE.test(s(d.email))) return "Please enter a valid email address.";
    if (!PHONE_RE.test(s(d.phone))) return "Please enter a valid phone number.";
    const address = s(d.address);
    if (address.length > 200 || LINK_RE.test(address)) return "Please enter your address (up to 200 characters, no web links).";
    return null;
}

/** Telegram is sent with parse_mode HTML: unescaped text breaks or drops the alert. */
const tg = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// --- Main POST Function ---
export async function POST(request: NextRequest) {
    // Ernesto registering a client from the admin console is not limited.
    const byAdmin = isAuthenticated(request);
    if (!byAdmin) {
        const perIp = rateLimit(`register:ip:${clientIp(request)}`, PER_IP_LIMIT, WINDOW_SECONDS);
        if (!perIp.allowed) return tooManyRequests(perIp.retryAfter);
    }

    let data: RegisterRequest;
    try {
        data = await request.json();
    } catch {
        return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    // --- Enhanced Data Validation ---
    if (
        !data.ownerName ||
        !data.phone ||
        !data.email ||
        !data.address ||
        !data.dogName ||
        !data.dogBreed
    ) {
        return NextResponse.json(
            { error: "All fields including dog's breed are required" },
            { status: 400 }
        );
    }

    if (data.dogBreed.trim().length === 0) {
        return NextResponse.json(
            { error: "Dog's breed cannot be empty" },
            { status: 400 }
        );
    }

    if (!data.dogBirthday && (data.dogAge === undefined || data.dogAge === null)) {
        return NextResponse.json(
            { error: "Dog's birthday or age is required" },
            { status: 400 }
        );
    }

    // Must be an explicit true or false. Accepting undefined here is what let a
    // missing answer become a stored "no": every caller used `|| false`
    // downstream, so silence looked identical to a refusal.
    if (typeof data.photoSharingConsent !== 'boolean') {
        return NextResponse.json(
            { error: "Please choose whether we may share photos of your dog" },
            { status: 400 }
        );
    }

    const reason = invalidReason(data);
    if (reason) {
        return NextResponse.json({ error: reason }, { status: 400 });
    }

    // Counted only for forms that would otherwise go through, so a typo does
    // not use up the allowance.
    if (!byAdmin) {
        const overall = rateLimit('register:all', OVERALL_LIMIT, WINDOW_SECONDS);
        if (!overall.allowed) {
            console.warn('[register] overall hourly limit reached');
            return tooManyRequests(overall.retryAfter);
        }
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // --- Step 1: Create the Owner ---
        const ownerQuery = `
            INSERT INTO hunters_hounds.owners
                (owner_name, phone, email, address, photo_sharing_consent,
                 photo_consent_source, photo_consent_recorded_at)
            VALUES ($1, $2, $3, $4, $5, $6, NOW())
            RETURNING id;
        `;
        const ownerValues = [data.ownerName, data.phone, data.email, data.address, data.photoSharingConsent, 'registration'];
        const ownerResult = await client.query(ownerQuery, ownerValues);
        const newOwnerId = ownerResult.rows[0].id;

        // --- Step 2: Create the first Dog ---
        const dogQuery = `
            INSERT INTO hunters_hounds.dogs (owner_id, dog_name, dog_breed, dog_age, dog_birthday)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id, dog_name, dog_breed, dog_age, dog_birthday;
        `;
        const dogValues = [
            newOwnerId,
            data.dogName,
            data.dogBreed,
            data.dogBirthday ? null : (data.dogAge ?? null),
            data.dogBirthday ?? null,
        ];
        const dogResult = await client.query(dogQuery, dogValues);
        const newDog = dogResult.rows[0];

        // --- Step 3: Send Welcome Email ---
        try {
            const welcomeEmailData: WelcomeEmailData = {
                ownerName: data.ownerName,
                dogName: data.dogName,
                dogBreed: data.dogBreed,
                dogAge: data.dogAge,
                dogBirthday: data.dogBirthday,
            };

            await sendEmail({
                to: data.email,
                subject: `Welcome to Hunter's Hounds, ${data.ownerName}! 🐕`,
                html: generateWelcomeEmail(welcomeEmailData),
                // BCC to bookings@hunters-hounds.london automatically added by emailService
                // From address automatically set to "Hunter's Hounds <bookings@hunters-hounds.london>"
            });

            console.log(`Welcome email sent successfully to: ${data.email}`);
        } catch (emailError) {
            console.error("Failed to send welcome email:", emailError);
            // Don't fail registration if email fails - continue with Telegram notification
        }

        // --- Step 4: Send Telegram notification for new customer registration ---
        try {
            const telegramMessage = `
👋 <b>NEW CUSTOMER REGISTERED!</b>

<b>Customer:</b> ${tg(data.ownerName)}
<b>Phone:</b> ${tg(data.phone)}
<b>Email:</b> ${tg(data.email)}
<b>Address:</b> ${tg(data.address)}
<b>Photo Sharing:</b> ${data.photoSharingConsent ? '✅ Allowed' : '❌ Not allowed'}

<b>First Dog:</b> ${tg(data.dogName)}
<b>Breed:</b> ${tg(data.dogBreed)}
<b>Birthday:</b> ${data.dogBirthday ? `${formatDogBirthday(data.dogBirthday)} (${formatDogAge(data.dogBirthday)} old)` : `${data.dogAge} years (no birthday recorded)`}

<i>Customer registered and welcome email sent!</i>
            `;
            await sendTelegramNotification(telegramMessage);
        } catch (telegramError) {
            console.error("Failed to send Telegram notification:", telegramError);
            // Don't fail registration if Telegram fails
        }

        await client.query("COMMIT");

        // --- Success Response ---
        // The session is established here rather than relying on the client to
        // follow up with a POST to /customer-session. Someone who has just created
        // the account is self-evidently its owner, and the follow-up call is
        // fire-and-forget in the UI — if it failed, the new customer would hold
        // React state with no cookie and the next authenticated call (adding a
        // second dog) would 401.
        const response = NextResponse.json(
            {
                user: {
                    owner_id: newOwnerId,
                    owner_name: data.ownerName,
                    address: data.address,
                    phone: data.phone,
                    email: data.email,
                    dogs: [newDog],
                },
            },
            { status: 201 }
        );

        response.cookies.set(
            CUSTOMER_COOKIE,
            signSession({ realm: 'customer', owner_id: newOwnerId }, CUSTOMER_TTL_SECONDS),
            CUSTOMER_COOKIE_OPTIONS
        );

        return response;

    } catch (error: any) {
        await client.query("ROLLBACK");
        console.error("Registration failed:", error);

        // Handle database constraints
        if (error.code === "23505") {
            if (error.constraint === "owners_phone_key") {
                return NextResponse.json(
                    { error: "A user with this phone number already exists." },
                    { status: 409 }
                );
            }
            if (error.constraint === "owners_email_key") {
                return NextResponse.json(
                    { error: "A user with this email address already exists." },
                    { status: 409 }
                );
            }
        }

        return NextResponse.json(
            { error: "Database error during registration" },
            { status: 500 }
        );
    } finally {
        client.release();
    }
}