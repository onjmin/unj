import type { PoolClient } from "@neondatabase/serverless";
import type { Server, Socket } from "socket.io";
import * as v from "valibot";
import { boardIdMap } from "../../common/request/board.js";
import {
	contentSchemaMap,
	makeLatestResPreview,
} from "../../common/request/content-schema.js";
import { myConfig, ResSchema } from "../../common/request/schema.js";
import type {
	HeadlineThread,
	Meta,
	Player,
	Res,
} from "../../common/response/schema.js";
import { decodeThreadId, encodeThreadId, flaky } from "../mylib/anti-debug.js";
import auth from "../mylib/auth.js";
import {
	ageResCache,
	ageResNumCache,
	animFpsCache,
	animFramesCache,
	badCountCache,
	balsResNumCache,
	bannedCache,
	bannedIPCache,
	boardIdCache,
	ccBitmaskCache,
	ccUserAvatarCache,
	ccUserIdCache,
	ccUserNameCache,
	contentDataCache,
	contentTextCache,
	contentTypeCache,
	contentTypesBitmaskCache,
	contentUrlCache,
	createdAtCache,
	dotArtCache,
	goodCountCache,
	isDeleted,
	isMax,
	lolCountCache,
	ninja,
	ninjaPokemonCache,
	ninjaScoreCache,
	ownerIdCache,
	psCache,
	resCountCache,
	sageCache,
	threadCached,
	titleCache,
	userCached,
	userIPCache,
	varsanCache,
	walkPresetCache,
} from "../mylib/cache.js";
import { makeCcUserAvatar, makeCcUserId, makeCcUserName } from "../mylib/cc.js";
import { parseCommand } from "../mylib/command.js";
import { getIP, ipKey, ipPrefixKey } from "../mylib/ip.js";
import { logger } from "../mylib/log.js";
import { maybeSpawnNextThread } from "../mylib/next-thread.js";
import nonce from "../mylib/nonce.js";
import { pool } from "../mylib/pool.js";
import { doppelgangers, genRpgUserId } from "../mylib/rpg.js";
import { isSameSimhash } from "../mylib/simhash.js";
import {
	broadcastLimit,
	exist,
	getHeadlineRoom,
	getThreadRoom,
	joined,
	limitByIP,
	limitByIPPrefix,
	sizeOf,
} from "../mylib/socket.js";
import { TokenBucket } from "../mylib/token-bucket.js";

const api = "res";
const tokenBucket = new TokenBucket({
	capacity: 3, // burstあり（最大3回連投可能）
	refillRate: 1 / 5, // 5秒で1トークン回復
	costPerAction: 1,
});
// ユーザーを作り溜めて乗り換えれば枠を増やせるので、IP（IPv6は/64）と拠点（/48）でも絞る。
// 同時に繋げる人数（limitByIP・limitByIPPrefix）ぶんの速さなので、正規の利用では届かない
const tokenBucketByIP = new TokenBucket({
	capacity: 3 * limitByIP,
	refillRate: limitByIP / 5,
	costPerAction: 1,
});
const tokenBucketByIPPrefix = new TokenBucket({
	capacity: 3 * limitByIPPrefix,
	refillRate: limitByIPPrefix / 5,
	costPerAction: 1,
});

export default ({ socket, io }: { socket: Socket; io: Server }) => {
	socket.on(api, async (data) => {
		const res = v.safeParse(ResSchema, data, myConfig);
		if (!res.success) return;

		// Nonce値の完全一致チェック
		if (!nonce.isValid(socket, res.output.nonce)) {
			logger.verbose(`🔒 ${res.output.nonce}`);
			return;
		}

		// フロントエンド上のスレッドIDを復号する
		const threadId = decodeThreadId(res.output.threadId);
		if (threadId === null) return;

		const contentTypesBitmask = contentTypesBitmaskCache.get(threadId) ?? 0;
		if ((contentTypesBitmask & res.output.contentType) === 0) return;
		const schema = contentSchemaMap.get(res.output.contentType);
		if (!schema) return;
		const content = v.safeParse(schema, data, myConfig);
		if (!content.success) return;

		const board = boardIdMap.get(boardIdCache.get(threadId) ?? 0);
		if (!board) return;
		if (!board.avatarMap.has(res.output.userAvatar)) return;

		if (isDeleted(threadId)) return;
		if (balsResNumCache.get(threadId)) return;

		const userId = auth.getUserId(socket);
		const isOwner = ownerIdCache.get(threadId) === userId;

		if (isMax(threadId, isOwner)) return;

		// アク禁チェック
		if (!(isOwner && content.output.contentText.includes("!kaijo"))) {
			if (bannedCache.get(threadId)?.has(userId)) return;
			if (bannedIPCache.get(threadId)?.has(ipKey(getIP(socket)))) return;
		}

		// roomのチェック
		if (
			!exist(io, getThreadRoom(threadId)) ||
			!joined(socket, getThreadRoom(threadId))
		)
			return;

		// simhashチェック
		if (isSameSimhash(content.output.contentText, userId)) return;

		// レートリミット
		if (!tokenBucket.attempt(userId)) {
			logger.verbose(`⌛ ${tokenBucket.getCooldownSeconds(userId).toFixed(1)}`);
			return;
		}
		const ip = ipKey(getIP(socket));
		const prefix = ipPrefixKey(getIP(socket));
		if (
			!tokenBucketByIP.attempt(ip) ||
			(prefix !== ip && !tokenBucketByIPPrefix.attempt(prefix))
		) {
			logger.verbose(`⌛ IP ${api}`);
			return;
		}

		// 危険な処理
		let poolClient: PoolClient | null = null;
		try {
			nonce.lock(socket);
			nonce.update(socket);

			poolClient = await pool.connect();

			// 忍法帖の読み込み
			if (!userCached.has(userId)) {
				const { rows, rowCount } = await poolClient.query(
					"SELECT ninja_pokemon, ninja_score FROM users WHERE id = $1",
					[userId],
				);
				if (rowCount === 0) return;
				const record = rows[0];

				// キャッシュ済みフラグはレコードを引けてから立てる。先に立てると
				// 取得失敗時に「キャッシュ済みだが中身が空」の状態が固定され、
				// 以降そのユーザーの忍法帖スコアが永久に0扱いになる。
				userCached.set(userId, true);
				userIPCache.set(userId, getIP(socket));
				ninjaPokemonCache.set(userId, record.ninja_pokemon);
				ninjaScoreCache.set(userId, record.ninja_score);
				ninja(socket);
			}
			const ninjaScore = ninjaScoreCache.get(userId) ?? 0;

			// レス毎ランダムにBAN対象IPを最新化
			flaky(() => userIPCache.set(userId, getIP(socket)));

			// !バルサン
			if (!isOwner && varsanCache.get(threadId) && ninjaScore < 8) return;

			// cc
			const ccBitmask = ccBitmaskCache.get(threadId) ?? 0;
			const ccUserId = makeCcUserId({
				ccBitmask,
				userId,
				boardId: board.id,
				socket,
			});
			const ccUserName = makeCcUserName({
				ccBitmask,
				userName: res.output.userName,
				socket,
				ninja: res.output.ninja,
			});
			const ccUserAvatar = makeCcUserAvatar({
				ccBitmask,
				userAvatar: res.output.userAvatar,
			});

			const parsedResult = await parseCommand({
				ccUserId,
				contentText: content.output.contentText,
				isOwner,
				nextResNum: (resCountCache.get(threadId) ?? 0) + 1,
				ninjaScore,
				socket,
				threadId,
				userId,
				poolClient,
			});

			const sage = sageCache.get(threadId) || res.output.sage;

			await poolClient.query("BEGIN"); // トランザクション開始

			// 同時投稿でレス番号（MAX(num)+1）が重ならないよう、先にスレの行をロックする
			// （READ COMMITTEDなので、ロック後のINSERTは先行した投稿のコミット結果を見て採番する）
			const { rows: lockedRows } = await poolClient.query(
				"SELECT res_limit FROM threads WHERE id = $1 FOR UPDATE",
				[threadId],
			);
			if (lockedRows.length === 0) {
				await poolClient.query("ROLLBACK");
				return;
			}
			const resLimit: number = lockedRows[0].res_limit;

			// レスの作成
			const { rows, rowCount } = await poolClient.query(
				[
					`INSERT INTO res (${[
						"thread_id",
						// 書き込み内容
						"user_id",
						"cc_user_id",
						"cc_user_name",
						"cc_user_avatar",
						"content_text",
						"content_url",
						"content_type",
						"content_data_url",
						"command_result",
						// メタ情報
						"is_owner",
						"sage",
						"ip",
						"origin_type",
						"num",
					].join(",")})`,
					"VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,",
					"(SELECT COALESCE(MAX(num), 1) + 1 FROM res WHERE thread_id = $1)",
					")",
					"RETURNING *",
				].join(" "),
				[
					threadId,
					// 書き込み内容
					userId,
					ccUserId,
					ccUserName,
					ccUserAvatar,
					content.output.contentText,
					content.output.contentUrl,
					content.output.contentType,
					content.output.contentData ?? "",
					parsedResult.msg,
					// メタ情報
					isOwner,
					sage,
					getIP(socket),
					"cc_by_sa_4_0",
				],
			);
			if (rowCount === 0) {
				// BEGIN後なので、開きっぱなしのままreleaseしないようここで巻き戻す
				await poolClient.query("ROLLBACK");
				return;
			}
			const { created_at, num } = rows[0];

			// 同時投稿でキャッシュ上の上限判定（isMax）をすり抜けた分はここで巻き戻す（isMaxと同じ式）
			if (num > resLimit + (isOwner && resLimit === 1000 ? 5 : 0)) {
				await poolClient.query("ROLLBACK");
				// キャッシュがDBより遅れていた（他所からの投稿など）ので、確定済みの番号に合わせて以降はisMaxで弾く
				resCountCache.set(threadId, num - 1);
				return;
			}

			const latestResNum = num;
			resCountCache.set(threadId, latestResNum);

			const query = new Map();

			query.set("res_count", num);

			if (parsedResult.shouldUpdateMeta) {
				query.set("varsan", varsanCache.get(threadId) ?? false);
				query.set("sage", sageCache.get(threadId) ?? false);
				query.set("cc_bitmask", ccBitmaskCache.get(threadId) ?? 0);
				query.set(
					"content_types_bitmask",
					contentTypesBitmaskCache.get(threadId) ?? 0,
				);
				query.set("ps", psCache.get(threadId) ?? "");
				query.set("age_res_num", ageResNumCache.get(threadId) ?? 0);
				query.set("bals_res_num", balsResNumCache.get(threadId) ?? 0);
			}

			const latestRes = makeLatestResPreview(content.output);
			query.set("latest_res", latestRes);

			// スレッドの更新
			await poolClient.query(
				[
					`UPDATE threads SET ${sage ? "" : "latest_res_at = NOW(),"}`,
					[...query.keys()].map((v, i) => `${v}=$${i + 1}`).join(","),
					`WHERE id = $${query.size + 1}`,
				].join(" "),
				[...query.values(), threadId],
			);

			const newRes: Res = {
				yours: true,
				// 書き込み内容
				ccUserId,
				ccUserName,
				ccUserAvatar,
				contentText: content.output.contentText,
				contentUrl: content.output.contentUrl,
				contentType: content.output.contentType,
				contentData: content.output.contentData ?? "",
				// unjの投稿フローにはアニメ/歩行グラ添付UIが無いのでnull固定
				animFrames: null,
				animFps: null,
				walkPreset: null,
				commandResult: parsedResult.msg,
				// メタ情報
				num: latestResNum,
				createdAt: created_at,
				isOwner,
				sage,
				// unjの投稿フローには返信先指定UIが無いのでnull固定
				parentNum: null,
			};

			socket.emit(api, {
				ok: true,
				new: newRes,
				yours: true,
			});
			newRes.yours = false;
			socket.to(getThreadRoom(threadId)).emit(api, {
				ok: true,
				new: newRes,
				yours: false,
			});

			// ヘッドライン更新（sageの場合は最上位に浮上させないため通知をスキップ）
			if (!sage && threadCached.has(threadId)) {
				const createdAt = createdAtCache.get(threadId) ?? new Date(0);
				const newHeadline: HeadlineThread = {
					// 書き込み内容
					ccUserId,
					// メタ情報
					id: encodeThreadId(threadId) ?? "",
					latestRes,
					latestResAt: new Date(),
					resCount: latestResNum,
					// 基本的な情報
					title: titleCache.get(threadId) ?? "",
					// unj-reze発スレはtitleが空。一覧の見出しを本文で代用させるため
					// headline.tsと同じくスレ本文を載せる（欠けると更新後だけ見出しが消える）。
					contentText: contentTextCache.get(threadId) ?? "",
					boardId: board.id,
					// 動的なデータ
					online: sizeOf(io, getThreadRoom(threadId)),
					ikioi:
						Math.round(
							((latestResNum * 3600_000) / (Date.now() - +createdAt)) * 1000,
						) / 1000,
					lolCount: lolCountCache.get(threadId) ?? 0,
					goodCount: goodCountCache.get(threadId) ?? 0,
					badCount: badCountCache.get(threadId) ?? 0,
				};

				// ヘッドラインの更新を全体通知
				if (io.sockets.sockets.size >= broadcastLimit) {
					socket
						.to(getHeadlineRoom(board.id))
						.emit("newHeadline", { ok: true, new: newHeadline, yours: false });
				} else {
					io.emit("newHeadline", {
						ok: true,
						new: newHeadline,
						yours: false,
					});
				}
			}

			// !age
			let ageRes: Res | null;
			const ageResNum = ageResNumCache.get(threadId) ?? 0;
			if (ageResNum === latestResNum) {
				ageRes = {
					yours: false,
					// 書き込み内容
					ccUserId,
					ccUserName,
					ccUserAvatar,
					contentText: content.output.contentText,
					contentUrl: content.output.contentUrl,
					contentType: content.output.contentType,
					contentData: content.output.contentData ?? "",
					animFrames: null,
					animFps: null,
					walkPreset: null,
					commandResult: parsedResult.msg,
					// メタ情報
					num: latestResNum,
					createdAt: created_at,
					isOwner,
					sage,
					parentNum: null,
				};
				ageResCache.set(threadId, ageRes);
			}

			if (parsedResult.shouldUpdateMeta) {
				// !age
				if (ageResNum !== latestResNum) {
					if (ageResNum === 1) {
						ageRes = {
							yours: false,
							// 書き込み内容
							ccUserId: ccUserIdCache.get(threadId) ?? "",
							ccUserName: ccUserNameCache.get(threadId) ?? "",
							ccUserAvatar: ccUserAvatarCache.get(threadId) ?? 0,
							contentText: contentTextCache.get(threadId) ?? "",
							contentUrl: contentUrlCache.get(threadId) ?? "",
							contentType: contentTypeCache.get(threadId) ?? 0,
							contentData: contentDataCache.get(threadId) ?? "",
							animFrames: animFramesCache.get(threadId) ?? null,
							animFps: animFpsCache.get(threadId) ?? null,
							walkPreset: walkPresetCache.get(threadId) ?? null,
							dotArt: dotArtCache.get(threadId) ?? false,
							commandResult: "",
							// メタ情報
							num: 1,
							createdAt: createdAtCache.get(threadId) ?? new Date(0),
							isOwner: true,
							sage: false,
							parentNum: null,
						};
						ageResCache.set(threadId, ageRes);
					} else if (ageResNum < latestResNum) {
						const { rows, rowCount } = await poolClient.query(
							"SELECT * FROM res WHERE thread_id = $1 AND num = $2",
							[threadId, ageResNum],
						);
						if (rowCount) {
							const record = rows[0];
							ageRes = {
								yours: false,
								// 書き込み内容
								ccUserId: record.cc_user_id,
								ccUserName: record.cc_user_name,
								ccUserAvatar: record.cc_user_avatar,
								contentText: record.content_text,
								contentUrl: record.content_url,
								contentType: record.content_type,
								contentData: record.content_data_url,
								animFrames: record.anim_frames ?? null,
								animFps: record.anim_fps ?? null,
								walkPreset: record.walk_preset ?? null,
								dotArt: record.dot_w != null,
								commandResult: record.command_result,
								// メタ情報
								num: record.num,
								createdAt: record.created_at,
								isOwner: record.is_owner,
								sage: record.sage,
								parentNum: record.parent_num ?? null,
							};
							ageResCache.set(threadId, ageRes);
						}
					}
				}

				const newMeta: Meta = {
					// 高度な設定
					varsan: varsanCache.get(threadId) ?? false,
					sage: sageCache.get(threadId) ?? false,
					ccBitmask: ccBitmaskCache.get(threadId) ?? 0,
					contentTypesBitmask: contentTypesBitmaskCache.get(threadId) ?? 0,
					// 動的なデータ
					ps: psCache.get(threadId) ?? "",
					ageResNum,
					ageRes: ageResCache.get(threadId) ?? null,
					balsResNum: balsResNumCache.get(threadId) ?? 0,
				};
				io.to(getThreadRoom(threadId)).emit("updateMeta", {
					ok: true,
					new: newMeta,
				});
			}

			// RPG
			// ここでreturnするとCOMMITに到達せず、INSERT済みのレスが闇に葬られる上に
			// トランザクション開きっぱなしのコネクションがプールに返却される。早期returnは書かないこと。
			// doppelgangersはスレ単位かつ4分で期限切れ(rpgInit.ts参照)なので、dが無いケースは普通に起きる。
			// 吹き出しはこのスレのドッペルゲンガーにだけ付ける（別スレの書き込みで同一人物と紐付けられないように）
			const d = doppelgangers.get(threadId)?.get(userId);
			if (d) {
				const msg = content.output.contentText;
				d.msg = msg.length > 64 ? `${msg.slice(0, 64)}…` : msg;
				const player: Player = {
					userId: genRpgUserId(userId, threadId),
					sAnimsId: d.human.sAnimsId,
					msg: d.msg,
					x: d.x,
					y: d.y,
					direction: d.direction,
					updatedAt: d.updatedAt,
				};
				// rpgPatch.tsと同じく、本人にはyoursで今の識別子を知らせる
				socket.emit("rpgPatch", {
					ok: true,
					player,
					yours: player.userId,
				});
				socket.to(getThreadRoom(threadId)).emit("rpgPatch", {
					ok: true,
					player,
				});
			}

			await poolClient.query("COMMIT"); // 問題なければコミット

			// 次スレ誘導（1000/1001レス目到達時のみ動く。失敗してもこの投稿は失われない）
			await maybeSpawnNextThread({ threadId, resCount: latestResNum, io });

			logger.verbose(api);
		} catch (error) {
			// エラーが発生した場合はロールバック（ROLLBACK自体の失敗でプロセスを落とさない）
			await poolClient?.query("ROLLBACK").catch(() => {});
			logger.error(error);
		} finally {
			poolClient?.release();
			nonce.unlock(socket);
		}
	});
};
