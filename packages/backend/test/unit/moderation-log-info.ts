/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { sanitizeModerationLogInfo } from '@/misc/moderation-log-info.js';

describe('Moderation log snapshots', () => {
	test('keeps safe settings and drops credential fields and unknown fields', () => {
		const before = {
			name: 'Old name',
			smtpPass: 'smtp fixture',
			objectStorageAccessKey: 'access key fixture',
			objectStorageSecretKey: 'storage fixture',
			swPrivateKey: 'push fixture',
			policies: { futureSecret: 'nested fixture' },
		};
		const after = { name: 'New name', futureSecret: 'future fixture' };
		expect(sanitizeModerationLogInfo('updateServerSettings', { before, after })).toEqual({
			before: { name: 'Old name' },
			after: { name: 'New name' },
		});
		expect(before.smtpPass).toBe('smtp fixture');
	});

	test('preserves the default role policy diff', () => {
		const info = { before: { canInvite: false }, after: { canInvite: true, mentionLimit: 5 } };
		expect(sanitizeModerationLogInfo('updateServerSettings', info)).toEqual(info);
	});

	test.each(['createSystemWebhook', 'updateSystemWebhook', 'deleteSystemWebhook'])('keeps webhook audit details for %s', type => {
		const before = { name: 'Old name', isActive: true, on: ['abuseReport'], secret: 'old fixture' };
		const after = { name: 'New name', isActive: true, on: ['abuseReport'], url: 'https://example.invalid/private-path', secret: 'new fixture' };
		const safeBefore = { name: 'Old name', isActive: true, on: ['abuseReport'] };
		const safeAfter = { name: 'New name', isActive: true, on: ['abuseReport'] };
		const id = { systemWebhookId: 'webhook-id' };
		if (type === 'updateSystemWebhook') {
			expect(sanitizeModerationLogInfo(type, { ...id, before, after })).toEqual({ ...id, before: safeBefore, after: safeAfter });
		} else {
			expect(sanitizeModerationLogInfo(type, { ...id, webhook: after })).toEqual({ ...id, webhook: safeAfter });
		}
	});

	test('leaves unrelated log types alone', () => {
		const info = { before: { description: 'Old policy' }, after: { description: 'New policy' } };
		expect(sanitizeModerationLogInfo('updateRole', info)).toEqual(info);
	});
});
