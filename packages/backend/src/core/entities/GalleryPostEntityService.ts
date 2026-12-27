/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { SelectQueryBuilder } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { GalleryLikesRepository, GalleryPostsRepository, MiMeta } from '@/models/_.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiUser } from '@/models/User.js';
import type { MiGalleryPost } from '@/models/GalleryPost.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { UserEntityService } from './UserEntityService.js';
import { DriveFileEntityService } from './DriveFileEntityService.js';

@Injectable()
export class GalleryPostEntityService {
	constructor(
		@Inject(DI.galleryPostsRepository)
		private galleryPostsRepository: GalleryPostsRepository,

		@Inject(DI.galleryLikesRepository)
		private galleryLikesRepository: GalleryLikesRepository,

		@Inject(DI.meta)
		private meta: MiMeta,

		private userEntityService: UserEntityService,
		private driveFileEntityService: DriveFileEntityService,
		private idService: IdService,
	) {
	}

	@bindThis
	public async pack(
		src: MiGalleryPost['id'] | MiGalleryPost,
		me: { id: MiUser['id'] },
	): Promise<Packed<'GalleryPost'>> {
		if (me == null) throw new Error('Gallery post packing requires a viewer.');
		const post = typeof src === 'object' ? src : await this.galleryPostsRepository.findOneByOrFail({ id: src });
		return await this.packVisible(post, me);
	}

	private async packVisible(
		post: MiGalleryPost,
		me: { id: MiUser['id'] } | null,
		hint?: {
			packedUser?: Packed<'UserLite'>
		},
	): Promise<Packed<'GalleryPost'>> {
		const meId = me ? me.id : null;

		return await awaitAll({
			id: post.id,
			createdAt: this.idService.parse(post.id).date.toISOString(),
			updatedAt: post.updatedAt.toISOString(),
			userId: post.userId,
			user: hint?.packedUser ?? this.userEntityService.pack(post.user ?? post.userId, me),
			title: post.title,
			description: post.description,
			fileIds: post.fileIds,
			// TODO: packMany causes N+1 queries
			files: this.driveFileEntityService.packManyByIds(post.fileIds),
			tags: post.tags.length > 0 ? post.tags : undefined,
			isSensitive: post.isSensitive,
			likedCount: post.likedCount,
			isLiked: meId ? await this.galleryLikesRepository.exists({ where: { postId: post.id, userId: meId } }) : undefined,
		});
	}

	@bindThis
	public async packById(id: MiGalleryPost['id'], me: { id: MiUser['id'] } | null) {
		const query = this.galleryPostsRepository.createQueryBuilder('post').where('post.id = :id', { id });
		const post = await this.filterVisibleQuery(query, me).getOne();
		return post ? await this.packVisible(post, me) : null;
	}

	@bindThis
	public async packQuery(query: SelectQueryBuilder<MiGalleryPost>, me: { id: MiUser['id'] } | null) {
		const posts = await this.filterVisibleQuery(query, me).getMany();
		return await this.packVisibleMany(posts, me);
	}

	private filterVisibleQuery(query: SelectQueryBuilder<MiGalleryPost>, me: { id: MiUser['id'] } | null) {
		query.innerJoinAndSelect(`${query.alias}.user`, 'author');
		if (me == null) {
			if (this.meta.ugcVisibilityForVisitor === 'none') return query.andWhere('1 = 0');
			if (this.meta.ugcVisibilityForVisitor === 'local') query.andWhere('author.host IS NULL');
			query.andWhere('author.requireSigninToViewContents = FALSE');
		}
		return query;
	}

	@bindThis
	public async packMany(posts: MiGalleryPost[], me: { id: MiUser['id'] }) {
		if (me == null) throw new Error('Gallery post packing requires a viewer.');
		return await this.packVisibleMany(posts, me);
	}

	private async packVisibleMany(posts: MiGalleryPost[], me: { id: MiUser['id'] } | null) {
		if (posts.length === 0) return [];
		const _users = posts.map(({ user, userId }) => user ?? userId);
		const _userMap = await this.userEntityService.packMany(_users, me)
			.then(users => new Map(users.map(u => [u.id, u])));
		return Promise.all(posts.map(post => this.packVisible(post, me, { packedUser: _userMap.get(post.userId) })));
	}
}

