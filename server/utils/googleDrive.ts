/**
 * Google Drive の**フォルダ + スプレッドシート一覧**(Workers 上の最小クライアント)。
 *
 * `/sync` の「ファイルを探す」はここを使う。同名のシートが多数ある運用では名前だけでは区別できないため、
 * Drive API(v3)から **フォルダも一緒に**出し、フォルダをタップで中に入れるようにする(パンクリンク)。
 *
 * - googleapis は使わない(`googleSheets.ts` と同じ理由: Workers で Node 依存が重い/相性の問題)
 * - token は `sheetsAccessToken` の scope 引数で Drive の読み取りスコープを取る
 *   (jwt-bearer grant は 1回の署名につき 1 scope なので、Sheets の token とは別に取り直す)
 * - Drive は**サービスアカウントに共有されたファイルしか返さない**。よってこの一覧は
 *   「このアプリが読み書きできるシート」の一覧になり、選べば必ず読める(読めないシートは候補に出ない)。
 *   Drive API がプロジェクトで有効でないと 403/400 が返る → 呼び出し側は ok:false で案内する。
 * - 親フォルダの名前は id ごとに `files.get` で引き、根までのパスを作る(Drive の batch get は
 *   ids を無視して一覧を返すので使えない = 実測)。親が共有されていない(= このアカウントが読めない)
 *   パスはそこで打ち切る(画面はそこまでしか出さない)。
 */

import {
  driveFolderQuery,
  driveSheetQuery,
  isSafeDriveId,
  SPREADSHEET_MIME,
  type DriveFileEntry,
  type DriveFolderEntry,
} from '#shared/utils/sync'
import { sheetsAccessToken, type ServiceAccountKey } from './googleSheets'

const DRIVE_API = 'https://www.googleapis.com/drive/v3/files'
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly'

/** 一覧の最大件数(フォルダ・シートそれぞれ。画面の候補は上位のみ = 絞り込みの案内用)。Drive 側は 1000。 */
export const DRIVE_LIST_MAX = 50
/** 親フォルダをたどる上限 hop(実運用の深さ 3〜4 程度まで。それ先は読めないパスとして扱う)。 */
export const DRIVE_PATH_MAX_HOPS = 3
/** 1ホップで引く親フォルダ id の上限(シート50件の親は高々50種。個別 GET なので上限で抑える)。 */
export const DRIVE_PARENT_MAX = 20

/** Drive の応答の1行(必要な項目だけ読む)。 */
interface DriveRaw {
  id?: string
  name?: string
  mimeType?: string
  modifiedTime?: string
  webViewLink?: string
  parents?: string[]
}

/** 親の情報(パスを組み立てるための名前列)。 */
interface DriveParentInfo {
  name: string
  parents: string[]
}

/** Drive の GET。失敗は Error(HTTP status と Google のレスポンス文)→ API 側が ok:false に変換する。 */
async function driveGet(token: string, params: URLSearchParams): Promise<{ files: DriveRaw[]; nextPageToken: string | null }> {
  const res = await fetch(`${DRIVE_API}?${params}`, { headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Drive の一覧の取得失敗 (${res.status}): ${body.slice(0, 200)}`)
  }
  const json = (await res.json()) as { files?: DriveRaw[]; nextPageToken?: string | null }
  return { files: json.files ?? [], nextPageToken: json.nextPageToken ?? null }
}

/** Drive の名前(空名は画面に出せる形に直す)。 */
function driveName(raw: DriveRaw): string {
  return typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '(名称なし)'
}

/**
 * 1ファイル/フォルダを id で読む(`files.get`)。読めない id(共有されていない)は null にする。
 *
 * 注意: Drive の batch get(`GET /files?ids=…`)は**ids を無視して一覧を返す**(実測: 200 で
 * 頼んだ id と無関係のファイルが並ぶ)。パス組み立てに batch は使わない = id ごとに読む。
 */
async function driveGetOne(token: string, id: string): Promise<DriveRaw | null> {
  const res = await fetch(`${DRIVE_API}/${encodeURIComponent(id)}?fields=id,name,mimeType,parents`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) return null
  const json = (await res.json()) as DriveRaw
  return isSafeDriveId(json?.id) ? json : null
}

/**
 * 指定 id のフォルダ情報を、親をたどって集める(パスと breadcrumb の組み立て用)。
 * 読めない親(共有されていないフォルダ)は null になる = その位置でパスが打ち切られる。
 */
async function folderInfoMap(token: string, ids: string[]): Promise<Map<string, DriveParentInfo>> {
  const out = new Map<string, DriveParentInfo>()
  let queue = [...new Set(ids)].filter(isSafeDriveId).slice(0, DRIVE_PARENT_MAX)
  for (let hop = 0; hop < DRIVE_PATH_MAX_HOPS && queue.length > 0; hop++) {
    const rows = await Promise.all(queue.map((id) => driveGetOne(token, id)))
    const next: string[] = []
    for (const row of rows) {
      if (!row || out.has(row.id as string)) continue
      const parents = (row.parents ?? []).filter(isSafeDriveId)
      out.set(row.id as string, { name: driveName(row), parents })
      for (const p of parents) if (!out.has(p) && !next.includes(p)) next.push(p)
    }
    queue = next.slice(0, DRIVE_PARENT_MAX)
  }
  return out
}

/** 親 id の列を根からの名前列(`ひのまつり / 2026 申込`)にする。親が無い/読めないときは null。 */
function folderPathOf(parents: string[], info: Map<string, DriveParentInfo>): string | null {
  const names: string[] = []
  const seen = new Set<string>()
  let current: string | undefined = parents[0]
  while (isSafeDriveId(current) && !seen.has(current)) {
    seen.add(current)
    const hit = info.get(current)
    if (!hit) break
    names.unshift(hit.name)
    current = hit.parents[0]
  }
  return names.length ? names.join(' / ') : null
}

/** 現在のフォルダの breadcrumb(根 → 現在のフォルダの名前列)。読めないフォルダは空。 */
async function breadcrumbOf(token: string, folderId: string): Promise<DriveFolderEntry[]> {
  const info = await folderInfoMap(token, [folderId])
  const hit = info.get(folderId)
  if (!hit) return []
  const chain: DriveFolderEntry[] = [{ id: folderId, name: hit.name }]
  const seen = new Set<string>([folderId])
  let current: string | undefined = hit.parents[0]
  while (isSafeDriveId(current) && !seen.has(current)) {
    seen.add(current)
    const parent = info.get(current)
    if (!parent) break
    chain.unshift({ id: current, name: parent.name })
    current = parent.parents[0]
  }
  return chain
}

export interface DriveListing {
  /** 現在のフォルダ(根は null) */
  folder: DriveFolderEntry | null
  /** 根から現在のフォルダまでの名前列(パンクリンク) */
  path: DriveFolderEntry[]
  /** 子フォルダ(名前順。シートより先に並べる = 場所をたどれるようにする) */
  folders: DriveFolderEntry[]
  /** スプレッドシート(更新日時新しい順。親フォルダのパスを写す) */
  files: DriveFileEntry[]
  /** Drive 側に次のページがある(フォルダ・シートのどちらか) */
  truncated: boolean
}

/**
 * 1フォルダの中の一覧(`folderId` 未指定 = 共有されている全体)。
 * シートの `folderPath` は同名のシートを見分けるために使う(実運用で「チケット」同名が多数あった)。
 */
export async function listDriveEntries(
  sa: ServiceAccountKey,
  opts: { folderId?: unknown; search?: unknown },
): Promise<DriveListing> {
  const token = await sheetsAccessToken(sa, DRIVE_SCOPE)
  const folderId = isSafeDriveId(opts.folderId) ? opts.folderId : undefined

  const folderList = await driveGet(
    token,
    new URLSearchParams({
      q: driveFolderQuery(opts.search, folderId),
      orderBy: 'name asc',
      pageSize: String(DRIVE_LIST_MAX),
      fields: 'nextPageToken,files(id,name)',
    }),
  )
  const sheetList = await driveGet(
    token,
    new URLSearchParams({
      q: driveSheetQuery(opts.search, folderId),
      orderBy: 'modifiedTime desc',
      pageSize: String(DRIVE_LIST_MAX),
      fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,parents)',
    }),
  )

  const folders: DriveFolderEntry[] = folderList.files
    .filter((f) => isSafeDriveId(f.id))
    .map((f) => ({ id: f.id as string, name: driveName(f) }))

  // シートの親フォルダの名前をまとめて引く(フォルダ内では親 = 現在のフォルダなので 1回の batch で済む)
  const parentIds = sheetList.files.flatMap((f) => (f.parents ?? []).filter(isSafeDriveId))
  const info = parentIds.length ? await folderInfoMap(token, parentIds) : new Map<string, DriveParentInfo>()

  const files: DriveFileEntry[] = sheetList.files
    .filter((f) => isSafeDriveId(f.id) && f.mimeType === SPREADSHEET_MIME)
    .map((f) => ({
      id: f.id as string,
      name: driveName(f),
      modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : null,
      webViewLink: typeof f.webViewLink === 'string' ? f.webViewLink : null,
      folderPath: folderPathOf((f.parents ?? []).filter(isSafeDriveId), info),
    }))

  const path = folderId ? await breadcrumbOf(token, folderId) : []
  const folder = folderId
    ? path.length > 0
      ? path[path.length - 1] as DriveFolderEntry
      : { id: folderId, name: '(このフォルダは読めません)' }
    : null

  return {
    folder,
    path,
    folders,
    files,
    truncated: Boolean(folderList.nextPageToken || sheetList.nextPageToken),
  }
}
