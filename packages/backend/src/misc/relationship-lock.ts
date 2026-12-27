/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { EntityManager } from 'typeorm';

export function withRelationshipLock<T>(
	manager: EntityManager,
	firstId: string,
	secondId: string,
	work: (manager: EntityManager) => Promise<T>,
): Promise<T> {
	// Both directions share a lock. READ COMMITTED takes a new snapshot after waiting.
	const key = 'relationship:' + JSON.stringify([firstId, secondId].sort());
	return manager.transaction('READ COMMITTED', async transaction => {
		await transaction.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
		return work(transaction);
	});
}
