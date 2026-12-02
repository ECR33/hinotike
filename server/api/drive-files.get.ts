import { getQuery } from 'h3'
import { isSafeDriveId, sanitizeDriveSearch, type DriveFileListResponse } from '#shared/utils/sync'
import { listDriveEntries } from '../utils/googleDrive'
import { sessionCanManageDataset, sessionHasDriveBrowseScope, userDriveToken } from '../utils/googleUser'

/**
 * `/sync` のファイルブラウザの一覧(**ログイン中のユーザの Google 権限**で読む)。
 * ルート `/` は群に分ける: マイドライブの直下 / このユーザに共有されている項目(+ 共有ドライブ)。
 * `folder=<id>` でそのフォルダ(または共有ドライブ)の中に入る(パンクリンク)。群の中は
 * フォルダ(名前順)+ スプレッドシート(更新日時新しい順)の上位 50件。
 *
 * 権限の理由(2段):
 * 1. **誰が使えるか**: データセットの管理権(`users.can_manage_dataset`。0014)のある利用者だけ。
 *    大多数のユーザは設定済みの状態で QR をスキャンするだけなので、Drive の権限を昇格しない。
 * 2. **何が見えるか**: サービスアカウントのトークンで一覧を作ると、共有されているファイルすべてが
 *    候補に出て、一般ユーザに公開していないシートまで選べてしまう(= データの漏れ)。ユーザの
 *    トークンならそのユーザの権限の範囲だけが候補になる。scope は**メタデータのみ**
 *    (`drive.metadata.readonly` = 名前・場所・更新日時・リンク。シートの中身は読まない — 実測で
 *    `files.list` がこれらのフィールドを返す)。`drives.list`(共有ドライブの名前)は 403 で読めない
 *    (実測) = 「共有ドライブ」群は出ないが、共有フォルダをたどる運用では支障無い。
 * 選んだシートを**アプリが読めるか**は `GET /api/sheet-names`(サービスアカウント側)で確認する。
 *
 * 失敗は `ok:false` + 案内で返す(API を落とさない = 手入力の欄がそのまま使える)。
 */
export default defineEventHandler(async (event): Promise<DriveFileListResponse> => {
  await requireRegisteredUser(event)

  const query = getQuery(event)
  const term = sanitizeDriveSearch(query?.search)
  const folderId = isSafeDriveId(query?.folder) ? query.folder : undefined
  const base: DriveFileListResponse = {
    ok: false,
    error: null,
    authMode: 'none',
    search: term,
    folder: null,
    path: [],
    groups: [],
    truncated: false,
  }

  // 1. 管理権(users.can_manage_dataset。0014)。スキャンだけの利用者は一覧そのものを作らない。
  if (!(await sessionCanManageDataset(event))) {
    return { ...base, error: 'データセットの管理権(users.can_manage_dataset)がありません。管理者に依頼してください' }
  }

  const token = await userDriveToken(event)
  if (!token) {
    return {
      ...base,
      error: 'このログインは Google の Drive のファイル情報を読める権限を持っていません(Google でログインしていますか? dev の password ログインは Drive を読めません)',
    }
  }

  // 2. 昇格ラウンド(`?scope=drive.metadata.readonly`)で承認されたか(Google の tokeninfo で確認)。
  if (!(await sessionHasDriveBrowseScope(event))) {
    return {
      ...base,
      error: 'Drive のファイル情報の scope(`drive.metadata.readonly`)が立っていません。`/sync` の「Driveでファイルを探す(権限の昇格)」から承認してください',
    }
  }

  try {
    const listing = await listDriveEntries(token, { folderId, search: term })
    return { ok: true, error: null, authMode: 'user', search: term, ...listing }
  } catch (e: unknown) {
    const raw = e instanceof Error ? e.message : String(e)
    // Drive が scope 不足の 403 を返したときは昇格の案内に置き換える
    // (tokeninfo の失敗で scope 判定が false 陰性だった場合でも、最終判定は Drive API が正しい)
    if (/insufficient|scope/i.test(raw)) {
      return { ...base, error: 'Drive がこのトークンの scope を不足しています。`/sync` の「Driveでファイルを探す(権限の昇格)」から承認してください' }
    }
    // 現在のフォルダの情報は失わない(階層が壊れて見えないようにする)
    return { ...base, error: raw }
  }
})
