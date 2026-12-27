/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test } from 'vitest';
import { mock, mockReset } from 'vitest-mock-extended';
import { In } from 'typeorm';
import { PollService } from '@/core/PollService.js';
import { ApDeliverManagerService } from '@/core/activitypub/ApDeliverManagerService.js';
import type { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import type { QueueService } from '@/core/QueueService.js';
import type { RelayService } from '@/core/RelayService.js';
import type { UserEntityService } from '@/core/entities/UserEntityService.js';
import type { FollowingsRepository, MiFollowing, MiNote, MiUser, NotesRepository, UsersRepository } from '@/models/_.js';

describe('poll update delivery', () => {
	const users = mock<UsersRepository>();
	const notes = mock<NotesRepository>();
	const followings = mock<FollowingsRepository>();
	const queue = mock<QueueService>();
	const relays = mock<RelayService>();
	const renderer = mock<ApRendererService>();
	const userEntity = mock<UserEntityService>({
		isLocalUser: (user: MiUser) => user.host === null,
		isRemoteUser: (user: MiUser) => user.host !== null,
	} as UserEntityService);
	const deliver = new ApDeliverManagerService(followings, userEntity, queue);
	const service = new PollService(users, notes, mock(), mock(), userEntity, mock(), relays, mock(), mock(), renderer, deliver);

	const author = mock<MiUser>({ id: 'author', host: null });
	const recipient = mock<MiUser>({
		id: 'recipient',
		host: 'recipient.example',
		uri: 'https://recipient.example/users/recipient',
		inbox: 'https://recipient.example/users/recipient/inbox',
		sharedInbox: 'https://recipient.example/inbox',
	});
	const excludedActor = 'https://follower.example/users/excluded';
	const followerInbox = 'https://follower.example/inbox';
	const followers = 'https://local.example/users/author/followers';
	const publicAudience = 'https://www.w3.org/ns/activitystreams#Public';

	beforeEach(() => {
		for (const dependency of [users, notes, followings, queue, relays, renderer]) mockReset(dependency);
		users.findOneBy.mockResolvedValue(author);
		followings.find.mockResolvedValue([mock<MiFollowing>({ followerSharedInbox: followerInbox })]);
		renderer.renderUpdate.mockImplementation(object => ({ type: 'Update', actor: author.id, object, to: [publicAudience] }));
		renderer.addContext.mockImplementation(object => ({ ...object, id: 'update-id', '@context': [] }));
	});

	test('specified polls without remote recipients do not federate', async () => {
		const local = mock<MiUser>({ id: 'local-recipient', host: null });
		notes.findOneBy.mockResolvedValue(mock<MiNote>({ localOnly: false, visibility: 'specified', visibleUserIds: [local.id], userId: author.id }));
		users.findBy.mockResolvedValue([local]);

		await service.deliverQuestionUpdate('poll');

		expect(queue.deliverMany).not.toHaveBeenCalled();
		expect(relays.deliverToRelays).not.toHaveBeenCalled();
	});

	test('specified polls use only private inboxes and address only selected remote recipients', async () => {
		const visibleUserIds = [recipient.id, 'local-recipient'];
		notes.findOneBy.mockResolvedValue(mock<MiNote>({ localOnly: false, visibility: 'specified', visibleUserIds, userId: author.id }));
		users.findBy.mockResolvedValue([
			recipient,
			mock<MiUser>({ id: 'local-recipient', host: null }),
		]);
		renderer.renderNote.mockResolvedValue({ type: 'Question', to: [recipient.uri!, excludedActor], cc: [] });

		await service.deliverQuestionUpdate('poll');

		expect(users.findBy).toHaveBeenCalledExactlyOnceWith({ id: In(visibleUserIds) });
		expect(queue.deliverMany).toHaveBeenCalledExactlyOnceWith(
			{ id: author.id },
			expect.objectContaining({
				type: 'Update',
				to: [recipient.uri],
				cc: [],
				object: expect.objectContaining({ type: 'Question', to: [recipient.uri], cc: [] }),
			}),
			new Map([[recipient.inbox, false]]),
		);
		expect(followings.find).not.toHaveBeenCalled();
		expect(relays.deliverToRelays).not.toHaveBeenCalled();
	});

	test.each([
		{ visibility: 'followers', to: [followers], cc: [], relay: false },
		{ visibility: 'home', to: [followers], cc: [publicAudience], relay: false },
		{ visibility: 'public', to: [publicAudience], cc: [followers], relay: true },
	] as const)('$visibility polls keep their addressing and relay policy', async ({ visibility, to, cc, relay }) => {
		notes.findOneBy.mockResolvedValue(mock<MiNote>({ localOnly: false, visibility, userId: author.id }));
		renderer.renderNote.mockResolvedValue({ type: 'Question', to: [...to], cc: [...cc] });

		await service.deliverQuestionUpdate('poll');

		const audience = { to, cc };
		expect(queue.deliverMany).toHaveBeenCalledExactlyOnceWith(
			{ id: author.id },
			expect.objectContaining({ ...audience, object: expect.objectContaining(audience) }),
			new Map([[followerInbox, true]]),
		);
		expect(relays.deliverToRelays).toHaveBeenCalledTimes(relay ? 1 : 0);
	});

	test('local-only polls do not federate', async () => {
		notes.findOneBy.mockResolvedValue(mock<MiNote>({ visibility: 'public', localOnly: true, userId: author.id }));

		await service.deliverQuestionUpdate('poll');

		expect(queue.deliverMany).not.toHaveBeenCalled();
		expect(relays.deliverToRelays).not.toHaveBeenCalled();
	});
});
