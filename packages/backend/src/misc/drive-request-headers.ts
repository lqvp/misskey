/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Only keep diagnostic headers. Never copy arbitrary request metadata into Drive files.
export function getDriveRequestHeaders(headers: Record<string, unknown> | null): Record<string, string> | null {
	if (headers == null) return null;

	const diagnostics: Record<string, string> = {};
	for (const name of ['content-length', 'content-type', 'user-agent']) {
		const value = headers[name];
		if (typeof value === 'string') diagnostics[name] = value;
	}
	return diagnostics;
}
