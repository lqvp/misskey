/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Freeze the allowlists here so rerunning old migrations uses the original rules.
const settingsKeys = `
    'name', 'description', 'disableRegistration', 'enableEmail', 'enableServiceWorker',
    'useObjectStorage', 'gtlAvailable', 'ltlAvailable', 'canPublicNote', 'mentionLimit', 'canInvite',
    'inviteLimit', 'inviteLimitCycle', 'inviteExpirationTime', 'canManageCustomEmojis',
    'canManageAvatarDecorations', 'canSearchNotes', 'canSearchUsers', 'canUseTranslator',
    'canHideAds', 'canCreateChannel', 'driveCapacityMb', 'maxFileSizeMb', 'uploadableFileTypes',
    'alwaysMarkNsfw', 'canUpdateBioMedia', 'pinLimit', 'antennaLimit', 'wordMuteLimit',
    'webhookLimit', 'clipLimit', 'noteEachClipsLimit', 'userListLimit', 'userEachUserListsLimit',
    'rateLimitFactor', 'avatarDecorationLimit', 'canImportAntennas', 'canImportBlocking',
    'canImportFollowing', 'canImportMuting', 'canImportUserLists', 'chatAvailability',
    'noteDraftLimit', 'scheduledNoteLimit', 'watermarkAvailable'
`;
const webhookKeys = "'name', 'isActive', 'on'";

function snapshot(key, allowedKeys) {
    const value = `"info" -> '${key}'`;
    return `'${key}', (SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
        FROM jsonb_each(CASE WHEN jsonb_typeof(${value}) = 'object' THEN ${value} ELSE '{}'::jsonb END)
        WHERE key IN (${allowedKeys}))`;
}

export class RedactModerationLogSnapshots1798377884910 {
    name = 'RedactModerationLogSnapshots1798377884910'

    async up(queryRunner) {
        await queryRunner.query(`
            UPDATE "moderation_log"
            SET "info" = CASE "type"
                WHEN 'updateServerSettings' THEN
                    jsonb_build_object(${snapshot('before', settingsKeys)}, ${snapshot('after', settingsKeys)})
                ELSE
                    (CASE WHEN jsonb_typeof("info" -> 'systemWebhookId') = 'string'
                        THEN jsonb_build_object('systemWebhookId', "info" -> 'systemWebhookId')
                        ELSE '{}'::jsonb END)
                    || (CASE WHEN "type" = 'updateSystemWebhook' THEN
                        jsonb_build_object(${snapshot('before', webhookKeys)}, ${snapshot('after', webhookKeys)})
                        ELSE jsonb_build_object(${snapshot('webhook', webhookKeys)}) END)
                END
            WHERE "type" IN ('updateServerSettings', 'createSystemWebhook', 'updateSystemWebhook', 'deleteSystemWebhook')
        `);
    }

    async down() {
        // The discarded values are deliberately unrecoverable. No schema changes to undo.
    }
}
