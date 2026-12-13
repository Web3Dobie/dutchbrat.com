/**
 * London wall-clock time, for screens.
 *
 * The business runs on London time, but a browser builds `new Date("2027-01-05T10:00")`
 * in its OWN time zone. Entered from Amsterdam that is 09:00 in London, so an
 * admin form filled in while travelling booked every walk an hour out. These
 * helpers read and write dates and times as London's, wherever the browser is.
 * No dependencies, safe in client components.
 */

const TZ = 'Europe/London';

function londonParts(d: Date): Record<string, string> {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: TZ, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(d);
    const out: Record<string, string> = {};
    for (const p of parts) out[p.type] = p.value;
    return out;
}

/** The instant at which London's clocks show this date ('YYYY-MM-DD') and time ('HH:mm'). */
export function londonDateTime(date: string, time: string): Date {
    const [y, mo, d] = date.split('-').map(Number);
    const [h, mi] = time.split(':').map(Number);
    if ([y, mo, d, h, mi].some((n) => !Number.isFinite(n))) return new Date(NaN);
    const wanted = Date.UTC(y, mo - 1, d, h, mi);
    // Start from the same figures read as UTC, then correct by London's
    // offset at that moment. Twice, so the day the clocks change is right.
    let guess = wanted;
    for (let i = 0; i < 2; i++) {
        const p = londonParts(new Date(guess));
        const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
        guess += wanted - shown;
    }
    return new Date(guess);
}

/** 'YYYY-MM-DD' in London, for a date input. */
export function londonDateInput(d: Date): string {
    const p = londonParts(d);
    return `${p.year}-${p.month}-${p.day}`;
}

/** 'HH:mm' in London, for a time input. */
export function londonTimeInput(d: Date): string {
    const p = londonParts(d);
    return `${p.hour}:${p.minute}`;
}
