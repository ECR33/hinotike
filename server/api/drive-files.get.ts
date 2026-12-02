import { getQuery } from 'h3'
import { isSafeDriveId, sanitizeDriveSearch, type DriveFileListResponse } from '#shared/utils/sync'
import { listDriveEntries } from '../utils/googleDrive'
import { userDriveToken } from '../utils/googleUser'

/**
 * `/sync` のファイルブラウザの一覧(**ログイン中のユーザの Google 権限**で読む)。
 * ルート `/` は3群: マイドライブの直下 / このユーザに共有されている項目 / 共有ドライブ(`drives.list`)。
 * `folder=<id>` でそのフォルダ(または共有ドライブ)の中に入る(パンクリンク)。群の中は
 * フォルダ(名前順)+ スプレッドシート(更新日時新しい順)の上位 50件。
 *
 * 権限の理由: サービスアカウントのトークンで一覧を作ると、共有されているファイルすべてが候補に出て
 * 一般ユーザに公開していないシートまで選べてしまう(= データの漏れ)。ユーザのトークンなら
 * そのユーザの権限の範囲だけが候補になる。選んだシートを**アプリが読めるか**は
 * `GET /api/sheet-names`(サービスアカウント側)で確認し、読めなければ共有を案内する。
 *
 * 失敗は `ok:false` + 案内で返す(API を落とさない = 手入力の欄がそのまま使える)。
 * トークンが無いログイン(dev の password ログイン)や Drive scope 未追加もここで案内する。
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

  const token = await userDriveToken(event)
  if (!token) {
    return {
      ...base,
      error: 'このログインは Google の Drive のファイル一覧を読める権限を持っていません(Google でログインし直してください。ログイン時の scope 要求は /api/auth/login が行い、Google Cloud の OAuth 同意画面に drive.readonly が必要です)',
    }
  }

  try {
    const listing = await listDriveEntries(token, { folderId, search: term })
    return { ok: true, error: null, authMode: 'user', search: term, ...listing }
  } catch (e: unknown) {
    // 現在のフォルダの情報は失わない(階層が壊れて見えないようにする)
    return { ...base, error: e instanceof Error ? e.message : String(e) }
  }
})
