/**
 * Google Drive の**スプレッドシート一覧**(Workers 上の最小クライアント)。
 *
 * `/sync` の「ファイルを探す」はここを使う。目的のシートを ID の転記なしで選べるようにするため、
 * Drive API(v3)の `files.list` から「サービスアカウントが読めるスプレッドシート」を一覧出す。
 *
 * - googleapis は使わない(`googleSheets.ts` と同じ理由: Workers で Node 依存が重い/相性の問題)
 * - token は `sheetsAccessToken` の scope 引数で Drive の読み取りスコープを取る
 *   (jwt-bearer grant は 1回の署名につき 1 scope なので、Sheets の token とは別に取り直す)
 * - Drive は**サービスアカウントに共有されたファイルしか返さない**。よってこの一覧は
 *   「このアプリが読み書きできるシート」の一覧になり、選べば必ず読める(読めないシートは候補に出ない)。
 *   Drive API がプロジェクトで有効でないと 403/400 が返る → 呼び出し側は ok:false で案内する。
 */

import { driveSheetQuery, SPREADSHEET_MIME, type DriveFileEntry } from '#shared/utils/sync'
import { sheetsAccessToken, type ServiceAccountKey } from './googleSheets'

const DRIVE_API = 'https://www.googleapis.com/drive/v3/files'
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly'

/** 一覧の最大件数(画面の候補は上位のみ。それ以上は検索語で絞る)。Drive 側の上限(1000)より小さく固定。 */
export const DRIVE_LIST_MAX = 50

/** Drive の応答の1行(必要な項目だけ読む)。 */
interface DriveFileRaw {
  id?: string
  name?: string
  mimeType?: string
  modifiedTime?: string
  webViewLink?: string
}

/**
 * サービスアカウントが読めるスプレッドシートを更新日時新しい順に並べる。
 * `search` は Drive の部分一致(name contains)。正規化は `driveSheetQuery` が担う。
 * 失敗は Error(HTTP status と Google のレスポンス文を載せる)→ API 側が ok:false に変換する。
 */
export async function listSpreadsheetFiles(
  sa: ServiceAccountKey,
  search: unknown,
): Promise<{ files: DriveFileEntry[]; truncated: boolean }> {
  const token = await sheetsAccessToken(sa, DRIVE_SCOPE)
  const url = `${DRIVE_API}?${new URLSearchParams({
    q: driveSheetQuery(search),
    orderBy: 'modifiedTime desc',
    pageSize: String(DRIVE_LIST_MAX),
    fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)',
  })}`
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Drive のシート一覧の取得失敗 (${res.status}): ${body.slice(0, 200)}`)
  }
  const json = (await res.json()) as { files?: DriveFileRaw[]; nextPageToken?: string | null }
  const files: DriveFileEntry[] = (json.files ?? [])
    .filter((f) => typeof f?.id === 'string' && f.mimeType === SPREADSHEET_MIME)
    .map((f) => ({
      id: f.id as string,
      name: typeof f.name === 'string' && f.name.trim() ? f.name.trim() : '(名称なしのシート)',
      modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : null,
      webViewLink: typeof f.webViewLink === 'string' ? f.webViewLink : null,
    }))
  return { files, truncated: Boolean(json.nextPageToken) }
}
