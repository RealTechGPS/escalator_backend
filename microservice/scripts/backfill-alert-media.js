#!/usr/bin/env node
/**
 * One-time backfill script for existing Alert rows missing imagePath or videoPath.
 *
 * Default mode is DRY RUN (read-only SELECTs, prints counts and up to 5 samples).
 * Pass --apply to execute updates inside a single PostgreSQL transaction.
 */
const path = require('node:path');
const dotenv = require('dotenv');
const { Pool } = require('pg');
const { resolveMediaPathWithReason } = require('../consumer/utils/parse-escalator-message');

dotenv.config({ path: path.resolve(__dirname, '../.env') });
if (!process.env.DATABASE_URL) {
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
}

const APPLY = process.argv.includes('--apply');
const MEDIA_BASE_PATH = (process.env.MEDIA_BASE_PATH || '/ftp/RTGAIESC').trim().replace(/\/+$/, '') || '/ftp/RTGAIESC';

function incrementReason(counts, reason) {
  const key = reason || 'UNKNOWN';
  counts[key] = (counts[key] || 0) + 1;
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('[Backfill] Missing DATABASE_URL environment variable.');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const res = await pool.query(`
      SELECT a."id", a."eventId", a."imagePath", a."videoPath", a."rawPayload", d."serialNo"
      FROM "Alert" a
      INNER JOIN "Device" d ON d."id" = a."deviceId"
      WHERE (a."imagePath" IS NULL OR a."videoPath" IS NULL)
        AND a."rawPayload" IS NOT NULL
      ORDER BY a."id" ASC
    `);

    const updates = [];
    const nullReasonCounts = {};
    let stillNullImageCount = 0;
    let stillNullVideoCount = 0;

    for (const row of res.rows) {
      const payload = row.rawPayload && typeof row.rawPayload === 'object' && !Array.isArray(row.rawPayload)
        ? row.rawPayload
        : null;
      if (!payload) {
        if (row.imagePath === null) {
          stillNullImageCount += 1;
          incrementReason(nullReasonCounts, 'INVALID_RAW_PAYLOAD');
        }
        if (row.videoPath === null) {
          stillNullVideoCount += 1;
          incrementReason(nullReasonCounts, 'INVALID_RAW_PAYLOAD');
        }
        continue;
      }

      const deviceId = typeof payload.device_id === 'string' && payload.device_id.trim()
        ? payload.device_id.trim()
        : row.serialNo;

      let nextImage = null;
      let nextVideo = null;

      if (row.imagePath === null) {
        const imgResult = resolveMediaPathWithReason(payload, 'image', '', {
          basePath: MEDIA_BASE_PATH,
          deviceId,
          eventId: row.eventId,
          silent: true,
        });
        if (imgResult.path) {
          nextImage = imgResult.path;
        } else {
          stillNullImageCount += 1;
          incrementReason(nullReasonCounts, `image:${imgResult.reason}`);
        }
      }

      if (row.videoPath === null) {
        const vidResult = resolveMediaPathWithReason(payload, 'video', '', {
          basePath: MEDIA_BASE_PATH,
          deviceId,
          eventId: row.eventId,
          silent: true,
        });
        if (vidResult.path) {
          nextVideo = vidResult.path;
        } else {
          stillNullVideoCount += 1;
          incrementReason(nullReasonCounts, `video:${vidResult.reason}`);
        }
      }

      if (nextImage !== null || nextVideo !== null) {
        updates.push({
          id: row.id,
          imagePath: nextImage,
          videoPath: nextVideo,
        });
      }
    }

    const mode = APPLY ? 'APPLY' : 'DRY RUN';
    console.log(`[Backfill] Mode: ${mode}`);
    console.log(`[Backfill] MEDIA_BASE_PATH: ${MEDIA_BASE_PATH}`);
    console.log(`[Backfill] Alerts scanned: ${res.rows.length}`);
    console.log(`[Backfill] Alerts that would change: ${updates.length}`);
    console.log(`[Backfill] Missing image fields still null: ${stillNullImageCount}`);
    console.log(`[Backfill] Missing video fields still null: ${stillNullVideoCount}`);
    console.log(`[Backfill] Null reason counts: ${JSON.stringify(nullReasonCounts)}`);

    const samples = updates.slice(0, 5);
    console.log(`[Backfill] Sample (${samples.length} of ${updates.length}):`);
    for (const s of samples) {
      console.log(
        `  - alertId=${s.id}, newImagePath=${s.imagePath === null ? 'null' : JSON.stringify(s.imagePath)}, newVideoPath=${s.videoPath === null ? 'null' : JSON.stringify(s.videoPath)}`
      );
    }

    if (!APPLY) {
      console.log('[Backfill] Dry run complete. No database rows were modified. Re-run with --apply to write changes.');
      return;
    }

    if (updates.length === 0) {
      console.log('[Backfill] Nothing to update.');
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let updatedRows = 0;
      for (const u of updates) {
        const upd = await client.query(
          `
            UPDATE "Alert"
            SET "imagePath" = COALESCE("imagePath", $2),
                "videoPath" = COALESCE("videoPath", $3)
            WHERE "id" = $1
              AND ("imagePath" IS NULL OR "videoPath" IS NULL)
          `,
          [u.id, u.imagePath, u.videoPath]
        );
        updatedRows += upd.rowCount || 0;
      }
      await client.query('COMMIT');
      console.log(`[Backfill] Applied successfully. Rows updated: ${updatedRows}`);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`[Backfill] Failed: ${err.message}`);
  process.exit(1);
});
