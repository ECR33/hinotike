import { getQuery } from 'h3'
import { sanitizeDriveSearch, type DriveFileListResponse } from '#shared/utils/sync'
import { readServiceAccountKey } from '../utils/googleSheets'
import { listSpreadsheetFiles } from '../utils/googleDrive'

/**
 * `/sync` のファイルブラウザの一覧(登録済みユーザのみ)。
 * サービスアカウントに共有されているスプレッドシートを**更新日時新しい順**に上位 `DRIVE_LIST_MAX`件返す。
 *
 * 失敗は `ok:false` + 案内で返す(API を落とさない = 画面が「一覧が取れません」を出しても
 * 手入力の欄がそのまま使えるようにする)。Drive API が有効でない/検索語の構文エラーもここで案内する。
 */
export default defineEventHandler(async (event): Promise<DriveFileListResponse> => {
  await requireRegisteredUser(event)

  const term = sanitizeDriveSearch(getQuery(event)?.search)
  const base: DriveFileListResponse = { ok: false, error: null, search: term, files: [], truncated: false }

  const sa = await readServiceAccountKey()
  if (!sa) {
    return { ...base, error: 'GOOGLE_SERVICE_ACCOUNT_JSON が未設定です(Worker の secret に設定)。シートの一覧はできません' }
  }

  try {
    const { files, truncated } = await listSpreadsheetFiles(sa, term)
    return { ok: true, error: null, search: term, files, truncated }
  } catch (e: unknown) {
    return { ...base, error: e instanceof Error ? e.message : String(e) }
  }
})
