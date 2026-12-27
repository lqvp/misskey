/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Brackets, In, IsNull } from 'typeorm';
import type { DataSource, Repository } from 'typeorm';
import type { MiLocalUser, MiPartialLocalUser, MiPartialRemoteUser, MiRemoteUser, MiUser } from '@/models/User.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { QueueService } from '@/core/QueueService.js';
import PerUserFollowingChart from '@/core/chart/charts/per-user-following.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { IdService } from '@/core/IdService.js';
import { shouldRequireFollowApprovalByAccountAge } from '@/misc/should-require-follow-approval-by-account-age.js';
import InstanceChart from '@/core/chart/charts/instance.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { UserWebhookService } from '@/core/UserWebhookService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { DI } from '@/di-symbols.js';
import type { FollowingsRepository, FollowRequestsRepository, InstancesRepository, MiMeta, UserProfilesRepository, UsersRepository } from '@/models/_.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { bindThis } from '@/decorators.js';
import { UserBlockingService } from '@/core/UserBlockingService.js';
import { CacheService } from '@/core/CacheService.js';
import type { Config } from '@/config.js';
import { AccountMoveService } from '@/core/AccountMoveService.js';
import { MiBlocking } from '@/models/Blocking.js';
import { MiFollowing } from '@/models/Following.js';
import { MiFollowRequest } from '@/models/FollowRequest.js';
import { MiUserProfile } from '@/models/UserProfile.js';
import { withRelationshipLock } from '@/misc/with-relationship-lock.js';
import { UtilityService } from '@/core/UtilityService.js';
import type { ThinUser } from '@/queue/types.js';
import Logger from '../logger.js';

const logger = new Logger('following/create');

type Local = MiLocalUser | {
	id: MiLocalUser['id'];
	host: MiLocalUser['host'];
	uri: MiLocalUser['uri']
};
type Remote = MiRemoteUser | {
	id: MiRemoteUser['id'];
	host: MiRemoteUser['host'];
	uri: MiRemoteUser['uri'];
	inbox: MiRemoteUser['inbox'];
};
type Both = Local | Remote;
type FollowParticipant = Pick<MiUser, 'id' | 'host' | 'uri' | 'inbox' | 'sharedInbox'>;

@Injectable()
export class UserFollowingService implements OnModuleInit {
	private userBlockingService: UserBlockingService;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.userProfilesRepository)
		private userProfilesRepository: UserProfilesRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.followRequestsRepository)
		private followRequestsRepository: FollowRequestsRepository,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		private cacheService: CacheService,
		private utilityService: UtilityService,
		private userEntityService: UserEntityService,
		private idService: IdService,
		private queueService: QueueService,
		private globalEventService: GlobalEventService,
		private notificationService: NotificationService,
		private federatedInstanceService: FederatedInstanceService,
		private webhookService: UserWebhookService,
		private apRendererService: ApRendererService,
		private accountMoveService: AccountMoveService,
		private perUserFollowingChart: PerUserFollowingChart,
		private instanceChart: InstanceChart,
	) {
	}

	onModuleInit() {
		this.userBlockingService = this.moduleRef.get('UserBlockingService');
	}

	@bindThis
	public async deliverAccept(follower: MiRemoteUser, followee: MiPartialLocalUser, requestId?: string) {
		const content = this.apRendererService.addContext(this.apRendererService.renderAccept(this.apRendererService.renderFollow(follower, followee, requestId), followee));
		this.queueService.deliver(followee, content, follower.inbox, false);
	}

	@bindThis
	public async follow(
		_follower: ThinUser,
		_followee: ThinUser,
		{ requestId, silent = false, withReplies }: {
			requestId?: string,
			silent?: boolean,
			withReplies?: boolean,
		} = {},
	): Promise<void> {
		/**
		 * 必ず最新のユーザー情報を取得する
		 */
		const [follower, followee] = await Promise.all([
			this.usersRepository.findOneByOrFail({ id: _follower.id }),
			this.usersRepository.findOneByOrFail({ id: _followee.id }),
		]) as [MiLocalUser | MiRemoteUser, MiLocalUser | MiRemoteUser];

		if (this.userEntityService.isRemoteUser(follower) && this.userEntityService.isRemoteUser(followee)) {
			// What?
			throw new Error('Remote user cannot follow remote user.');
		}

		const pair = { followerId: follower.id, followeeId: followee.id };
		const remoteInbound = this.userEntityService.isRemoteUser(follower) && this.userEntityService.isLocalUser(followee);
		let moveAutoAccept: boolean | undefined;

		for (;;) {
			const afterCommit = await withRelationshipLock(this.db, follower.id, followee.id, async manager => {
				const blocks = manager.getRepository(MiBlocking);
				const followings = manager.getRepository(MiFollowing);
				const [blocking, blocked] = await Promise.all([
					blocks.findOneBy({ blockerId: follower.id, blockeeId: followee.id }),
					blocks.existsBy({ blockerId: followee.id, blockeeId: follower.id }),
				]);

				if (remoteInbound && blocked) {
					return () => {
						const content = this.apRendererService.addContext(this.apRendererService.renderReject(this.apRendererService.renderFollow(follower, followee, requestId), followee));
						this.queueService.deliver(followee, content, follower.inbox, false);
					};
				}
				if (blocking && !remoteInbound) throw new IdentifiableError('710e8fb0-b8c3-4922-be49-d5d93d8e6a6e', 'blocking');
				if (blocked) throw new IdentifiableError('3338392a-f764-498d-8855-db939dcf8c48', 'blocked');

				const alreadyFollowing = await followings.existsBy(pair);
				if (alreadyFollowing && !remoteInbound) {
					throw new IdentifiableError('ec3f65c0-a9d1-47d9-8791-b2e7b9dcdced', 'already following');
				}

				// A remote Follow supersedes a block previously sent by that
				// remote follower. A block by the local followee always wins.
				if (alreadyFollowing) {
					if (blocking) await blocks.delete(blocking.id);
					// Keep future Rejects tied to the latest remote Follow.
					if (requestId != null) await followings.update(pair, { requestId });
					return async () => {
						if (blocking) this.userBlockingService.publishUnblock(blocking, follower, followee);
						if (remoteInbound) await this.deliverAccept(follower, followee, requestId);
					};
				}

				const followeeProfile = await manager.getRepository(MiUserProfile).findOneByOrFail({ userId: followee.id });
				const requiresApprovalByAccountAge = this.userEntityService.isLocalUser(followee) && shouldRequireFollowApprovalByAccountAge(
					followeeProfile,
					this.userEntityService.isRemoteUser(follower),
					// For remote users, the ID records when this server first discovered them.
					this.idService.parse(follower.id).date,
				);
				// フォロー対象が鍵アカウントである or
				// フォロー対象の設定でフォロワーのアカウント作成後の期間が不足している or
				// フォロワーがBotであり、フォロー対象がBotからのフォローに慎重である or
				// フォロワーがローカルユーザーであり、フォロー対象がリモートユーザーである or
				// フォロワーがローカルユーザーであり、フォロー対象がサイレンスされているサーバーである
				// 上記のいずれかに当てはまる場合はすぐフォローせずにフォローリクエストを発行しておく
				const needsApproval = (
					followee.isLocked ||
					requiresApprovalByAccountAge ||
					(followeeProfile.carefulBot && follower.isBot) ||
					(this.userEntityService.isLocalUser(follower) && this.userEntityService.isRemoteUser(followee) && process.env.FORCE_FOLLOW_REMOTE_USER_FOR_TESTING !== 'true') ||
					(this.userEntityService.isLocalUser(followee) && this.userEntityService.isRemoteUser(follower) && this.utilityService.isSilencedHost(this.meta.silencedHosts, follower.host))
				);

				const autoAccept = needsApproval && this.userEntityService.isLocalUser(followee) &&
					followeeProfile.autoAcceptFollowed && await followings.existsBy({ followerId: followee.id, followeeId: follower.id });
				if (needsApproval && !autoAccept && followee.isLocked && moveAutoAccept === undefined) {
					// Account move verification may fetch remote actors. Release the
					// lock and recheck the pair after that verification completes.
					return null;
				}

				if (blocking) await blocks.delete(blocking.id);

				if (needsApproval && !autoAccept && !moveAutoAccept) {
					if (follower.id === followee.id) return;
					const requests = manager.getRepository(MiFollowRequest);
					await requests.delete(pair);
					const request = {
						id: this.idService.gen(),
						...pair,
						requestId,
						withReplies,
						...this.followingEndpoints(follower, followee),
					};
					await requests.insert(request);
					return () => {
						if (blocking) this.userBlockingService.publishUnblock(blocking, follower, followee);
						this.publishFollowRequest(follower, followee, request.id, requestId);
					};
				}

				const inserted = await this.insertFollowingDoc(followings, followee, follower, withReplies, requestId ?? null);
				await manager.getRepository(MiFollowRequest).delete(pair);
				return async () => {
					if (blocking) this.userBlockingService.publishUnblock(blocking, follower, followee);
					if (inserted) await this.publishFollowing(followee, follower, silent);
					if (remoteInbound) await this.deliverAccept(follower, followee, requestId);
				};
			});

			if (afterCommit !== null) {
				await afterCommit?.();
				return;
			}

			moveAutoAccept = !!(await this.accountMoveService.validateAlsoKnownAs(
				follower,
				(oldSrc, newSrc) => this.followingsRepository.existsBy({ followeeId: followee.id, followerId: newSrc.id }),
				true,
			));
		}
	}

	private followingEndpoints(follower: FollowParticipant, followee: FollowParticipant) {
		return {
			followerHost: follower.host,
			followerInbox: this.userEntityService.isRemoteUser(follower) ? follower.inbox : null,
			followerSharedInbox: this.userEntityService.isRemoteUser(follower) ? follower.sharedInbox : null,
			followeeHost: followee.host,
			followeeInbox: this.userEntityService.isRemoteUser(followee) ? followee.inbox : null,
			followeeSharedInbox: this.userEntityService.isRemoteUser(followee) ? followee.sharedInbox : null,
		};
	}

	private async insertFollowingDoc(
		followings: Repository<MiFollowing>,
		followee: FollowParticipant,
		follower: FollowParticipant,
		withReplies?: boolean,
		requestId: string | null = null,
	): Promise<boolean> {
		if (follower.id === followee.id) return false;
		const pair = { followerId: follower.id, followeeId: followee.id };
		const alreadyFollowed = this.userEntityService.isRemoteUser(follower) && this.userEntityService.isLocalUser(followee) &&
			await followings.existsBy(pair);

		if (!alreadyFollowed) {
			await followings.insert({
				id: this.idService.gen(),
				...pair,
				withReplies,
				requestId,
				...this.followingEndpoints(follower, followee),
			});
		}
		return !alreadyFollowed;
	}

	private async publishFollowing(followee: FollowParticipant, follower: FollowParticipant, silent = false): Promise<void> {
		this.cacheService.userFollowingsCache.refresh(follower.id);

		// 通知を作成
		if (follower.host === null) {
			const profile = await this.cacheService.userProfileCache.fetch(followee.id);

			this.notificationService.createNotification(follower.id, 'followRequestAccepted', {
				message: profile.followedMessage,
			}, followee.id);
		}

		this.globalEventService.publishInternalEvent('follow', { followerId: follower.id, followeeId: followee.id });

		const [followeeUser, followerUser] = await Promise.all([
			this.usersRepository.findOneByOrFail({ id: followee.id }),
			this.usersRepository.findOneByOrFail({ id: follower.id }),
		]);

		// Neither followee nor follower has moved.
		if (!followeeUser.movedToUri && !followerUser.movedToUri) {
			//#region Increment counts
			await Promise.all([
				this.usersRepository.increment({ id: follower.id }, 'followingCount', 1),
				this.usersRepository.increment({ id: followee.id }, 'followersCount', 1),
			]);
			//#endregion

			//#region Update instance stats
			if (this.meta.enableStatsForFederatedInstances) {
				if (this.userEntityService.isRemoteUser(follower) && this.userEntityService.isLocalUser(followee)) {
					this.federatedInstanceService.fetchOrRegister(follower.host).then(async i => {
						this.instancesRepository.increment({ id: i.id }, 'followingCount', 1);
						if (this.meta.enableChartsForFederatedInstances) {
							this.instanceChart.updateFollowing(i.host, true);
						}
					});
				} else if (this.userEntityService.isLocalUser(follower) && this.userEntityService.isRemoteUser(followee)) {
					this.federatedInstanceService.fetchOrRegister(followee.host).then(async i => {
						this.instancesRepository.increment({ id: i.id }, 'followersCount', 1);
						if (this.meta.enableChartsForFederatedInstances) {
							this.instanceChart.updateFollowers(i.host, true);
						}
					});
				}
			}
			//#endregion

			this.perUserFollowingChart.update(follower, followee, true);
		}

		if (this.userEntityService.isLocalUser(follower) && !silent) {
			// Publish follow event
			this.userEntityService.pack(followee.id, follower, {
				schema: 'UserDetailedNotMe',
			}).then(async packed => {
				this.globalEventService.publishMainStream(follower.id, 'follow', packed);
				this.webhookService.enqueueUserWebhook(follower.id, 'follow', { user: packed });
			});
		}

		// Publish followed event
		if (this.userEntityService.isLocalUser(followee)) {
			this.userEntityService.pack(follower.id, followee).then(async packed => {
				this.globalEventService.publishMainStream(followee.id, 'followed', packed);
				this.webhookService.enqueueUserWebhook(followee.id, 'followed', { user: packed });
			});

			// 通知を作成
			this.notificationService.createNotification(followee.id, 'follow', {
			}, follower.id);
		}
	}

	@bindThis
	public async unfollow(
		follower: {
			id: MiUser['id']; host: MiUser['host']; uri: MiUser['host']; inbox: MiUser['inbox']; sharedInbox: MiUser['sharedInbox'];
		},
		followee: {
			id: MiUser['id']; host: MiUser['host']; uri: MiUser['host']; inbox: MiUser['inbox']; sharedInbox: MiUser['sharedInbox'];
		},
		silent = false,
	): Promise<void> {
		const following = await this.deleteFollowing(this.followingsRepository, follower.id, followee.id);
		if (!following) {
			logger.warn('フォロー解除がリクエストされましたがフォローしていませんでした');
			return;
		}
		this.publishUnfollowing(following, silent);
	}

	public async deleteFollowing(repo: Repository<MiFollowing>, followerId: string, followeeId: string) {
		const following = await repo.findOne({
			relations: { follower: true, followee: true },
			where: { followerId, followeeId },
		});
		if (!following?.follower || !following.followee) return null;
		const { affected } = await repo.delete(following.id);
		return affected ? { ...following, follower: following.follower, followee: following.followee } : null;
	}

	public publishUnfollowing(following: MiFollowing & { follower: MiUser; followee: MiUser }, silent = false) {
		const { follower, followee } = following;

		this.cacheService.userFollowingsCache.refresh(follower.id);

		this.decrementFollowing(following.follower, following.followee);

		if (!silent && this.userEntityService.isLocalUser(follower)) {
			// Publish unfollow event
			this.userEntityService.pack(followee.id, follower, {
				schema: 'UserDetailedNotMe',
			}).then(async packed => {
				this.globalEventService.publishMainStream(follower.id, 'unfollow', packed);
				this.webhookService.enqueueUserWebhook(follower.id, 'unfollow', { user: packed });
			});
		}

		if (this.userEntityService.isLocalUser(follower) && this.userEntityService.isRemoteUser(followee)) {
			const content = this.apRendererService.addContext(this.apRendererService.renderUndo(this.apRendererService.renderFollow(follower as MiPartialLocalUser, followee as MiPartialRemoteUser, following.requestId ?? undefined), follower));
			this.queueService.deliver(follower, content, followee.inbox, false);
		}

		if (this.userEntityService.isLocalUser(followee) && this.userEntityService.isRemoteUser(follower)) {
			// local user has null host
			const content = this.apRendererService.addContext(this.apRendererService.renderReject(this.apRendererService.renderFollow(follower as MiPartialRemoteUser, followee as MiPartialLocalUser, following.requestId ?? undefined), followee));
			this.queueService.deliver(followee, content, follower.inbox, false);
		}
	}

	@bindThis
	private async decrementFollowing(
		follower: MiUser,
		followee: MiUser,
	): Promise<void> {
		this.globalEventService.publishInternalEvent('unfollow', { followerId: follower.id, followeeId: followee.id });

		// Neither followee nor follower has moved.
		if (!follower.movedToUri && !followee.movedToUri) {
			//#region Decrement following / followers counts
			await Promise.all([
				this.usersRepository.decrement({ id: follower.id }, 'followingCount', 1),
				this.usersRepository.decrement({ id: followee.id }, 'followersCount', 1),
			]);
			//#endregion

			//#region Update instance stats
			if (this.meta.enableStatsForFederatedInstances) {
				if (this.userEntityService.isRemoteUser(follower) && this.userEntityService.isLocalUser(followee)) {
					this.federatedInstanceService.fetchOrRegister(follower.host).then(async i => {
						this.instancesRepository.decrement({ id: i.id }, 'followingCount', 1);
						if (this.meta.enableChartsForFederatedInstances) {
							this.instanceChart.updateFollowing(i.host, false);
						}
					});
				} else if (this.userEntityService.isLocalUser(follower) && this.userEntityService.isRemoteUser(followee)) {
					this.federatedInstanceService.fetchOrRegister(followee.host).then(async i => {
						this.instancesRepository.decrement({ id: i.id }, 'followersCount', 1);
						if (this.meta.enableChartsForFederatedInstances) {
							this.instanceChart.updateFollowers(i.host, false);
						}
					});
				}
			}
			//#endregion

			this.perUserFollowingChart.update(follower, followee, false);
		} else {
			// Adjust following/followers counts
			for (const user of [follower, followee]) {
				if (user.movedToUri) continue; // No need to update if the user has already moved.

				const nonMovedFollowees = await this.followingsRepository.count({
					relations: {
						followee: true,
					},
					where: {
						followerId: user.id,
						followee: {
							movedToUri: IsNull(),
						},
					},
				});
				const nonMovedFollowers = await this.followingsRepository.count({
					relations: {
						follower: true,
					},
					where: {
						followeeId: user.id,
						follower: {
							movedToUri: IsNull(),
						},
					},
				});
				await this.usersRepository.update(
					{ id: user.id },
					{ followingCount: nonMovedFollowees, followersCount: nonMovedFollowers },
				);
			}

			// TODO: adjust charts
		}
	}

	private publishFollowRequest(follower: MiUser, followee: MiUser, id: string, requestId?: string): void {
		// Publish receiveRequest event
		if (this.userEntityService.isLocalUser(followee)) {
			this.userEntityService.pack(follower.id, followee).then(packed => this.globalEventService.publishMainStream(followee.id, 'receiveFollowRequest', packed));

			this.userEntityService.pack(followee.id, followee, {
				schema: 'MeDetailed',
			}).then(packed => this.globalEventService.publishMainStream(followee.id, 'meUpdated', packed));

			// 通知を作成
			this.notificationService.createNotification(followee.id, 'receiveFollowRequest', {
			}, follower.id);
		}

		if (this.userEntityService.isLocalUser(follower) && this.userEntityService.isRemoteUser(followee)) {
			const content = this.apRendererService.addContext(this.apRendererService.renderFollow(follower as MiPartialLocalUser, followee as MiPartialRemoteUser, requestId ?? `${this.config.url}/follows/${id}`));
			this.queueService.deliver(follower, content, followee.inbox, false);
		}
	}

	@bindThis
	public async cancelFollowRequest(
		followee: {
			id: MiUser['id']; host: MiUser['host']; uri: MiUser['host']; inbox: MiUser['inbox']
		},
		follower: {
			id: MiUser['id']; host: MiUser['host']; uri: MiUser['host']
		},
	): Promise<void> {
		const request = await this.followRequestsRepository.findOneBy({
			followeeId: followee.id,
			followerId: follower.id,
		});

		if (this.userEntityService.isRemoteUser(followee)) {
			const followActivityId = request != null ? this.apRendererService.getLocalFollowRequestActivityId(request) : undefined;
			const content = this.apRendererService.addContext(this.apRendererService.renderUndo(this.apRendererService.renderFollow(follower as MiPartialLocalUser | MiPartialRemoteUser, followee as MiPartialRemoteUser, followActivityId), follower));

			if (this.userEntityService.isLocalUser(follower)) { // 本来このチェックは不要だけどTSに怒られるので
				this.queueService.deliver(follower, content, followee.inbox, false);
			}
		}

		if (request == null) {
			throw new IdentifiableError('17447091-ce07-46dd-b331-c1fd4f15b1e7', 'request not found');
		}

		await this.followRequestsRepository.delete({
			followeeId: followee.id,
			followerId: follower.id,
		});

		this.userEntityService.pack(followee.id, followee, {
			schema: 'MeDetailed',
		}).then(packed => this.globalEventService.publishMainStream(followee.id, 'meUpdated', packed));
	}

	@bindThis
	public async acceptFollowRequest(
		followee: {
			id: MiUser['id']; host: MiUser['host']; uri: MiUser['host']; inbox: MiUser['inbox']; sharedInbox: MiUser['sharedInbox'];
		},
		follower: MiUser,
	): Promise<void> {
		const { request, inserted } = await withRelationshipLock(this.db, follower.id, followee.id, async manager => {
			const pair = { followerId: follower.id, followeeId: followee.id };
			const requests = manager.getRepository(MiFollowRequest);
			const request = await requests.findOneBy(pair);
			const blocked = await manager.getRepository(MiBlocking).existsBy([
				{ blockerId: follower.id, blockeeId: followee.id },
				{ blockerId: followee.id, blockeeId: follower.id },
			]);
			if (request == null || blocked || !(await requests.delete(request.id)).affected) {
				throw new IdentifiableError('8884c2dd-5795-4ac9-b27e-6a01d38190f9', 'No follow request.');
			}

			// Keep the original Follow activity ID for Undo and Reject.
			const followActivityId = this.userEntityService.isLocalUser(follower) && this.userEntityService.isRemoteUser(followee)
				? this.apRendererService.getLocalFollowRequestActivityId(request)
				: request.requestId;
			const inserted = await this.insertFollowingDoc(manager.getRepository(MiFollowing), followee, follower, request.withReplies, followActivityId);
			return { request, inserted };
		});

		if (inserted) await this.publishFollowing(followee, follower);

		if (this.userEntityService.isRemoteUser(follower) && this.userEntityService.isLocalUser(followee)) {
			this.deliverAccept(follower, followee as MiPartialLocalUser, request.requestId ?? undefined);
		}

		this.userEntityService.pack(followee.id, followee, {
			schema: 'MeDetailed',
		}).then(packed => this.globalEventService.publishMainStream(followee.id, 'meUpdated', packed));
	}

	@bindThis
	public async acceptAllFollowRequests(
		user: Pick<MiLocalUser, 'id' | 'host' | 'uri' | 'inbox' | 'sharedInbox'>,
	): Promise<void> {
		const requests = await this.followRequestsRepository.find({
			select: { followerId: true, follower: true },
			where: { followeeId: user.id },
			relations: { follower: true },
		});
		if (requests.length === 0) {
			return;
		}

		// フォローを受ける側がリクエストを送ってきた側を既にフォローしているか確認するため、下記を取得する
		// - フォローを受ける側のユーザプロファイル
		// - フォローを送る側のユーザ情報一覧
		const profile = await this.userProfilesRepository.findOneByOrFail({ userId: user.id });
		const followed = profile.autoAcceptFollowed
			? await this.followingsRepository.find({
				select: { followeeId: true },
				where: { followerId: user.id, followeeId: In(requests.map(request => request.followerId)) },
			})
			: [];
		const followedIds = new Set(followed.map(following => following.followeeId));

		for (const request of requests) {
			const follower = request.follower;
			if (follower == null) {
				continue;
			}

			if (shouldRequireFollowApprovalByAccountAge(
				profile,
				this.userEntityService.isRemoteUser(follower),
				this.idService.parse(follower.id).date,
			)) {
				if (!followedIds.has(follower.id)) {
					// フォロー承認が必要（自動承認されるべきではない）と判断され、かつ
					// まだフォローしていない相手からのリクエストは自動承認せずスキップする
					continue;
				}
			}

			try {
				await this.acceptFollowRequest(user, follower);
			} catch (err) {
				// 処理中に取り消されたリクエストはスキップする。
				if (!(err instanceof IdentifiableError) || err.id !== '8884c2dd-5795-4ac9-b27e-6a01d38190f9') {
					throw err;
				}
			}
		}
	}

	/**
	 * API following/request/reject
	 */
	@bindThis
	public async rejectFollowRequest(user: Local, follower: Both): Promise<void> {
		if (this.userEntityService.isRemoteUser(follower)) {
			this.deliverReject(user, follower);
		}

		await this.removeFollowRequest(user, follower);

		if (this.userEntityService.isLocalUser(follower)) {
			this.publishUnfollow(user, follower);
		}
	}

	/**
	 * API following/reject
	 */
	@bindThis
	public async rejectFollow(user: Local, follower: Both): Promise<void> {
		if (this.userEntityService.isRemoteUser(follower)) {
			this.deliverReject(user, follower);
		}

		await this.removeFollow(user, follower);

		if (this.userEntityService.isLocalUser(follower)) {
			this.publishUnfollow(user, follower);
		}
	}

	/**
	 * AP Reject/Follow
	 */
	@bindThis
	public async remoteReject(actor: Remote, follower: Local): Promise<void> {
		await this.removeFollowRequest(actor, follower);
		await this.removeFollow(actor, follower);
		this.publishUnfollow(actor, follower);
	}

	/**
	 * Remove follow request record
	 */
	@bindThis
	private async removeFollowRequest(followee: Both, follower: Both): Promise<void> {
		const request = await this.followRequestsRepository.findOneBy({
			followeeId: followee.id,
			followerId: follower.id,
		});

		if (!request) return;

		await this.followRequestsRepository.delete(request.id);
	}

	/**
	 * Remove follow record
	 */
	@bindThis
	private async removeFollow(followee: Both, follower: Both): Promise<void> {
		const following = await this.followingsRepository.findOne({
			relations: {
				followee: true,
				follower: true,
			},
			where: {
				followeeId: followee.id,
				followerId: follower.id,
			},
		});

		if (!following || !following.followee || !following.follower) return;

		await this.followingsRepository.delete(following.id);

		this.decrementFollowing(following.follower, following.followee);
	}

	/**
	 * Deliver Reject to remote
	 */
	@bindThis
	private async deliverReject(followee: Local, follower: Remote): Promise<void> {
		const [request, following] = await Promise.all([
			this.followRequestsRepository.findOneBy({
				followeeId: followee.id,
				followerId: follower.id,
			}),
			this.followingsRepository.findOneBy({
				followeeId: followee.id,
				followerId: follower.id,
			}),
		]);

		const followActivityId = request?.requestId ?? following?.requestId ?? undefined;
		const content = this.apRendererService.addContext(this.apRendererService.renderReject(this.apRendererService.renderFollow(follower, followee, followActivityId), followee));
		this.queueService.deliver(followee, content, follower.inbox, false);
	}

	/**
	 * Publish unfollow to local
	 */
	@bindThis
	private async publishUnfollow(followee: Both, follower: Local): Promise<void> {
		const packedFollowee = await this.userEntityService.pack(followee.id, follower, {
			schema: 'UserDetailedNotMe',
		});

		this.globalEventService.publishMainStream(follower.id, 'unfollow', packedFollowee);
		this.webhookService.enqueueUserWebhook(follower.id, 'unfollow', { user: packedFollowee });
	}

	@bindThis
	public getFollowees(userId: MiUser['id']) {
		return this.followingsRepository.createQueryBuilder('following')
			.select('following.followeeId')
			.where('following.followerId = :followerId', { followerId: userId })
			.getMany();
	}

	@bindThis
	public isFollowing(followerId: MiUser['id'], followeeId: MiUser['id']) {
		return this.followingsRepository.exists({
			where: {
				followerId,
				followeeId,
			},
		});
	}

	@bindThis
	public async isMutual(aUserId: MiUser['id'], bUserId: MiUser['id']) {
		const count = await this.followingsRepository.createQueryBuilder('following')
			.where(new Brackets(qb => {
				qb.where('following.followerId = :aUserId', { aUserId })
					.andWhere('following.followeeId = :bUserId', { bUserId });
			}))
			.orWhere(new Brackets(qb => {
				qb.where('following.followerId = :bUserId', { bUserId })
					.andWhere('following.followeeId = :aUserId', { aUserId });
			}))
			.getCount();

		return count === 2;
	}
}
