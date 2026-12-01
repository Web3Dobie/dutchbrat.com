import { NextResponse, type NextRequest } from "next/server";
import { getAdminSession, unauthorizedResponse } from "@/lib/auth";
import { getPool } from "@/lib/database";
import { CUSTOMER_COOKIE, SESSION_COOKIE_OPTIONS, VIEW_AS_TTL_SECONDS, signSession } from "@/lib/session";

// Admin only: open a client's account as that client.
//
// Clients log in with a code emailed to them, so the admin can no longer get
// into an account to see what the client sees or to fix something on their
// behalf. This mints an ordinary customer session for the chosen owner, with
// two differences: it is marked `via_admin`, and it lasts 30 minutes and is
// never renewed (see the sliding refresh in customer-session). Nothing is sent
// to the client and their own login is untouched.
//
// It replaces any customer session already in this browser, including the
// admin's own client login.

export const dynamic = "force-dynamic";

const pool = getPool();

export async function POST(request: NextRequest) {
    const admin = getAdminSession(request);
    if (!admin) return unauthorizedResponse();

    let ownerId: unknown;
    try {
        ownerId = (await request.json())?.owner_id;
    } catch {
        return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    if (typeof ownerId !== "number" || !Number.isInteger(ownerId) || ownerId <= 0) {
        return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const found = await pool.query(
        `SELECT id, owner_name FROM hunters_hounds.owners WHERE id = $1`,
        [ownerId]
    );
    if (found.rows.length === 0) {
        return NextResponse.json({ error: "Client not found" }, { status: 404 });
    }

    const by = admin.username || "admin";
    console.log(`[View as client] ${by} opened the account of owner ${ownerId}`);

    const response = NextResponse.json({ success: true, owner_name: found.rows[0].owner_name });
    response.cookies.set(
        CUSTOMER_COOKIE,
        signSession({ realm: "customer", owner_id: ownerId, via_admin: by }, VIEW_AS_TTL_SECONDS),
        { ...SESSION_COOKIE_OPTIONS, maxAge: VIEW_AS_TTL_SECONDS }
    );
    return response;
}
