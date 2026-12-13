import { NextResponse, type NextRequest } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import ExifReader from "exifreader";
import { isAuthenticated, unauthorizedResponse } from "@/lib/auth";
import { getPool } from '@/lib/database';
import {
    OPTIMIZED_DIR,
    PER_FILE_TIMEOUT_MS,
    alreadyOptimised,
    hasCurrentMarker,
    markVideoOptimized,
    optimizeVideoForStreaming,
} from "@/lib/videoOptimizer";


// Database connection
const pool = getPool();

const CLIENT_MEDIA_DIR = "/app/client-media";
const ORIGINALS_DIR = path.join(CLIENT_MEDIA_DIR, "originals");

// Background optimization state — persists between requests in same process
let optimizationRunning = false;
let optimizationStats = { completed: 0, failed: 0 };
// Files this pass has already tried and failed on. Without it the follow-up
// look for late arrivals would retry a broken file for ever.
let failedThisPass = new Set<string>();
// Everything this pass has tried, whatever the outcome: a file is attempted
// once per pass, so a success that somehow left no marker cannot loop either.
let attemptedThisPass = new Set<string>();

type QueuedVideo = { filename: string; filePath: string };

// An upload still arriving by SFTP keeps changing; encoding it now would
// produce a cut-off video. Leave anything touched in the last minute.
const SETTLE_MS = 60_000;

/** Original videos that have no current "optimised" marker. */
async function findUnoptimizedVideos(): Promise<{ ready: QueuedVideo[]; stillArriving: number }> {
    const ready: QueuedVideo[] = [];
    let stillArriving = 0;
    for (const filename of await fs.readdir(ORIGINALS_DIR)) {
        const ext = path.extname(filename).toLowerCase();
        if (!VIDEO_EXTENSIONS.includes(ext)) continue;
        const filePath = path.join(ORIGINALS_DIR, filename);
        try {
            const stats = await fs.stat(filePath);
            if (stats.isDirectory()) continue;
            if (await hasCurrentMarker(filename)) continue;
            if (Date.now() - stats.mtimeMs < SETTLE_MS) stillArriving++;
            else ready.push({ filename, filePath });
        } catch (err) {
            console.warn(`Could not check video ${filename}:`, err);
        }
    }
    return { ready, stillArriving };
}

async function optimizeOne({ filename, filePath }: QueuedVideo) {
    attemptedThisPass.add(filename);
    try {
        // Already fine on disk (e.g. produced by the batch script, which
        // writes no markers)? Record that and move on without encoding.
        if (await alreadyOptimised(filePath, path.join(OPTIMIZED_DIR, filename))) {
            await markVideoOptimized(filename);
            optimizationStats.completed++;
            return;
        }
        // No HTTP request is waiting on this, so each file gets the
        // full per-file ceiling rather than a slice of a request budget.
        const result = await optimizeVideoForStreaming(filePath, filename, PER_FILE_TIMEOUT_MS);
        if (result.success) {
            optimizationStats.completed++;
        } else {
            optimizationStats.failed++;
            failedThisPass.add(filename);
        }
    } catch (error) {
        console.error(`Background optimisation failed for ${filename}:`, error);
        optimizationStats.failed++;
        failedThisPass.add(filename);
    }
}

/**
 * One pass keeps going until nothing is left. Videos uploaded while it runs
 * used to be skipped: a Scan during a pass registered them but could not queue
 * them, and they stayed unencoded until somebody pressed Scan again afterwards.
 * So the pass looks at the folder again each time it runs dry.
 */
async function runBackgroundOptimization() {
    optimizationRunning = true;
    optimizationStats = { completed: 0, failed: 0 };
    failedThisPass = new Set();
    attemptedThisPass = new Set();
    try {
        for (;;) {
            const { ready, stillArriving } = await findUnoptimizedVideos();
            const todo = ready.filter(v => !attemptedThisPass.has(v.filename));
            if (todo.length === 0) {
                if (stillArriving === 0) break;
                // Something is mid-upload: give it time to finish, then look again.
                await new Promise(resolve => setTimeout(resolve, 30_000));
                continue;
            }
            // One at a time, and re-read the folder after each, so the order
            // never goes stale and a file deleted meanwhile is simply not seen.
            await optimizeOne(todo[0]);
        }
    } finally {
        // Always release the flag, or one bad file would block every later scan
        // from starting a pass until the container restarted.
        optimizationRunning = false;
    }
}

/** What the admin page shows: real progress, not the size of the first batch. */
async function optimizationStatus() {
    const { ready, stillArriving } = await findUnoptimizedVideos();
    const remaining = ready.filter(v => !failedThisPass.has(v.filename)).length + stillArriving;
    return {
        optimizationInProgress: optimizationRunning,
        videosRemaining: remaining,
        videosOptimized: optimizationStats.completed,
        videosFailed: optimizationStats.failed,
        // Kept for older copies of the page still open in a browser tab.
        videosQueued: remaining,
    };
}

// Supported file extensions
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic"];
const VIDEO_EXTENSIONS = [".mp4", ".mov", ".avi", ".m4v"];
const ALL_EXTENSIONS = [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS];

interface ScannedFile {
    filename: string;
    filePath: string;
    mediaType: "image" | "video";
    fileSize: number;
    takenAt: Date | null;
}

// Extract EXIF date from image
async function extractExifDate(filePath: string): Promise<Date | null> {
    try {
        const buffer = await fs.readFile(filePath);
        const tags = ExifReader.load(buffer.buffer) as any;

        const dateTimeOriginal = tags.DateTimeOriginal || tags.DateTime || tags.DateTimeDigitized;
        if (dateTimeOriginal && dateTimeOriginal.description) {
            // EXIF date format: "YYYY:MM:DD HH:mm:ss"
            const dateStr = dateTimeOriginal.description.replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3");
            return new Date(dateStr);
        }
    } catch (error) {
        // EXIF extraction failed, try filename parsing
    }

    return null;
}

// Parse date from filename patterns like IMG_20230115_123456.jpg
function parseDateFromFilename(filename: string): Date | null {
    // Pattern: YYYYMMDD or YYYY-MM-DD or IMG_YYYYMMDD
    const patterns = [
        /(\d{4})(\d{2})(\d{2})_?(\d{2})?(\d{2})?(\d{2})?/,
        /(\d{4})-(\d{2})-(\d{2})/,
    ];

    for (const pattern of patterns) {
        const match = filename.match(pattern);
        if (match) {
            const [, year, month, day, hour, min, sec] = match;
            try {
                const date = new Date(
                    parseInt(year),
                    parseInt(month) - 1,
                    parseInt(day),
                    parseInt(hour || "0"),
                    parseInt(min || "0"),
                    parseInt(sec || "0")
                );
                if (!isNaN(date.getTime())) {
                    return date;
                }
            } catch {
                // Continue to next pattern
            }
        }
    }

    return null;
}

// GET - optimisation progress only (the page polls this while a pass runs)
export async function GET(request: NextRequest) {
    if (!isAuthenticated(request)) {
        return unauthorizedResponse();
    }
    try {
        return NextResponse.json({ success: true, ...(await optimizationStatus()) });
    } catch (error) {
        console.error("Failed to read optimisation status:", error);
        return NextResponse.json({ error: "Failed to read optimisation status" }, { status: 500 });
    }
}

// POST - Scan folder for new/unassigned files
export async function POST(request: NextRequest) {
    if (!isAuthenticated(request)) {
        return unauthorizedResponse();
    }

    const client = await pool.connect();

    try {
        // Check if originals directory exists
        try {
            await fs.access(ORIGINALS_DIR);
        } catch {
            return NextResponse.json({
                success: true,
                message: "Originals directory does not exist yet",
                pending: [],
                total: 0
            });
        }

        // FIRST PASS: start background optimisation if there is anything to do.
        // If a pass is already running it will find new arrivals by itself.
        if (!optimizationRunning) {
            // Claim the pass before the first await: two Scans arriving
            // together both saw "not running" while the folder was being read
            // and each started its own pass, two encodes on a 2-CPU box.
            optimizationRunning = true;
            let start = false;
            try {
                const { ready, stillArriving } = await findUnoptimizedVideos();
                start = ready.length > 0 || stillArriving > 0;
            } finally {
                if (!start) optimizationRunning = false;
            }
            if (start) {
                // Fire in background — does not block the response
                runBackgroundOptimization().catch(err =>
                    console.error('Background video optimization error:', err)
                );
            }
        }

        // SECOND PASS: Process pending files for assignment
        // Get list of files already in database
        const existingResult = await client.query(
            "SELECT filename FROM hunters_hounds.client_media"
        );
        const existingFilenames = new Set(existingResult.rows.map(r => r.filename));

        // Scan originals directory for pending files
        const files = await fs.readdir(ORIGINALS_DIR);
        const pendingFiles: ScannedFile[] = [];

        for (const filename of files) {
            const ext = path.extname(filename).toLowerCase();

            // Skip non-media files
            if (!ALL_EXTENSIONS.includes(ext)) {
                continue;
            }

            // Skip already assigned files
            if (existingFilenames.has(filename)) {
                continue;
            }

            const filePath = path.join(ORIGINALS_DIR, filename);

            try {
                const stats = await fs.stat(filePath);

                // Skip directories
                if (stats.isDirectory()) {
                    continue;
                }

                const mediaType = VIDEO_EXTENSIONS.includes(ext) ? "video" : "image";

                // Try to extract date from EXIF (for images) or filename
                let takenAt: Date | null = null;
                if (mediaType === "image") {
                    takenAt = await extractExifDate(filePath);
                }
                if (!takenAt) {
                    takenAt = parseDateFromFilename(filename);
                }

                pendingFiles.push({
                    filename,
                    filePath: `originals/${filename}`,
                    mediaType,
                    fileSize: stats.size,
                    takenAt,
                });
            } catch (err) {
                console.warn(`Could not process file ${filename}:`, err);
            }
        }

        // A video whose original has been cleared lives only in optimized/. If
        // it is then unassigned it has no record and is not in originals/, so
        // it used to vanish from the admin for good while staying on disk.
        // List it here so it can be assigned again.
        try {
            const inOriginals = new Set(files);
            for (const filename of await fs.readdir(OPTIMIZED_DIR)) {
                const ext = path.extname(filename).toLowerCase();
                if (!VIDEO_EXTENSIONS.includes(ext)) continue;
                if (filename.includes('.tmp') || filename.includes('.reoptimizing.')) continue;
                if (existingFilenames.has(filename) || inOriginals.has(filename)) continue;
                const stats = await fs.stat(path.join(OPTIMIZED_DIR, filename));
                if (stats.isDirectory()) continue;
                pendingFiles.push({
                    filename,
                    filePath: `originals/${filename}`,
                    mediaType: "video",
                    fileSize: stats.size,
                    takenAt: parseDateFromFilename(filename),
                });
            }
        } catch (err) {
            console.warn('Could not list streamed videos without a record:', err);
        }

        // Sort by date (newest first)
        pendingFiles.sort((a, b) => {
            if (a.takenAt && b.takenAt) {
                return b.takenAt.getTime() - a.takenAt.getTime();
            }
            if (a.takenAt) return -1;
            if (b.takenAt) return 1;
            return a.filename.localeCompare(b.filename);
        });

        return NextResponse.json({
            success: true,
            pending: pendingFiles,
            total: pendingFiles.length,
            ...(await optimizationStatus()),
        });

    } catch (error) {
        console.error("Failed to scan for media:", error);
        return NextResponse.json(
            { error: "Failed to scan for media" },
            { status: 500 }
        );
    } finally {
        client.release();
    }
}
