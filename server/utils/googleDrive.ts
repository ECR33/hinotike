/**
 * Google Drive の**フォルダ + スプレッドシート一覧**(Workers 上の最小クライアント)。
 *
 * `/sync` の「ファイルを探す」はここを使う。**読む権限はログイン中のユーザの Google トークン**
 * (`server/utils/googleUser.ts` の `userDriveToken`)。サービスアカウントのトークンで一覧を作ると、
 * そのアカウントに共有されているファイル**すべて**が候補に出て、一般ユーザに公開していないシートまで
 * 見えた(実測: PTA ドライブの全フォルダが並んでいた)。ユーザのトークンなら「そのユーザが見ているもの」
 * だけが候補になる(登録・取り込みは引き続きサービスアカウントが読む = 共有されていないものは失敗する)。
 *
 * - scope は**昇格ラウンド**で承認された `DRIVE_BROWSE_SCOPE`(`drive.metadata.readonly`)。通常ログインは
 *   Drive の scope を要求しない(`shared/utils/auth.ts`) = スキャンだけのユーザには権限を配らない。
 *   ここで読むのは id / 名前 / mimeType / 更新日時 / webViewLink / parents と共有ドライブの名前だけ =
 *   **シートの中身は読まない**。共有ドライブの名前と直下を出すには `drives.list` が必要で、
 *   メタデータのみ(`drive.metadata.readonly`)では読めない(Drive の scope 一覧上、`drives.list` は
 *   `drive` / `drive.readonly` を昇格したトークンでしか読めない)。共有ドライブが読めないときも
 *   マイドライブと共有フォルダの一覧は出る(実測: メタデータ scope で `files.list` は 200)。
 * - googleapis は使わない(`googleSheets.ts` と同じ理由: Workers で Node 依存が重い/相性の問題)
 * - PTA のファイルは**共有ドライブ**側にあるので `supportsAllDrives` / `includeItemsFromAllDrives` を付ける
 *   (無いと一覧が空になる)
 * - Drive API がプロジェクトで有効でないと 403/400 が返る → 呼び出し側は ok:false で案内する
 * - 親フォルダの名前は id ごとに `files.get` で引き、ルート `/` までのパスを作る(Drive の batch get は
 *   ids を無視して一覧を返すので使えない = 実測)。親が読めないパスはそこで打ち切る。
 */

import {
  driveChildrenOf,
  driveEntrySection,
  driveFolderQuery,
  driveMyRootFolderQuery,
  driveMyRootSheetQuery,
  driveScanFolderQuery,
  driveScanSheetQuery,
  driveSheetQuery,
  isSafeDriveId,
  SPREADSHEET_MIME,
  type DriveEntrySection,
  type DriveFileEntry,
  type DriveFolderEntry,
  type DriveGroup,
} from '#shared/utils/sync'

const DRIVE_API = 'https://www.googleapis.com/drive/v3/files'
/** 共有ドライブの一覧(drives.list。メタデータ scope では 403 で読めない — 実測)。失敗は空配列にフォールバック。 */
const DRIVE_DRIVES_API = 'https://www.googleapis.com/drive/v3/drives'

/** 一覧の最大件数(フォルダ・シートそれぞれ。画面の候補は上位のみ = 絞り込みの案内用)。Drive 側は 1000。 */
export const DRIVE_LIST_MAX = 50
/** ルート `/` のスキャンで引くフォルダの上限(共有の最上位を親の形で判定するため、階層を問わず広めに引く)。 */
export const DRIVE_FOLDER_SCAN_MAX = 300
/** ルート `/` のスキャンで引くシートの上限(更新日時新しい順。深い階層のシートは群分けで落とす)。 */
export const DRIVE_SHEET_SCAN_MAX = 150
/** ルート `/` に出す共有ドライブの上限(PTA は数ドライブ。画面の膨張を防ぐ)。 */
export const DRIVE_DRIVES_MAX = 10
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

/** 共有ドライブ(shared drive)の項目も一覧に含めるパラメータ(PTA のファイルは共有ドライブ側にある)。 */
function sharedDriveParams(): Record<string, string> {
  return { supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' }
}

/** Drive の GET(失敗は Error。API 側が ok:false に変換する)。 */
async function driveGet(token: string, params: URLSearchParams): Promise<{ files: DriveRaw[]; nextPageToken: string | null }> {
  const res = await fetch(`${DRIVE_API}?${params}`, { headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Drive の一覧の取得失敗 (${res.status}): ${body.slice(0, 200)}`)
  }
  const json = (await res.json()) as { files?: DriveRaw[]; nextPageToken?: string | null }
  return { files: json.files ?? [], nextPageToken: json.nextPageToken ?? null }
}

/**
 * 共有ドライブの一覧(`drives.list`)。ルート `/` の画面の「共有ドライブ」群に使う。
 * 失敗(権限が無い/Drive API の共有ドライブ無効)は**空**にする = マイドライブと共有項目の一覧は
 * そのまま動く(一覧全体を落とさない)。
 */
async function sharedDriveList(token: string): Promise<DriveFolderEntry[]> {
  try {
    const res = await fetch(
      `${DRIVE_DRIVES_API}?pageSize=${DRIVE_DRIVES_MAX}&fields=drives(id,name)`,
      { headers: { authorization: `Bearer ${token}` } },
    )
    if (!res.ok) return []
    const json = (await res.json()) as { drives?: DriveRaw[] }
    return (json.drives ?? [])
      .filter((d) => isSafeDriveId(d.id))
      .map((d) => ({ id: d.id as string, name: driveName(d), kind: 'drive', section: 'drive' }))
  } catch {
    return []
  }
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

/** 親 id の列をルート `/` からの名前列(`ひのまつり / 2026 申込`)にする。親が無い/読めないときは null。 */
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

/**
 * 現在の位置の breadcrumb(ルート `/` → 現在の位置)。
 * 共有ドライブの直下を開いたときは `drives` の名前を使う(`files.get` はドライブ id を読めない = 実測)。
 * 読めないフォルダは空列になる(画面は「(このフォルダは読めません)」を出す)。
 */
async function breadcrumbOf(token: string, folderId: string, drives: DriveFolderEntry[]): Promise<DriveFolderEntry[]> {
  const drive = drives.find((d) => d.id === folderId)
  if (drive) return [drive]
  const info = await folderInfoMap(token, [folderId])
  const hit = info.get(folderId)
  if (!hit) return []
  const chain: DriveFolderEntry[] = [{ id: folderId, name: hit.name, kind: 'folder', section: 'mine' }]
  const seen = new Set<string>([folderId])
  let current: string | undefined = hit.parents[0]
  while (isSafeDriveId(current) && !seen.has(current)) {
    seen.add(current)
    const parent = info.get(current)
    if (!parent) break
    chain.unshift({ id: current, name: parent.name, kind: 'folder', section: 'mine' })
    current = parent.parents[0]
  }
  return chain
}

export interface DriveListing {
  /** 現在のフォルダ(ルート `/` は null) */
  folder: DriveFolderEntry | null
  /** ルート `/` から現在の位置までの名前列(パンクリンク) */
  path: DriveFolderEntry[]
  /** 群ごとの一覧(ルート `/`: マイドライブ直下 / 共有されている項目 / 共有ドライブ。フォルダの中: 1群) */
  groups: DriveGroup[]
  /** Drive 側に次のページがある(どれかの群が上位のみ = 絞り込みの案内用) */
  truncated: boolean
}

/** Drive の一覧の fields(シート/フォルダ)。親の id を載せる = 群分けとパス組み立てに必要。 */
const SHEET_FIELDS = 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,parents)'
const FOLDER_FIELDS = 'nextPageToken,files(id,name,parents)'

/**
 * そのフォルダが**共有ドライブの中**かどうかのドライブ id を引く(`drives.list` の id と親の列で照合)。
 * `files.list` の親の条件は My Drive 側を見て、共有ドライブの項目は `driveId` を指定しないと
 * 出てこないことがあるため(実測の注意点)、親/祖親の id を共有ドライブの id と照合する。
 * 読めない親は undefined(= 親の条件のクエリ + スキャンのフォールバックで拾う)。
 */
async function driveIdOf(token: string, folderId: string, driveIds: Set<string>): Promise<string | undefined> {
  if (driveIds.size === 0) return undefined
  const info = await folderInfoMap(token, [folderId])
  let current: string | undefined = folderId
  const seen = new Set<string>()
  while (isSafeDriveId(current) && !seen.has(current)) {
    seen.add(current)
    const hit = info.get(current)
    if (!hit) return undefined
    for (const p of hit.parents) if (driveIds.has(p)) return p
    current = hit.parents[0]
  }
  return undefined
}

/** シートの行を画面の候補に直す(親の名前を引き、群を決める)。 */
async function sheetEntries(
  token: string,
  rows: DriveRaw[],
  driveIds: Set<string>,
  sectionOf: (parents: string[]) => DriveEntrySection,
): Promise<DriveFileEntry[]> {
  const parentIds = rows.flatMap((f) => (f.parents ?? []).filter(isSafeDriveId))
  const info = parentIds.length ? await folderInfoMap(token, parentIds) : new Map<string, DriveParentInfo>()
  return rows
    .filter((f) => isSafeDriveId(f.id) && f.mimeType === SPREADSHEET_MIME)
    .map((f) => {
      const parents = (f.parents ?? []).filter(isSafeDriveId)
      return {
        id: f.id as string,
        name: driveName(f),
        modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : null,
        webViewLink: typeof f.webViewLink === 'string' ? f.webViewLink : null,
        folderPath: folderPathOf(parents, info),
        section: sectionOf(parents),
      }
    })
}

/** フォルダの行を画面の候補に直す(`driveEntrySection` が null の行 = 深い階層なので落とす)。 */
function folderEntries(rows: DriveRaw[], listedIds: Set<string>, driveIds: Set<string>): DriveFolderEntry[] {
  const out: DriveFolderEntry[] = []
  for (const f of rows) {
    if (!isSafeDriveId(f.id)) continue
    const section = driveEntrySection((f.parents ?? []).filter(isSafeDriveId), listedIds, driveIds)
    if (section === null) continue
    out.push({ id: f.id as string, name: driveName(f), kind: 'folder', section })
  }
  return out
}

/**
 * ファイルブラウザの一覧。
 * - `folderId` 未指定 = **ルート `/`**: マイドライブの直下(`'root' in parents`)、共有部分の最上位(スキャンで判定)、
 *   共有ドライブ(`drives.list`)の3群。Drive の `files.list` は親の条件を
 *   付けないと**すべての階層**を返す(実測で深い階層のフォルダが先頭に来た)ので、ルート `/` は親の形で群を分ける。
 * - `folderId` を渡すと**そのフォルダ(または共有ドライブ)の中**だけ(`'<id>' in parents`)。
 * - シートの `folderPath` は同名のシートを見分けるために使う(実運用で「チケット」同名が多数あった)。
 * - `token` は**ユーザの Drive トークン**(サービスアカウントのトークンで読まない = 漏れ防止)。
 */
export async function listDriveEntries(
  token: string,
  opts: { folderId?: unknown; search?: unknown },
): Promise<DriveListing> {
  const folderId = isSafeDriveId(opts.folderId) ? opts.folderId : undefined

  if (folderId) {
    const drives = await sharedDriveList(token)
    const driveIds = new Set(drives.map((d) => d.id))
    const insideDrive = driveIds.has(folderId)
    // そのフォルダが共有ドライブの中なら `driveId` を付ける(実測の注意点: 親の条件だけのクエリは
    // My Drive 側を見て、共有ドライブの項目は `driveId` を指定しないと出てこないことがある)。
    const driveId = insideDrive ? folderId : await driveIdOf(token, folderId, driveIds)
    const baseParams: Record<string, string> = { ...sharedDriveParams(), ...(driveId ? { driveId } : {}) }
    let folderList = await driveGet(
      token,
      new URLSearchParams({
        ...baseParams,
        q: driveFolderQuery(opts.search, folderId),
        orderBy: 'name asc',
        pageSize: String(DRIVE_LIST_MAX),
        fields: FOLDER_FIELDS,
      }),
    )
    let sheetList = await driveGet(
      token,
      new URLSearchParams({
        ...baseParams,
        q: driveSheetQuery(opts.search, folderId),
        orderBy: 'modifiedTime desc',
        pageSize: String(DRIVE_LIST_MAX),
        fields: SHEET_FIELDS,
      }),
    )
    // 親の条件(`'<id>' in parents`)が 0件でも、名前検索では中身が見えることがある(実測のユーザ報告)。
    // = Drive 側が親フィルタを利かせない状況(共有の設定/共有ドライブ)がある。そのときは
    // 親の条件なしのスキャンから `parents` にその id を含む項目を絞り込む(中身は必ず出るようにする)。
    if (folderList.files.length === 0 && sheetList.files.length === 0) {
      const scanFolders = await driveGet(
        token,
        new URLSearchParams({ ...baseParams, q: driveScanFolderQuery(opts.search), orderBy: 'name asc', pageSize: String(DRIVE_FOLDER_SCAN_MAX), fields: FOLDER_FIELDS }),
      )
      const scanSheets = await driveGet(
        token,
        new URLSearchParams({ ...baseParams, q: driveScanSheetQuery(opts.search), orderBy: 'modifiedTime desc', pageSize: String(DRIVE_SHEET_SCAN_MAX), fields: SHEET_FIELDS }),
      )
      folderList = {
        files: driveChildrenOf(scanFolders.files, folderId),
        nextPageToken: scanFolders.nextPageToken,
      }
      sheetList = {
        files: driveChildrenOf(scanSheets.files, folderId),
        nextPageToken: scanSheets.nextPageToken,
      }
    }
    // 中に入ったとき: 群分けしない(親 = 当前位置なのですべて同じ場所)。共有ドライブの中かどうかは
    // drives.list の id で決める(ドライブ名は breadcrumb に載る)。
    const folders = folderList.files
      .filter((f) => isSafeDriveId(f.id))
      .map((f): DriveFolderEntry => ({
        id: f.id as string,
        name: driveName(f),
        kind: 'folder',
        section: insideDrive ? 'drive' : 'mine',
      }))
    const files = await sheetEntries(token, sheetList.files, driveIds, () => (insideDrive ? 'drive' : 'mine'))
    const path = await breadcrumbOf(token, folderId, drives)
    return {
      folder:
        path.length > 0
          ? (path[path.length - 1] as DriveFolderEntry)
          : { id: folderId, name: '(このフォルダは読めません)', kind: 'folder', section: 'shared' },
      path,
      groups: [{ label: '', section: insideDrive ? 'drive' : 'mine', folders, files }],
      truncated: Boolean(folderList.nextPageToken || sheetList.nextPageToken),
    }
  }

  // ルート `/`: 3群。`'me' in permissions` / `'me' in sharers` は Drive API v3 が 400 Invalid Value で拒否する(実測)ので、
  // 共有の最上位は「親の条件なしの広い一覧」から親の形で判定する(`driveEntrySection`)。
  // GET は4本(マイドライブ直下のフォルダ/シート + 全階層スキャンのフォルダ/シート)+ drives.list(共有ドライブ名)。
  const drives = await sharedDriveList(token)
  const driveIds = new Set(drives.map((d) => d.id))
  const [mineFolders, mineSheets, scanFolders, scanSheets] = await Promise.all([
    driveGet(token, new URLSearchParams({ ...sharedDriveParams(), q: driveMyRootFolderQuery(opts.search), orderBy: 'name asc', pageSize: String(DRIVE_LIST_MAX), fields: FOLDER_FIELDS })),
    driveGet(token, new URLSearchParams({ ...sharedDriveParams(), q: driveMyRootSheetQuery(opts.search), orderBy: 'modifiedTime desc', pageSize: String(DRIVE_LIST_MAX), fields: SHEET_FIELDS })),
    driveGet(token, new URLSearchParams({ ...sharedDriveParams(), q: driveScanFolderQuery(opts.search), orderBy: 'name asc', pageSize: String(DRIVE_FOLDER_SCAN_MAX), fields: FOLDER_FIELDS })),
    driveGet(token, new URLSearchParams({ ...sharedDriveParams(), q: driveScanSheetQuery(opts.search), orderBy: 'modifiedTime desc', pageSize: String(DRIVE_SHEET_SCAN_MAX), fields: SHEET_FIELDS })),
  ])

  // 親が「この一覧の中のフォルダ」にある項目は深い階層 = 出さない(driveEntrySection が null を返す)。
  // 共有部分の最上位(親がスキャン範囲外の所有者のフォルダ)だけ共有群に出る。
  const listedIds = new Set([
    ...mineFolders.files.map((f) => f.id as string),
    ...scanFolders.files.map((f) => f.id as string),
    ...driveIds,
  ])
  const scanFolderRows = folderEntries(scanFolders.files, listedIds, driveIds)
  const rootFolderRows = folderEntries(mineFolders.files, listedIds, driveIds)
  const mineFolderRows: DriveFolderEntry[] = []
  const driveFolderRows: DriveFolderEntry[] = []
  const sharedFolderRows: DriveFolderEntry[] = []
  const shownFolderIds = new Set<string>()
  for (const row of [...rootFolderRows, ...scanFolderRows]) {
    if (shownFolderIds.has(row.id)) continue
    shownFolderIds.add(row.id)
    if (row.section === 'drive') driveFolderRows.push(row)
    else if (row.section === 'shared') sharedFolderRows.push(row)
    else mineFolderRows.push(row)
  }

  const rootSheetRows = await sheetEntries(token, mineSheets.files, driveIds, () => 'mine')
  const scanSheetRows = await sheetEntries(token, scanSheets.files, driveIds, (parents) =>
    driveEntrySection(parents, shownFolderIds, driveIds) ?? 'shared',
  )
  const mineSheetRows: DriveFileEntry[] = []
  const driveSheetRows: DriveFileEntry[] = []
  const sharedSheetRows: DriveFileEntry[] = []
  const shownFileIds = new Set<string>()
  for (const row of [...rootSheetRows, ...scanSheetRows]) {
    if (shownFileIds.has(row.id)) continue
    shownFileIds.add(row.id)
    if (row.section === 'drive') driveSheetRows.push(row)
    else if (row.section === 'shared') sharedSheetRows.push(row)
    else mineSheetRows.push(row)
  }

  // 共有ドライブ名(drives.list)はドライブ行として出す。drives.list が読めない環境では
  // 直下のフォルダ(driveFolderRows)が共有ドライブの入口になる。
  const driveRows: DriveFolderEntry[] = [...drives]
  for (const row of driveFolderRows) if (!driveRows.some((d) => d.id === row.id)) driveRows.push(row)

  const groups: DriveGroup[] = [
    { label: 'マイドライブ(直下)', section: 'mine', folders: mineFolderRows, files: mineSheetRows },
    { label: '共有されている項目', section: 'shared', folders: sharedFolderRows, files: sharedSheetRows },
    { label: '共有ドライブ', section: 'drive', folders: driveRows, files: driveSheetRows },
  ]

  return {
    folder: null,
    path: [],
    groups: groups.filter((g) => g.folders.length > 0 || g.files.length > 0),
    truncated: Boolean(
      mineFolders.nextPageToken || mineSheets.nextPageToken || scanFolders.nextPageToken || scanSheets.nextPageToken,
    ),
  }
}
