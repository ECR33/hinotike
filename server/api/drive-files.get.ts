import { getQuery } from 'h3'
import { isSafeDriveId, sanitizeDriveSearch, type DriveFileListResponse } from '#shared/utils/sync'
import { readServiceAccountKey } from '../utils/googleSheets'
import { listDriveEntries } from '../utils/googleDrive'

/**
 * `/sync` のファイルブラウザの一覧(登録済みユーザのみ)。
 * サービスアカウントに共有されている**フォルダ(名前順)とスプレッドシート(更新日時新しい順)**を
 * 上位 `DRIVE_LIST_MAX`件ずつ返す。`folder=<id>` でそのフォルダの中に入る(パンクリンク)。
 * シートには親フォルダのパス(`folderPath`)を載せる = 同名のシートが見分けられる。
 *
 * 失敗は `ok:false` + 案内で返す(API を落とさない = 画面が「一覧が取れません」を出しても
 * 手入力の欄がそのまま使えるようにする)。Drive API が有効でない/検索語の構文エラーもここで案内する。
 */
export default defineEventHandler(async (event): Promise<DriveFileListResponse> => {
  await requireRegisteredUser(event)

  const query = getQuery(event)
  const term = sanitizeDriveSearch(query?.search)
  const folderId = isSafeDriveId(query?.folder) ? query.folder : undefined
  const base: DriveFileListResponse = {
    ok: false,
    error: null,
    search: term,
    folder: null,
    path: [],
    folders: [],
    files: [],
    truncated: false,
  }

  const sa = await readServiceAccountKey()
  if (!sa) {
    return { ...base, error: 'GOOGLE_SERVICE_ACCOUNT_JSON が未設定です(Worker の secret に設定)。シートの一覧はできません' }
  }

  try {
    const listing = await listDriveEntries(sa, { folderId, search: term })
    return { ok: true, error: null, search: term, ...listing }
  } catch (e: unknown) {
    // 現在のフォルダの情報は失わない(階層が壊れて見えないようにする)
    return { ...base, error: e instanceof Error ? e.message : String(e) }
  }
})
