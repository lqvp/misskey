/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { DataSource, EntityManager } from 'typeorm';

export function withRelationshipLock<T>(
	db: DataSource,
	userA: string,
	userB: string,
	run: (manager: EntityManager) => Promise<T>,
): Promise<T> {
	// Blocks affect both follow directions. Read committed gives the checks
	// after the lock a fresh snapshot of the previous holder's writes.
	const key = JSON.stringify(['relationship', ...[userA, userB].sort()]);
	return db.transaction('READ COMMITTED', async manager => {
		await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
		return await run(manager);
	});
}
