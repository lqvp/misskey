/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, Scope } from '@nestjs/common';
import { isInstanceMuted, isUserFromMutedInstance } from '@/misc/is-instance-muted.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { bindThis } from '@/decorators.js';
import type { JsonObject } from '@/misc/json-value.js';
import type { MainEventTypes, EventTypesToEventPayload } from '@/core/GlobalEventService.js';
import Channel, { type ChannelRequest } from '../channel.js';
import { REQUEST } from '@nestjs/core';

// Each new event must declare its app access policy: null uses read:account,
// false reserves the event for native sessions, and a string requires that scope.
const appEventPermissions = {
	notification: 'read:notifications',
	mention: null,
	reply: null,
	renote: null,
	follow: null,
	followed: null,
	unfollow: null,
	meUpdated: null,
	pageEvent: null,
	urlUploadFinished: 'read:drive',
	readAllNotifications: null,
	notificationFlushed: null,
	unreadNotification: 'read:notifications',
	unreadAntenna: null,
	newChatMessage: 'read:chat',
	readAllAnnouncements: null,
	myTokenRegenerated: null,
	signin: false,
	registryUpdated: false,
	driveFileCreated: 'read:drive',
	readAntenna: null,
	receiveFollowRequest: null,
	announcementCreated: null,
} satisfies Record<keyof MainEventTypes, string | null | false>;

@Injectable({ scope: Scope.TRANSIENT })
export class MainChannel extends Channel {
	public readonly chName = 'main';
	public static shouldShare = true;
	public static requireCredential = true as const;
	public static kind = 'read:account';

	constructor(
		@Inject(REQUEST)
		request: ChannelRequest,

		private noteEntityService: NoteEntityService,
	) {
		super(request);
	}

	@bindThis
	public async init(params: JsonObject): Promise<boolean> {
		if (!this.user) return false;

		this.subscriber.on(`mainStream:${this.user.id}`, this.onData);
		return true;
	}

	@bindThis
	private async onData(data: EventTypesToEventPayload<MainEventTypes>) {
		const token = this.connection.token;
		if (token) {
			const permission = appEventPermissions[data.type];
			if (permission !== null && (typeof permission !== 'string' || !token.permission.includes(permission))) return;
		}

		switch (data.type) {
			case 'notification': {
				// Ignore notifications from instances the user has muted
				if (isUserFromMutedInstance(data.body, this.userMutedInstances)) return;
				if (data.body.userId && this.userIdsWhoMeMuting.has(data.body.userId)) return;

				if (data.body.note && data.body.note.isHidden) {
					const note = await this.noteEntityService.pack(data.body.note.id, this.user, {
						detail: true,
					});
					data.body.note = note;
				}
				break;
			}
			case 'mention': {
				if (isInstanceMuted(data.body, this.userMutedInstances)) return;
				if (!this.isNoteVisibleForMe(data.body)) return;
				if (this.isNoteMutedOrBlocked(data.body)) return;
				if (data.body.isHidden) {
					const note = await this.noteEntityService.pack(data.body.id, this.user, {
						detail: true,
					});
					data.body = note;
				}
				break;
			}
		}

		this.send(data.type, data.body);
	}

	@bindThis
	public dispose() {
		this.subscriber.off(`mainStream:${this.user?.id}`, this.onData);
	}
}
