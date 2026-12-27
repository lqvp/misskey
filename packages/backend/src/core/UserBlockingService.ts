/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { In } from 'typeorm';
import type { DataSource } from 'typeorm';
import { IdService } from '@/core/IdService.js';
import type { MiUser } from '@/models/User.js';
import { MiBlocking } from '@/models/Blocking.js';
import { QueueService } from '@/core/QueueService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DI } from '@/di-symbols.js';
import type { ChatRoomsRepository, ChatRoomInvitationsRepository } from '@/models/_.js';
import { MiFollowing } from '@/models/Following.js';
import { MiFollowRequest } from '@/models/FollowRequest.js';
import { withRelationshipLock } from '@/misc/with-relationship-lock.js';
import Logger from '@/logger.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { UserWebhookService } from '@/core/UserWebhookService.js';
import { bindThis } from '@/decorators.js';
import { CacheService } from '@/core/CacheService.js';
import { UserFollowingService } from '@/core/UserFollowingService.js';
import { UserListService } from '@/core/UserListService.js';

@Injectable()
export class UserBlockingService implements OnModuleInit {
	private logger: Logger;
	private userFollowingService: UserFollowingService;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.chatRoomsRepository)
		private chatRoomsRepository: ChatRoomsRepository,

		@Inject(DI.chatRoomInvitationsRepository)
		private chatRoomInvitationsRepository: ChatRoomInvitationsRepository,

		private cacheService: CacheService,
		private userEntityService: UserEntityService,
		private userListService: UserListService,
		private idService: IdService,
		private queueService: QueueService,
		private globalEventService: GlobalEventService,
		private webhookService: UserWebhookService,
		private apRendererService: ApRendererService,
		private loggerService: LoggerService,
	) {
		this.logger = this.loggerService.getLogger('user-block');
	}

	onModuleInit() {
		this.userFollowingService = this.moduleRef.get('UserFollowingService');
	}

	@bindThis
	public async block(blocker: MiUser, blockee: MiUser, silent = false) {
		await Promise.all([
			// ブロックされたことがリアルタイムで伝わってしまうため、クライアントには通知しない
			this.userListService.removeMemberFromAllLists(blockee, blocker, { notifyClients: false }),
			this.removeRoomInvitations(blocker, blockee),
			this.removeRoomInvitations(blockee, blocker),
		]);

		const { blocking, cancelled, removed } = await withRelationshipLock(this.db, blocker.id, blockee.id, async manager => {
			const blocking = {
				id: this.idService.gen(),
				blocker,
				blockerId: blocker.id,
				blockee,
				blockeeId: blockee.id,
			} satisfies MiBlocking;
			const requests = manager.getRepository(MiFollowRequest);
			const followings = manager.getRepository(MiFollowing);
			const cancelled = [];
			const removed = [];
			for (const [follower, followee] of [[blocker, blockee], [blockee, blocker]]) {
				const request = await requests.findOneBy({ followerId: follower.id, followeeId: followee.id });
				if (request && (await requests.delete(request.id)).affected) {
					cancelled.push({ request, follower, followee });
				}
				const following = await this.userFollowingService.deleteFollowing(followings, follower.id, followee.id);
				if (following) removed.push(following);
			}
			await manager.getRepository(MiBlocking).insert(blocking);
			return { blocking, cancelled, removed };
		});

		for (const { request, follower, followee } of cancelled) {
			this.publishCancelledRequest(request, follower, followee, silent);
		}
		for (const following of removed) {
			this.userFollowingService.publishUnfollowing(following, silent);
		}

		this.cacheService.userBlockingCache.refresh(blocker.id);
		this.cacheService.userBlockedCache.refresh(blockee.id);

		this.globalEventService.publishInternalEvent('blockingCreated', {
			blockerId: blocker.id,
			blockeeId: blockee.id,
		});

		if (this.userEntityService.isLocalUser(blocker) && this.userEntityService.isRemoteUser(blockee)) {
			const content = this.apRendererService.addContext(this.apRendererService.renderBlock(blocking));
			this.queueService.deliver(blocker, content, blockee.inbox, false);
		}
	}

	private publishCancelledRequest(request: MiFollowRequest, follower: MiUser, followee: MiUser, silent: boolean) {
		if (this.userEntityService.isLocalUser(followee)) {
			this.userEntityService.pack(followee, followee, {
				schema: 'MeDetailed',
			}).then(packed => this.globalEventService.publishMainStream(followee.id, 'meUpdated', packed));
		}

		if (this.userEntityService.isLocalUser(follower) && !silent) {
			this.userEntityService.pack(followee, follower, {
				schema: 'UserDetailedNotMe',
			}).then(async packed => {
				this.globalEventService.publishMainStream(follower.id, 'unfollow', packed);
				this.webhookService.enqueueUserWebhook(follower.id, 'unfollow', { user: packed });
			});
		}

		// リモートにフォローリクエストをしていたらUndoFollow送信
		if (this.userEntityService.isLocalUser(follower) && this.userEntityService.isRemoteUser(followee)) {
			const content = this.apRendererService.addContext(this.apRendererService.renderUndo(this.apRendererService.renderFollow(follower, followee, this.apRendererService.getLocalFollowRequestActivityId(request)), follower));
			this.queueService.deliver(follower, content, followee.inbox, false);
		}

		// リモートからフォローリクエストを受けていたらReject送信
		if (this.userEntityService.isRemoteUser(follower) && this.userEntityService.isLocalUser(followee)) {
			const content = this.apRendererService.addContext(this.apRendererService.renderReject(this.apRendererService.renderFollow(follower, followee, request.requestId!), followee));
			this.queueService.deliver(followee, content, follower.inbox, false);
		}
	}

	@bindThis
	private async removeRoomInvitations(roomOwner: MiUser, user: MiUser) {
		const rooms = await this.chatRoomsRepository.find({
			select: { id: true },
			where: { ownerId: roomOwner.id },
		});

		if (rooms.length === 0) {
			return;
		}

		await this.chatRoomInvitationsRepository.delete({
			roomId: In(rooms.map(room => room.id)),
			userId: user.id,
		});
	}

	@bindThis
	public async unblock(blocker: MiUser, blockee: MiUser) {
		const blocking = await withRelationshipLock(this.db, blocker.id, blockee.id, async manager => {
			const blocks = manager.getRepository(MiBlocking);
			const blocking = await blocks.findOneBy({ blockerId: blocker.id, blockeeId: blockee.id });
			if (blocking) await blocks.delete(blocking.id);
			return blocking;
		});
		if (blocking == null) {
			this.logger.warn('ブロック解除がリクエストされましたがブロックしていませんでした');
			return;
		}
		this.publishUnblock(blocking, blocker, blockee);
	}

	public publishUnblock(blocking: MiBlocking, blocker: MiUser, blockee: MiUser) {
		this.cacheService.userBlockingCache.refresh(blocker.id);
		this.cacheService.userBlockedCache.refresh(blockee.id);

		this.globalEventService.publishInternalEvent('blockingDeleted', {
			blockerId: blocker.id,
			blockeeId: blockee.id,
		});

		// deliver if remote bloking
		if (this.userEntityService.isLocalUser(blocker) && this.userEntityService.isRemoteUser(blockee)) {
			const content = this.apRendererService.addContext(this.apRendererService.renderUndo(this.apRendererService.renderBlock({ ...blocking, blocker, blockee }), blocker));
			this.queueService.deliver(blocker, content, blockee.inbox, false);
		}
	}

	@bindThis
	public async checkBlocked(blockerId: MiUser['id'], blockeeId: MiUser['id']): Promise<boolean> {
		return (await this.cacheService.userBlockingCache.fetch(blockerId)).has(blockeeId);
	}
}
