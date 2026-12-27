/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import * as Reversi from 'misskey-reversi';
import { ReversiService } from '@/core/ReversiService.js';
import type { MiReversiGame, MiUser, ReversiGamesRepository } from '@/models/_.js';
import type { SelectQueryBuilder, UpdateQueryBuilder } from 'typeorm';

describe('Reversi timeout', () => {
	const redis = mock<ConstructorParameters<typeof ReversiService>[1]>();
	const repository = mock<ReversiGamesRepository>();
	const query = mock<SelectQueryBuilder<MiReversiGame>>();
	const update = mock<UpdateQueryBuilder<MiReversiGame>>();
	const service = new ReversiService(mock(), redis, repository, mock(), mock(), mock(), mock(), mock());
	const player = mock<MiUser>({ id: 'player1' });
	const opponent = mock<MiUser>({ id: 'player2' });
	const gameId = 'game1';
	const now = Date.UTC(2026, 0, 1);
	const game = mock<MiReversiGame>({
		id: gameId,
		user1Id: player.id,
		user2Id: opponent.id,
		black: 1,
		map: Reversi.maps.eighteight.data,
		isLlotheo: false,
		canPutEverywhere: false,
		loopedBoard: false,
		isStarted: true,
		isEnded: false,
		startedAt: new Date(now - 20_000),
		timeLimitForEachTurn: 10,
		logs: [],
	});

	beforeEach(() => {
		vi.spyOn(Date, 'now').mockReturnValue(now);
		repository.createQueryBuilder.mockClear().mockReturnValue(query);
		query.update.mockReturnValue(update);
		update.set.mockClear().mockReturnValue(update);
		update.where.mockReturnValue(update);
		update.returning.mockReturnValue(update);
		update.execute.mockResolvedValue({ raw: [{ ...game, isEnded: true }], generatedMaps: [] });
		redis.exists.mockResolvedValue(0);
	});

	test.each([
		{ name: 'pending match', state: { isStarted: false, startedAt: null }, caller: player },
		{ name: 'ended match', state: { isEnded: true }, caller: player },
		{ name: 'spectator claim', state: {}, caller: mock<MiUser>({ id: 'spectator' }) },
		{ name: 'unset turn limit', state: { timeLimitForEachTurn: 0 }, caller: player },
		{ name: 'first turn still in progress', state: { startedAt: new Date(now - 1000) }, caller: player },
		{
			name: 'move reset the turn clock',
			state: { logs: Reversi.Serializer.serializeLogs([{ player: true, operation: 'put', pos: 19, time: now - 1000 }]) },
			caller: player,
		},
	])('does not persist a timeout for $name', async ({ state, caller }) => {
		vi.spyOn(service, 'get').mockResolvedValue({ ...game, ...state });

		await service.checkTimeout(gameId, caller);

		expect(repository.createQueryBuilder).not.toHaveBeenCalled();
	});

	test('keeps an active game open while its Redis timer remains', async () => {
		vi.spyOn(service, 'get').mockResolvedValue(game);
		redis.exists.mockResolvedValue(1);

		await service.checkTimeout(gameId, player);

		expect(repository.createQueryBuilder).not.toHaveBeenCalled();
	});

	test('records a timeout loss for the player whose turn expired', async () => {
		vi.spyOn(service, 'get').mockResolvedValue(game);

		await service.checkTimeout(gameId, opponent);

		expect(update.set).toHaveBeenCalledWith(expect.objectContaining({
			isEnded: true,
			winnerId: opponent.id,
			timeoutUserId: player.id,
		}));
	});
});
