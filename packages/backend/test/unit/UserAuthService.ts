/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { GlobalModule } from '@/GlobalModule.js';
import { IdService } from '@/core/IdService.js';
import { UserAuthService } from '@/core/UserAuthService.js';
import { DI } from '@/di-symbols.js';
import type { MiUserProfile, UserProfilesRepository, UsersRepository } from '@/models/_.js';

describe('UserAuthService backup codes', () => {
	let app: TestingModule;
	let service: UserAuthService;
	let profiles: UserProfilesRepository;
	let userId: MiUserProfile['userId'];
	let profile: MiUserProfile;

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule],
			providers: [IdService, UserAuthService],
		}).compile();
		service = app.get(UserAuthService);
		profiles = app.get<UserProfilesRepository>(DI.userProfilesRepository);

		userId = app.get(IdService).gen();
		await app.get<UsersRepository>(DI.usersRepository).insert({
			id: userId,
			username: 'alice',
			usernameLower: 'alice',
		});
		await profiles.insert({ userId });
	});

	afterAll(async () => {
		await app?.close();
	});

	beforeEach(async () => {
		await profiles.update(userId, { twoFactorEnabled: true, twoFactorBackupSecret: ['first', 'second'] });
		profile = await profiles.findOneByOrFail({ userId });
	});

	test('accepts a backup code only once when requests share a profile snapshot', async () => {
		const results = await Promise.allSettled([
			service.twoFactorAuthenticate(profile, 'first'),
			service.twoFactorAuthenticate(profile, 'first'),
		]);

		expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
		expect((await profiles.findOneByOrFail({ userId })).twoFactorBackupSecret).toEqual(['second']);
	});

	test('preserves both removals when requests use different backup codes', async () => {
		await Promise.all([
			service.twoFactorAuthenticate(profile, 'first'),
			service.twoFactorAuthenticate(profile, 'second'),
		]);

		expect((await profiles.findOneByOrFail({ userId })).twoFactorBackupSecret).toEqual([]);
	});
});
