/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class RedactDriveRequestHeaders1798377799287 {
    name = 'RedactDriveRequestHeaders1798377799287'

    async up(queryRunner) {
        await queryRunner.query(`
            UPDATE "drive_file"
            SET "requestHeaders" = (
                SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
                FROM jsonb_each(CASE WHEN jsonb_typeof("requestHeaders") = 'object' THEN "requestHeaders" ELSE '{}'::jsonb END)
                WHERE key IN ('content-length', 'content-type', 'user-agent') AND jsonb_typeof(value) = 'string'
            )
            WHERE "requestHeaders" <> '{}'::jsonb
        `);
    }

    async down() {
        // Discarded credentials must never be restored.
    }
}
