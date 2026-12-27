/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export function FlushPage(props: { confirmed: boolean }) {
	return (
		<>
			{'<!DOCTYPE html>'}
			<html>
				<head>
					<meta charset="UTF-8" />
					<meta name="application-name" content="Misskey" />
					<title>Clear preferences and cache</title>
				</head>
				<body>
					{props.confirmed ? (
						<>
							<div id="flush-result"></div>
							<script src="/static-assets/misc/flush.js?v=2"></script>
						</>
					) : (
						<form method="post" action="/flush" enctype="text/plain">
							<p>This clears Misskey’s browser data, including saved preferences, and may sign you out.</p>
							<p>保存済みの設定など、Misskeyのブラウザデータを消去します。ログアウトする場合があります。</p>
							<button type="submit">Clear browser data / ブラウザデータを消去</button>
							{' '}
							<a href="/">Cancel / キャンセル</a>
						</form>
					)}
				</body>
			</html>
		</>
	);
}
