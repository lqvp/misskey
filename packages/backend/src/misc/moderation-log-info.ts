/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { packedRolePoliciesSchema } from '@/models/json-schema/role.js';

const settingsFields = [
	'name', 'description', 'disableRegistration', 'enableEmail', 'enableServiceWorker', 'useObjectStorage',
	// The default role policy editor also logs updateServerSettings.
	...Object.keys(packedRolePoliciesSchema.properties),
];
const webhookFields = ['name', 'isActive', 'on'];
const snapshotFields = {
	updateServerSettings: { before: settingsFields, after: settingsFields },
	createSystemWebhook: { webhook: webhookFields },
	updateSystemWebhook: { before: webhookFields, after: webhookFields },
	deleteSystemWebhook: { webhook: webhookFields },
} satisfies Record<string, Record<string, string[]>>;

function asRecord(value: unknown): Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function sanitizeModerationLogInfo(type: string, info: Record<string, unknown> = {}): Record<string, unknown> {
	if (!Object.hasOwn(snapshotFields, type)) return info;
	const fields = snapshotFields[type as keyof typeof snapshotFields];
	const result: Record<string, unknown> = {};
	if (type !== 'updateServerSettings' && typeof info.systemWebhookId === 'string') {
		result.systemWebhookId = info.systemWebhookId;
	}

	for (const [snapshot, keys] of Object.entries(fields)) {
		const value = asRecord(info[snapshot]);
		result[snapshot] = Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
	}
	return result;
}

// Apply the same allowlist before filtering in SQL: matching raw history would
// reveal information about fields that are removed from the response.
export const moderationLogSearchInfoSql = `CASE "log"."type"
${Object.entries(snapshotFields).map(([type, snapshots]) => {
	const entries = Object.entries(snapshots).map(([snapshot, keys]) => {
		const value = `"log"."info" -> '${snapshot}'`;
		return `'${snapshot}', (SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
			FROM jsonb_each(CASE WHEN jsonb_typeof(${value}) = 'object' THEN ${value} ELSE '{}'::jsonb END)
			WHERE key IN (${keys.map(key => `'${key}'`).join(', ')}))`;
	});
	const id = type === 'updateServerSettings' ? '' :
		` || CASE WHEN jsonb_typeof("log"."info" -> 'systemWebhookId') = 'string'
			THEN jsonb_build_object('systemWebhookId', "log"."info" -> 'systemWebhookId') ELSE '{}'::jsonb END`;
	return `WHEN '${type}' THEN jsonb_build_object(${entries.join(', ')})${id}`;
}).join('\n')}
ELSE "log"."info" END`;
