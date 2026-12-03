/**
 * Google Spreadsheet → スマホ内(IndexedDB)の取り込み定義(純粋関数)。
 *
 * 設計(2026-11-22 の複数データセット化):
 * - 取り込み**定義**は DB(public.sync_sources)の**複数行**が正。1行 = 1データセット
 *   (スプレッドシート + ワークシート + code カラム + 取り込みカラムの選別)。管理 UI(/sync)から編集する。
 * - データ本体は Supabase に置かない。取り込みは `GET /api/import`(Worker がサービスアカウント鍵で
 *   シートを読み、`mapSheetRows` した行を chunk で返す)→ 画面が IndexedDB に保存する。
 *   シートが唯一の正(source of truth)で、書き戻しは `/api/scan-flush` / `/api/remark-update` が
 *   シートへ直接書く(旧 `items` テーブルへの payload 反映は廃止)。
 * - 選別・rename・code 空スキップはここが唯一の実装。API(server/api/*)と画面のローカル照合
 *   (shared/utils/offline.ts)が同じ関数・同じ意味で動く。
 * Nuxt 依存の import は置かない(server / shared / CLI どちらでも読めるように)。
 */

/** 1データセットの取り込み定義(public.sync_sources の 1行)。 */
export interface SyncSource {
  /** DB の serial id。未作成(新規ドラフト)は null */
  id: number | null
  /** 画面の選択に出す表示名(DB は name UNIQUE。重複は normalize で除く) */
  name: string
  /** Google スプレッドシート ID(未設定なら取り込みできない) */
  spreadsheetId: string
  /** 対象ワークシート名。null/空なら最初シート */
  worksheet: string | null
  /** QR 照会キーになるヘッダー名(1つ必須) */
  codeColumn: string
  /** 空 = 全カラム。非空 = この許容リストのみ取り込み(codeColumn は常に保持) */
  includeColumns: string[]
  /** includeColumns が空のときに除外するカラム名 */
  excludeColumns: string[]
  /**
   * 行の有効/無効を表すカラム名。null/空 = 行フィルタなし(全行が取り込み対象)。
   * 指定すると、このカラムの値が filterValues に合う行のみ取り込む(値の比較は trim 後の完全一致)。
   */
  filterColumn: string | null
  /** filterColumn の許容値(複数可)。空リスト = そのカラムの値が非空なら有効 */
  filterValues: string[]
  /** payload のキー名を書き換える: { "元カラム名": "新キー名" } */
  rename: Record<string, string>
  /** false = 画面のソース選択に出さない(削除せずに運用を止める) */
  enabled: boolean
  updatedAt: string | null
  updatedBy: string | null
}

/** migrations/0007_data_sources.sql のシード行と同じ値(片方を変えたらもう片方も直す)。 */
export const DEFAULT_SOURCE: SyncSource = {
  id: null,
  name: '既定のシート',
  spreadsheetId: '',
  worksheet: 'フォームの回答 1',
  codeColumn: 'ID',
  includeColumns: [
    '学年',
    'クラス',
    '氏名',
    '支払い方法',
    '領収書が必要な方はチェックをお願いします。',
    '購入金額',
    '入金状況',
    '入金額',
    'ひのドッグ(個数)',
    'やきそば(個数)',
    '麦茶(個数)',
    'サイダー(個数)',
    'カルピス(個数)',
    'りんご(個数)',
    'ゲーム(個数)',
    '備考',
  ],
  excludeColumns: [],
  filterColumn: null,
  filterValues: [],
  rename: { '領収書が必要な方はチェックをお願いします。': '領収書' },
  enabled: true,
  updatedAt: null,
  updatedBy: null,
}

/** スプレッドシート ID の形: 英数字・ハイフン・アンダースコア(Google が発行する形, 10〜120文字)。 */
const SPREADSHEET_ID_RE = /^[A-Za-z0-9_-]{10,120}$/

/** スプレッドシート ID: 英数字・ハイフン・アンダースコア(Google が発行する形)。 */
export function isSafeSpreadsheetId(name: unknown): name is string {
  return typeof name === 'string' && SPREADSHEET_ID_RE.test(name)
}

/**
 * 入力からスプレッドシート ID を取り出す。
 *
 * 人間が読むのは「シートへのリンク」なので、ID の転記の手間を省くためにリンクからも出す
 * (2026-11-26: 以前は ID 部分を選択してコピーするしかなく、手間と入力ミスがあった)。
 * 受け付ける形:
 * - ID そのもの(`isSafeSpreadsheetId`)
 * - `…/spreadsheets/d/<id>`(edit・htmlview・export・プレビューなど後が続く形)
 * - `…/spreadsheets/u/<n>/d/<id>`(マルチアカウントのリンク)
 * リンクが文章の中に埋まっている(「シート: https://…」)ても拾う。末尾の `/`・クエリ・
 * `#gid=`・閉じ括弧は ID の文字クラスに含まれないので自然に落ちる。
 * 見つからなければ '' を返す(未設定 = 取り込みは 400 で拒否される。無効な値を保存しない)。
 *
 * `#gid=<数値>` はワークシートではなく sheetId(内部の数値ID)なので、ワークシート名には
 * 使わない(ワークシート名は別の欄で指定する)。
 */
export function spreadsheetIdFrom(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const s = raw.trim()
  if (SPREADSHEET_ID_RE.test(s)) return s
  const hit = s.match(/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,120})/)
  return hit?.[1] ?? ''
}

/** `spreadsheetIdFrom` がリンクから拾ったか(=-ID そのものではない)をUIの案内に使う。 */
export function spreadsheetIdWasParsedFromLink(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const s = raw.trim()
  return !SPREADSHEET_ID_RE.test(s) && spreadsheetIdFrom(s) !== ''
}

/** データセットの表示名(チップと UNIQUE キー用)。 */
export const SOURCE_NAME_MAX_LENGTH = 40

export function isSafeSourceName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= SOURCE_NAME_MAX_LENGTH
}

/**
 * UI/API から来た生データを正規化する。不正な値は DEFAULT にフォールバックする
 * (throw すると保存画面が固まるため、項目単位で補正する)。
 * spreadsheetId は空文字を許す(未設定 = 取り込み不可。API 側で 400 にする)。
 * リンク文字列からも ID を取り出す(`spreadsheetIdFrom`): 人間はシートリンクを貼るので
 * ID 部分を選択して転記する手間を省く(ID そのものはそのまま通る)。
 */
export function normalizeSource(raw: Partial<SyncSource> | null | undefined): SyncSource {
  const base = DEFAULT_SOURCE
  const spreadsheetId =
    typeof raw?.spreadsheetId === 'string' ? spreadsheetIdFrom(raw.spreadsheetId) : ''
  const name = typeof raw?.name === 'string' ? raw.name.trim().slice(0, SOURCE_NAME_MAX_LENGTH) : ''
  return {
    id: typeof raw?.id === 'number' && Number.isInteger(raw.id) ? raw.id : null,
    name: name || '名称未設定',
    spreadsheetId: isSafeSpreadsheetId(spreadsheetId) ? spreadsheetId : '',
    worksheet:
      typeof raw?.worksheet === 'string' && raw.worksheet.trim()
        ? raw.worksheet.trim()
        : null,
    codeColumn:
      typeof raw?.codeColumn === 'string' && raw.codeColumn.trim()
        ? raw.codeColumn.trim()
        : base.codeColumn,
    includeColumns: Array.isArray(raw?.includeColumns)
      ? raw!.includeColumns!.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
      : [],
    excludeColumns: Array.isArray(raw?.excludeColumns)
      ? raw!.excludeColumns!.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
      : [],
    filterColumn:
      typeof raw?.filterColumn === 'string' && raw.filterColumn.trim()
        ? raw.filterColumn.trim()
        : null,
    filterValues: Array.isArray(raw?.filterValues)
      ? raw!.filterValues!.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
      : [],
    rename:
      raw?.rename && typeof raw.rename === 'object' && !Array.isArray(raw.rename)
        ? Object.fromEntries(
            Object.entries(raw.rename).filter(
              ([from, to]) => typeof from === 'string' && from.trim() && typeof to === 'string' && to.trim(),
            ).map(([from, to]) => [from.trim(), (to as string).trim()]),
          )
        : {},
    enabled: raw?.enabled !== false,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    updatedBy: typeof raw?.updatedBy === 'string' ? raw.updatedBy : null,
  }
}

/** 複数ソースのリストを正規化する(名前重複は最初の1つだけ残す。DB の UNIQUE と同じ契約)。 */
export function normalizeSources(raw: unknown): SyncSource[] {
  const items = Array.isArray(raw) ? raw : []
  const seen = new Set<string>()
  const out: SyncSource[] = []
  for (const item of items) {
    const source = normalizeSource(item as Partial<SyncSource>)
    if (seen.has(source.name)) continue
    seen.add(source.name)
    out.push(source)
    if (out.length >= SOURCE_MAX) break
  }
  return out
}

/** 保持できるデータセット数の上限(設定画面の膨張と、シート読み取りの連打を防ぐ)。 */
export const SOURCE_MAX = 20

/** DB 行(public.sync_sources の snake_case)→ SyncSource。 */
export function sourceFromDb(row: Record<string, unknown> | null | undefined): SyncSource | null {
  if (!row) return null
  return normalizeSource({
    id: typeof row.id === 'number' ? row.id : null,
    name: typeof row.name === 'string' ? row.name : '',
    spreadsheetId: typeof row.spreadsheet_id === 'string' ? row.spreadsheet_id : '',
    worksheet: typeof row.worksheet === 'string' ? row.worksheet : null,
    codeColumn: typeof row.code_column === 'string' ? row.code_column : undefined,
    includeColumns: Array.isArray(row.include_columns) ? (row.include_columns as string[]) : [],
    excludeColumns: Array.isArray(row.exclude_columns) ? (row.exclude_columns as string[]) : [],
    filterColumn: typeof row.filter_column === 'string' && row.filter_column.trim() ? row.filter_column : null,
    filterValues: Array.isArray(row.filter_values) ? (row.filter_values as string[]) : [],
    rename: (row.rename ?? {}) as Record<string, string>,
    enabled: row.enabled !== false,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
    updatedBy: typeof row.updated_by === 'string' ? row.updated_by : null,
  })
}

/** SyncSource → DB の insert/update payload(id が null のとき=id 無し = 新規 insert)。 */
/** DB に書く1データセットの行(snake_case)。Insert/Update の形と一致させる(database.types.ts)。 */
export interface SyncSourceDbRow {
  id?: number
  name: string
  spreadsheet_id: string
  worksheet: string | null
  code_column: string
  include_columns: string[]
  exclude_columns: string[]
  filter_column: string | null
  filter_values: string[]
  rename: Record<string, string>
  enabled: boolean
  updated_at: string
}

export function sourceToDb(source: SyncSource): SyncSourceDbRow {
  const db: SyncSourceDbRow = {
    name: source.name,
    spreadsheet_id: source.spreadsheetId,
    worksheet: source.worksheet,
    code_column: source.codeColumn,
    include_columns: source.includeColumns,
    exclude_columns: source.excludeColumns,
    filter_column: source.filterColumn,
    filter_values: source.filterValues,
    rename: source.rename,
    enabled: source.enabled,
    updated_at: new Date().toISOString(),
  }
  if (source.id !== null) db.id = source.id
  return db
}

/** シートヘッダーから取り込み対象カラムを選ぶ(codeColumn は常に保持)。 */
export function selectColumns(headers: string[], source: SyncSource): string[] {
  let columns = headers
  if (source.includeColumns.length > 0) {
    columns = headers.filter((h) => source.includeColumns.includes(h))
  } else if (source.excludeColumns.length > 0) {
    columns = headers.filter((h) => !source.excludeColumns.includes(h))
  }
  if (source.codeColumn && !columns.includes(source.codeColumn)) {
    columns.push(source.codeColumn)
  }
  return columns
}

/**
 * ── カラムの「候補から選ぶ」支援(画面のチップ用)。テキスト欄(`includeColumns` / `excludeColumns`)を
 * 単一のソースとして扱い、`selectColumns` の意味(取り込みリストが空 = 全カラム − 除外)そのままにする。
 */

/** その列が今「取り込まれる」か(取り込みリストが空なら 全カラム − 除外)。 */
export function columnIncluded(name: string, include: string[], exclude: string[]): boolean {
  if (include.length > 0) return include.includes(name)
  return !exclude.includes(name)
}

/**
 * 列をタップして 取る ⇄ 除ける を切り替えた結果のリスト。
 * 取り込みリストが**空から**始まったときは「除ける」側で扱う(全カラムから除外 = 今の意味と同じ)。
 * 取り込みリストが最後から消えて空になると「全カラム」に読み替わるので、そのときは
 * 明示リストを `headers` から作り直す(1列だけ除けた状態を「全カラム」にしない)。
 */
export function toggleColumn(
  name: string,
  include: string[],
  exclude: string[],
  headers: string[],
): { include: string[]; exclude: string[] } {
  const on = columnIncluded(name, include, exclude)
  if (include.length > 0) {
    const next = on ? include.filter((c) => c !== name) : [...include, name]
    if (next.length === 0) return { include: headers.filter((h) => h !== name), exclude }
    return { include: next, exclude }
  }
  return { include, exclude: on ? [...exclude, name] : exclude.filter((c) => c !== name) }
}

/** 「すべて取り込む」(取り込み・除外とも空 = 全カラム)。 */
export function includeAllColumns(): { include: string[]; exclude: string[] } {
  return { include: [], exclude: [] }
}

/** 「今 取っている列だけ確定」(暗黙の全カラムを明示リストに写す)。 */
export function snapshotInclude(headers: string[], include: string[], exclude: string[]): string[] {
  return headers.filter((h) => columnIncluded(h, include, exclude))
}

/**
 * ↑↓ で取り込み列の**並び順**を変える(`productOrderKeys` = 取り込みリストの行順が商品表示順)。
 * 暗黙の「全カラム − 除外」から操作したときは先に明示リストに写す(順を確定しないと並び替えの意味が無い)。
 * 除けている列は順を持たないのでそのまま返す。範囲外の移動は何もしない。
 */
export function moveColumn(
  name: string,
  include: string[],
  exclude: string[],
  headers: string[],
  dir: -1 | 1,
): string[] {
  const list = include.length > 0 ? [...include] : snapshotInclude(headers, include, exclude)
  const i = list.indexOf(name)
  if (i < 0) return list
  const j = i + dir
  if (j < 0 || j >= list.length) return list
  list.splice(i, 1)
  list.splice(j, 0, name)
  return list
}

/** 取り込みリストでの位置(1始まり)。除けている列は null(順を持たない)。 */
export function columnOrderOf(name: string, include: string[], exclude: string[], headers: string[]): number | null {
  if (!columnIncluded(name, include, exclude)) return null
  if (include.length > 0) return include.indexOf(name) + 1
  return headers.filter((h) => columnIncluded(h, include, exclude)).indexOf(name) + 1
}

/** 行フィルタの値の候補を出すために読む行数の上限(実運用の回答シートは数百行)。 */
export const FILTER_VALUE_ROWS_MAX = 500
/** 候補として出す値の個数上限(画面のチップはスクロール箱に収める)。 */
export const FILTER_VALUE_MAX = 60

/**
 * 列番号(0始まり)→ Sheets の range 用の列文字(`A`..`AZ`)。ヘッダーの 52列(A1:AZ1)まで読むので
 * 0..51 の範囲で十分(`sheetHeaders` の上限と揃える)。
 */
export function columnLetterOf(index: number): string | null {
  if (index < 0 || index > 51) return null
  if (index < 26) return String.fromCharCode(65 + index)
  return `A${String.fromCharCode(65 + (index - 26))}`
}

/**
 * 行フィルタの**有効な値**の選択(候補はシートのその列の値)。`filterValues`(テキスト欄)が単一のソース。
 * 空 = 「値が非空なら有効」(`filterRows`)なので、候補のチップは「選んだ値だけ有効」の意味になる。
 */
export function filterValueIncluded(name: string, values: string[]): boolean {
  return values.includes(name)
}

/**
 * 列の値を集計して**候補**にする(1行目 = ヘッダーは数えない、空のセルは数えない)。
 * 件数が多い順、同じ件数なら値の昇順。「値が非空なら有効」の意味と揃えるため空は出さない。
 */
export function countColumnValues(
  rows: unknown[][],
  maxValues: number = FILTER_VALUE_MAX,
): { values: Array<{ value: string; count: number }>; listTruncated: boolean } {
  const counts = new Map<string, number>()
  for (const row of rows.slice(1)) {
    const raw = row[0]
    const value = typeof raw === 'string' ? raw.trim() : raw === null || raw === undefined ? '' : String(raw)
    if (!value) continue
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  const sorted = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'))
    .map(([value, count]) => ({ value, count }))
  return { values: sorted.slice(0, maxValues), listTruncated: sorted.length > maxValues }
}

/** 値をタップして 有効 ⇄ 無効 を切り替えた結果。 */
export function toggleFilterValue(name: string, values: string[]): string[] {
  return values.includes(name) ? values.filter((v) => v !== name) : [...values, name]
}

/** 設定に書いてあるのに今のヘッダーに見えない名前(列の名前が変わった = 旧設定)。 */
export function missingColumns(names: string[], headers: string[]): string[] {
  return names.filter((n) => !headers.includes(n))
}

/** worksheets 一覧から対象タイトルを選ぶ(一致なしなら最初)。 */
export function sheetTitleFor(titles: string[], worksheet: string | null): string | null {
  if (titles.length === 0) return null
  if (worksheet) {
    const hit = titles.find((t) => t === worksheet)
    if (hit) return hit
  }
  return titles[0] ?? null
}

export interface SyncRow {
  code: string
  payload: Record<string, string>
}

export interface SheetMapping {
  headers: string[]
  columns: string[]
  rows: SyncRow[]
  /** code が空だった行の数 */
  skipped: number
  /** filterColumn の行フィルタで除外した行数(code 空スキップとは別カウント) */
  filtered: number
  /** codeColumn がヘッダーに無い(設定ミス。取り込み不可) */
  codeColumnMissing: boolean
  codeColumn: string
  /** filterColumn がヘッダーに無い(設定ミス。取り込み不可) */
  filterColumnMissing: boolean
  filterColumn: string | null
}

/** シート1行目(ヘッダー)を正規化する。空セルは column_N にする(取り込み・セル参照で共通)。 */
export function normalizeHeaders(rawHeader: unknown[]): string[] {
  return rawHeader.map((h, i) => (h === undefined || h === null || h === '' ? `column_${i + 1}` : String(h)))
}

/** payload キー → シート上の元カラム名(rename を逆引き。rename 対象が無ければキー名そのまま)。 */
export function sourceColumnFor(payloadKey: string, rename: Record<string, string>): string {
  for (const [from, to] of Object.entries(rename)) {
    if (to === payloadKey) return from
  }
  return payloadKey
}

/**
 * シートの値(1行目=ヘッダー)を { code, payload } へ変換する。
 * - code が空の行はスキップ
 * - filterColumn 設定時は、そのカラムの値(trim)が filterValues のいずれかと一致する行のみ取り込む。
 *   filterValues が空リストなら「値が非空なら有効」(有効レコードの印字なら何でも通す)
 * - 空値(undefined/'')は payload に載せない
 * - rename のキー変換を適用
 */
export function mapSheetRows(values: unknown[][], source: SyncSource): SheetMapping {
  const headers = normalizeHeaders(values[0] ?? [])
  const columns = selectColumns(headers, source)
  const codeIdx = headers.indexOf(source.codeColumn)

  if (codeIdx === -1) {
    return {
      headers, columns, rows: [], skipped: 0, filtered: 0,
      codeColumnMissing: true, codeColumn: source.codeColumn,
      filterColumnMissing: false, filterColumn: source.filterColumn,
    }
  }

  const filterIdx = source.filterColumn ? headers.indexOf(source.filterColumn) : -1
  if (source.filterColumn && filterIdx === -1) {
    return {
      headers, columns, rows: [], skipped: 0, filtered: 0,
      codeColumnMissing: false, codeColumn: source.codeColumn,
      filterColumnMissing: true, filterColumn: source.filterColumn,
    }
  }

  const rows: SyncRow[] = []
  let skipped = 0
  let filtered = 0
  for (const row of values.slice(1)) {
    const code = String(row?.[codeIdx] ?? '').trim()
    if (!code) {
      skipped += 1
      continue
    }
    if (source.filterColumn && filterIdx !== -1) {
      const flag = String(row?.[filterIdx] ?? '').trim()
      const valid = source.filterValues.length > 0 ? source.filterValues.includes(flag) : flag !== ''
      if (!valid) {
        filtered += 1
        continue
      }
    }
    const payload: Record<string, string> = {}
    for (const col of columns) {
      if (col === source.codeColumn) continue
      const idx = headers.indexOf(col)
      if (idx === -1) continue
      const value = row?.[idx]
      if (value === undefined || value === null || value === '') continue
      payload[source.rename[col] ?? col] = String(value)
    }
    rows.push({ code, payload })
  }

  return {
    headers, columns, rows, skipped, filtered,
    codeColumnMissing: false, codeColumn: source.codeColumn,
    filterColumnMissing: false, filterColumn: source.filterColumn,
  }
}

/**
 * 1回の取り込み(import)で読めるシートの行数上限(暴走防止。超えたら truncated=true を返す)。
 * 旧 sync の MAX_SYNC_ROWS と同じ値。スマホ側の保存上限は shared/utils/offline の OFFLINE_ITEM_MAX。
 */
export const MAX_IMPORT_ROWS = 5000

/** import の1バッチ行数(画面のダウンロードループ。API 側で 1〜IMPORT_PAGE_MAX に補正)。 */
export const IMPORT_PAGE_SIZE = 100
export const IMPORT_PAGE_MAX = 200

export function clampImportLimit(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN
  if (!Number.isInteger(n)) return IMPORT_PAGE_SIZE
  return Math.min(IMPORT_PAGE_MAX, Math.max(1, n))
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * import の分页カーソル。**取り込み対象行の offset**(文字列)がカーソル。
 * code カーソルと違い、シート側の並び(数値昇順とは限らない)をそのまま保つ。末尾が limit 未満なら null。
 */
export function importNextCursor(rows: SyncRow[], offset: number, limit: number): string | null {
  if (rows.length < limit) return null
  return String(offset + rows.length)
}

/** /api/sync-config の応答(データセット一覧の取得・保存で同じ形を返す)。 */
export interface SourceConfigResponse {
  sources: SyncSource[]
  /** サービスアカウント鍵がサーバー側に設定されているか(未設定なら取り込み・書き込み不可) */
  serviceAccountConfigured: boolean
  /** サービスアカウントのアドレス(シートを共有する先のアドレス。ファイル一覧が空のときの案内用) */
  serviceAccountEmail: string | null
  updatedBy: string | null
  updatedAt: string | null
  /** DB のソース行が 0(0007 未適用 or 初回)。UI は既定値をそのまま表示する */
  rowMissing: boolean
}

/** /api/sheet-names の応答(選んだシートのワークシート名の一覧。失敗は ok:false)。 */
export interface SheetNamesResponse {
  spreadsheetId: string
  ok: boolean
  error: string | null
  /** 失敗の理由(画面の案内を決める。ok のときは 'ok') */
  reason: SheetAccessReason
  /** ワークシート名(シート順。最初の項目が既定の対象シート) */
  titles: string[]
  /**
   * スプレッドシート**ファイル**の名前(Sheets API の `properties.title`)。
   * リンクの貼り付けだけで選んだシートが何かを判別できる = 表示名の自動記入と「このシートです」の確認に使う。
   * 読取成功時にのみ入る(失敗は null)。
   */
  spreadsheetTitle: string | null
  /**
   * 対象ワークシートの**ヘッダー(1行目)**の列名(A1:AZ1 まで。空セルは落とす)。
   * code / 取り込み / 除外 / フィルタのカラムを「手で写す」のではなく**候補から選べる**ようにする材料。
   * 対象は `worksheet`(未指定は最初のシート)。読取失敗は null。
   */
  headers: string[] | null
  /** ヘッダー读了の対象ワークシート(不一致フォールバックは最初のシート)。 */
  headerWorksheet: string | null
}

/**
 * `GET /api/sheet-column-values`: 行フィルタのカラムの**値の候補**(その列の値の集計)。
 * シートの中身を読む(1列 + ヘッダーだけ)。`values` は件数順(多い順)、`truncated` = 読んだ行数の上限に当たった。
 */
export interface SheetColumnValuesResponse {
  spreadsheetId: string | null
  worksheet: string | null
  column: string
  ok: boolean
  error: string | null
  /** シートの読み取りの理由(`SheetAccessReason`) + `column_missing`(選ばれたカラムがヘッダーに無い)。 */
  reason: SheetAccessReason | 'column_missing'
  values: Array<{ value: string; count: number }>
  /** 読んだ行数の上限に当たった(それより下の値は候補に出ない)。 */
  truncated: boolean
  /** 集計した行数(上限の内側)。 */
  rowsRead: number
}

/**
 * シートの読み取り可否の理由。
 * `not_shared` = サービスアカウントが読めない(共有設定が必要)。貼り付けたリンクの共有案内はこれを出す。
 */
export type SheetAccessReason = 'ok' | 'key_missing' | 'id_invalid' | 'not_shared' | 'not_found' | 'read_failed'

/**
 * シート読み取りの失敗文(Google の HTTP status を載せる)から画面の理由を決める。
 * 403/401 = アクセス権無い(共有が必要)、404 = シートが無い(削除・ID誤り)、それ他は read_failed。
 */
export function sheetAccessReasonOf(message: string | null | undefined): SheetAccessReason {
  if (!message) return 'read_failed'
  const hit = message.match(/\b(40[0-9]|50[0-9])\b/)
  const status = hit ? Number(hit[1]) : 0
  if (status === 401 || status === 403) return 'not_shared'
  if (status === 404) return 'not_found'
  return 'read_failed'
}

/** /api/source-preview の応答(取り込み前にシート実測を見せる。書き込まない。読み取り失敗は ok:false)。 */
export interface SourcePreviewResponse {
  sourceId: number
  /** シート読み取りが成功したか(false なら error に理由。API は落ちない) */
  ok: boolean
  error: string | null
  sheetTitle: string | null
  /** 設定の worksheet がシート一覧にあったか(不一致は最初のシートにフォールバック) */
  worksheetMatched: boolean
  /** シートに存在したワークシート名(不一致のときの案内用) */
  sheetTitles: string[]
  headers: string[] | null
  /** 取り込み対象カラム(選別後) */
  columns: string[]
  /** payload に載るキー名(rename 適用後) */
  payloadKeys: string[]
  /** シートのデータ行数(ヘッダーを除く。上限前の実測) */
  dataRows: number
  /** 取り込み対象行数 */
  rowCount: number
  /** code が空でスキップされた行数 */
  skipped: number
  /** 行フィルタ(filterColumn/filterValues)で除外した行数 */
  filtered: number
  codeColumnMissing: boolean
  filterColumnMissing: boolean
  /** MAX_IMPORT_ROWS 超で切り捨てられたか(import は打ち切る) */
  truncated: boolean
  /** 先頭サンプル(プレビュー表示用) */
  sample: SyncRow[]
}

/** /api/import の応答(1バッチ。画面は cursor が null になるまで繰り返す)。 */
export interface ImportPageResponse {
  sourceId: number
  sheetTitle: string
  headers: string[]
  columns: string[]
  /** 取り込み対象の総行数(上限打ち切り後の値) */
  total: number
  rows: SyncRow[]
  /** 次のページカーソル(offset の文字列)。最終ページは null */
  nextCursor: string | null
  skipped: number
  filtered: number
  truncated: boolean
  /** この取り込みの基準日時(ISO。シート索引のキャッシュと同じ読み取りを指す) */
  importedAt: string
  /** このデータセットの現在の purge_epoch(0011。画面は取り込みメタに写して消去指示の比較に使う) */
  purgeEpoch: number
  /** 取り込み時の自分の users.purge_epoch(0013。リボークで +1 され、端末は自分の uid のミラーを捨てる) */
  userPurgeEpoch: number
}

/** セット番号 → A1 の列表記(0基点: 0='A', 25='Z', 26='AA')。 */
export function columnLetter(index: number): string {
  let n = index + 1
  let letters = ''
  while (n > 0) {
    n -= 1
    letters = String.fromCharCode(65 + (n % 26)) + letters
    n = Math.floor(n / 26)
  }
  return letters
}

/**
 * A1 のシート名パート。常にシングルクォート 1組で囲む(「フォームの回答 1」のような
 * 空白入りタイトルを range に載せるため)。A1 規則通り、タイトル内の ' は 2個重ねてエスケープする。
 */
export function quoteSheetTitle(title: string): string {
  return `'${title.replace(/'/g, "''")}'`
}

/** セル番地の A1 表記(rowNumber は 1起点。ヘッダーが 1行目なのでデータ行は index+2)。 */
export function a1Cell(title: string, colIndex: number, rowNumber: number): string {
  return `${quoteSheetTitle(title)}!${columnLetter(colIndex)}${rowNumber}`
}

/** プレビューに出す payload キー名(rename 適用後の集合)。 */
export function payloadKeysOf(rows: SyncRow[]): string[] {
  const keys = new Set<string>()
  for (const row of rows) for (const k of Object.keys(row.payload)) keys.add(k)
  return [...keys].sort()
}
