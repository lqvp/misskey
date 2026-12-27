/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { UtilityService } from '@/core/UtilityService.js';
import { ApNoteService } from '@/core/activitypub/models/ApNoteService.js';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';

const utility = new UtilityService(
	{ host: 'local.example:8443' } as never,
	{ federation: 'all', blockedHosts: ['blocked.example'] } as never,
);

describe('ActivityPub authorities', () => {
	test('normalizes IDNA and default HTTPS ports without dropping a nondefault port', () => {
		expect(utility.extractDbHost('https://BÜCHER.example:443/note')).toBe('xn--bcher-kva.example');
		expect(utility.extractDbHost('https://BÜCHER.example:80/note')).toBe('xn--bcher-kva.example:80');
		expect(utility.punyHost('https://[2001:db8::1]:8443/note')).toBe('[2001:db8::1]:8443');
		expect(() => utility.extractDbHost('urn:example:note')).toThrow();
	});

	test('uses the full local authority and still enforces domain blocks on all ports', () => {
		expect(utility.isUriLocal('https://local.example:8443/note')).toBe(true);
		expect(utility.isUriLocal('https://local.example:9443/note')).toBe(false);
		expect(utility.isFederationAllowedUri('https://sub.blocked.example:8443/note')).toBe(false);
	});

	test('requires a note and its attributed author to share the same authority', () => {
		const service = new ApNoteService(
			{} as never, {} as never, {} as never, {} as never, {} as never,
			{} as never, {} as never, {} as never, {} as never, utility,
			{} as never, {} as never, {} as never, {} as never, {} as never,
			{} as never, {} as never, {} as never, { logger: {} } as never,
		);
		const id = 'https://remote.example:8443/notes/1';
		expect(service.validateNote({
			type: 'Note', id, attributedTo: 'https://REMOTE.example:8443/users/author',
		}, id)).toBeNull();
		expect(service.validateNote({
			type: 'Note', id, attributedTo: 'https://remote.example:9443/users/author',
		}, id)).toBeInstanceOf(Error);
	});

	test('looks up remote emoji by full authority and ignores empty namespaces', async () => {
		const findOneBy = vi.fn().mockResolvedValue({ publicUrl: 'https://media.example/emoji.png' });
		const service = Object.assign(Object.create(CustomEmojiService.prototype) as CustomEmojiService, {
			utilityService: utility,
			emojisRepository: { findOneBy },
			emojisCache: { fetch: (_key: string, fetcher: () => unknown) => fetcher() },
		});

		await expect(service.populateEmoji('wave', 'remote.example:8443')).resolves.toBe('https://media.example/emoji.png');
		await expect(service.populateEmoji('wave@remote.example:9443', null)).resolves.toBe('https://media.example/emoji.png');
		await expect(service.populateEmoji('wave', '')).resolves.toBeNull();
		expect(findOneBy.mock.calls).toEqual([
			[{ name: 'wave', host: 'remote.example:8443' }],
			[{ name: 'wave', host: 'remote.example:9443' }],
		]);
	});

	test('imports emoji into the actor authority and rejects empty namespaces', async () => {
		const findBy = vi.fn().mockResolvedValue([]);
		const insertOne = vi.fn().mockImplementation(async emoji => emoji);
		const service = Object.assign(Object.create(ApNoteService.prototype) as ApNoteService, {
			utilityService: utility,
			emojisRepository: { findBy, insertOne },
			idService: { gen: () => 'emoji-id' },
			logger: { info: vi.fn() },
		});

		const tag = { type: 'Emoji', name: ':wave:', icon: { type: 'Image', url: 'https://media.example/wave.png' } };
		await expect(service.extractEmojis(tag, 'remote.example:8443')).resolves.toMatchObject([{ host: 'remote.example:8443', name: 'wave' }]);
		await expect(service.extractEmojis(tag, '')).resolves.toEqual([]);
		expect(findBy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ host: 'remote.example:8443' }));
		expect(insertOne).toHaveBeenCalledTimes(1);
	});
});
