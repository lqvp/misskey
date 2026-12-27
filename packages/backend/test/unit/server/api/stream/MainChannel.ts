/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import type { MiAccessToken, MiUser } from '@/models/_.js';
import type Connection from '@/server/api/stream/Connection.js';
import { MainChannel } from '@/server/api/stream/channels/main.js';

const stream = 'mainStream:alice';

async function subscribe(subscriber: EventEmitter, permission?: string[]) {
	const connection = mock<Connection>({
		user: mock<MiUser>({ id: 'alice' }),
		token: permission && mock<MiAccessToken>({ permission }),
		subscriber,
	});
	connection.userMutedInstances = new Set();
	connection.userIdsWhoMeMuting = new Set();
	const channel = new MainChannel({ id: 'main', connection }, mock<NoteEntityService>());
	expect(await channel.init({})).toBe(true);
	return connection.sendMessageToWs;
}

test.each(['notification', 'unreadNotification'])('%s respects the notification scope', async type => {
	const subscriber = new EventEmitter();
	const accountOnly = await subscribe(subscriber, ['read:account']);
	const notifications = await subscribe(subscriber, ['read:account', 'read:notifications']);
	const native = await subscribe(subscriber);
	const body = { id: 'notification', type: 'test' };

	subscriber.emit(stream, { type, body });

	expect(accountOnly).not.toHaveBeenCalled();
	expect(notifications).toHaveBeenCalledWith('channel', { id: 'main', type, body });
	expect(native).toHaveBeenCalledWith('channel', { id: 'main', type, body });
});

test('native registry updates only go to native clients', async () => {
	const subscriber = new EventEmitter();
	const app = await subscribe(subscriber, ['read:account', 'read:notifications']);
	const native = await subscribe(subscriber);
	const body = { scope: ['preferences'], key: 'example', value: { enabled: true } };

	subscriber.emit(stream, { type: 'registryUpdated', body });

	expect(app).not.toHaveBeenCalled();
	expect(native).toHaveBeenCalledWith('channel', { id: 'main', type: 'registryUpdated', body });
});

test('account updates omit native fields for apps and preserve them for native clients', async () => {
	const subscriber = new EventEmitter();
	const app = await subscribe(subscriber, ['read:account']);
	const native = await subscribe(subscriber);
	const account = { id: 'alice', username: 'alice', name: 'Alice', twoFactorEnabled: true };
	const body = {
		...account,
		email: 'alice@example.com',
		emailVerified: true,
		securityKeysList: [{ id: 'key', name: 'Example key', lastUsed: null }],
	};

	subscriber.emit(stream, { type: 'meUpdated', body });

	expect(app).toHaveBeenCalledWith('channel', { id: 'main', type: 'meUpdated', body: account });
	expect(native).toHaveBeenCalledWith('channel', {
		id: 'main', type: 'meUpdated', body: {
			...account,
			email: 'alice@example.com',
			emailVerified: true,
			securityKeysList: [{ id: 'key', name: 'Example key', lastUsed: null }],
		},
	});
});
