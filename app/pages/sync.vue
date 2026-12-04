<script setup lang="ts">
import { describeApiError } from '#shared/utils/apiError'
import type { MeState } from '#shared/utils/auth'
import {
  columnIncluded,
  columnOrderOf,
  filterValueIncluded,
  missingColumns,
  moveColumn,
  snapshotInclude,
  SOURCE_NAME_MAX_LENGTH,
  toggleFilterValue,
  toggleColumn,
  spreadsheetIdFrom,
  spreadsheetIdWasParsedFromLink,
  type ImportPageResponse,
  type SheetAccessReason,
  type SheetColumnValuesResponse,
  type SheetNamesResponse,
  type SourceConfigResponse,
  type SourcePreviewResponse,
  type SyncSource,
} from '#shared/utils/sync'
import { formatJst, type ScanConfigResponse } from '#shared/utils/scan'
import { OFFLINE_ITEM_MAX, OFFLINE_PAGE_BATCH, type OfflineMeta } from '#shared/utils/offline'
import { purgeDeviceData, type OfflineItemRow } from '~/utils/offlineStore'

/**
 * Spreadsheet **データセットの管理画面**(登録済みユーザのみ。グローバルミドルウェアが保護する)。
 *
 * 設計(doc/docs/datasets.md):
 * - 取り込み**定義**は DB(public.sync_sources)の複数行。ここで追加・編集・削除する(1行 = 1データセット)。
 * - データ本体は Supabase に置かない。この画面の「スマホに取り込み」が `GET /api/import` を
 *   最後まで読んで IndexedDB のミラーに保存し、以後の照会・一覧・記録は端末内のデータで走る。
 * - シートが唯一の正。記録・備考の書き戻しは /api/scan-flush / /api/remark-update がシートへ直接書く。
 * ログアウトは BottomNav の項目で行う(ページ内ボタンは重複)。
 */

const authState = useState<MeState | null>('auth-state', () => null)
const me = authState.value ?? await $fetch<MeState>('/api/me', { headers: useRequestHeaders(['cookie']) })
if (authState.value === null) authState.value = me

const configState = useState<SourceConfigResponse | null>('sync-config', () => null)
if (configState.value === null) {
  configState.value = await $fetch<SourceConfigResponse>('/api/sync-config', {
    headers: useRequestHeaders(['cookie']),
  }).catch(() => null)
}

const sources = computed<SyncSource[]>(() => configState.value?.sources ?? [])
const selectedIndex = ref(0)
const selected = computed<SyncSource | null>(() => sources.value[selectedIndex.value] ?? null)

// 編集フォーム(選択中のソースの値から初期化する。選択が変われば引き直す)。
const name = ref('')
const spreadsheetId = ref('')
const worksheet = ref('')
const codeColumn = ref('ID')
const includeColumns = ref('')
const excludeColumns = ref('')
const filterColumn = ref('')
const filterValues = ref('')
const renameText = ref('')
const enabledFlag = ref(true)

/**
 * 入力からスプレッドシート ID を解決する(shared/utils/sync の `spreadsheetIdFrom`)。
 * 人間が読むのはシートへのリンクなので、`…/spreadsheets/d/<id>/…` のリンクをそのまま貼れば
 * ID 部分を選択して転記しなくても済む。ID そのものもそのまま通る。
 * server の `normalizeSource` も同じ関数を使うので、保存後の表示は ID になる。
 * `#gid=` はワークシート(sheetId の数値)なのでワークシート名には使わない(別の欄で指定)。
 */
const resolvedSpreadsheetId = computed(() => spreadsheetIdFrom(spreadsheetId.value))
/** リンクから拾ったときの案内(ID そのもののときは出さない)。 */
const parsedFromLink = computed(() => spreadsheetIdWasParsedFromLink(spreadsheetId.value))

// ── シートの選択(Google Drive のアプリで探して、リンクを貼り付ける)───────────
/**
 * このアプリは Drive の一覧を作らない(Google の Drive scope を要求しない)。
 * スマホでの階層ブラウズは PC のファイル一覧のよう見栄えが整わず探す手間が多いため、
 * シートの選択は Google Drive のアプリ / Web に任せて「リンクをコピー」→ ここに貼り付ける。
 * 貼り付けた後にこのアプリが **シート名** と **ワークシートのタブ候補** を出す(`loadSheetNames`)。
 */
/** 「+ データセットを追加」が付ける仮の名前。読めたシート名でこの名前を置き換える。 */
const AUTO_DATASET_NAME_RE = /^新しいデータセット \d+$/
/** 読み取れたシート(Spreadsheet)のファイル名。URL には名前が入らないので「これを選んだ」の確認に使う。 */
const spreadsheetTitle = ref<string | null>(null)
/** 対象ワークシートのヘッダー(1行目)。カラムの候補はこのリストから選ぶ(中身は読まない)。 */
const headers = ref<string[]>([])
/** ヘッダー读了の対象タブ(server が決めた値。指定タブが無ければ最初のシート)。 */
const headerWorksheet = ref<string | null>(null)

const loadingSheetNames = ref(false)
const sheetNames = ref<string[]>([])
const sheetNamesNote = ref<string | null>(null)
/** サービスアカウントの読み取りの結果理由('not_shared' = 共有案内を出す)。 */
const sheetNamesReason = ref<SheetAccessReason>('ok')
const copiedEmail = ref(false)

/** 貼り付け・入力の連打でシート読みを連発しないための猶待(debounce)。 */
let sheetTimer: ReturnType<typeof setTimeout> | null = null

/** 現在の ID + 選ばれたタブでシート情報(タブ一覧・シート名・ヘッダー)を引き直す(猶待付き)。 */
function scheduleSheetFetch(): void {
  if (sheetTimer) clearTimeout(sheetTimer)
  if (!resolvedSpreadsheetId.value || loadingSheetNames.value) return
  sheetTimer = setTimeout(() => {
    sheetTimer = null
    void loadSheetNames(resolvedSpreadsheetId.value)
  }, 300)
}

/** ID 欄が変わったら、前のシートの情報(シート名・タブ一覧・ヘッダー・共有の確認)は捨てて、ID が解決できれば自動で引き直す。 */
watch(resolvedSpreadsheetId, (id) => {
  sheetNames.value = []
  spreadsheetTitle.value = null
  headers.value = []
  headerWorksheet.value = null
  filterValueCandidates.value = []
  filterValuesReason.value = 'ok'
  filterValueKey = ''
  sheetNamesNote.value = null
  sheetNamesReason.value = 'ok'
  copiedEmail.value = false
  if (!id) return
  scheduleSheetFetch()
  // 別のシートに変わったら、選ばれているカラムの値もそのシートの値を引き直す(watch(filterColumn) は発火しない)
  if (import.meta.client) scheduleFilterValueFetch()
})

/** タブ(ワークシート名)を変えるとそのタブのヘッダーを引き直す(カラムの候補はそのタブのもの)。 */
watch(worksheet, () => {
  scheduleSheetFetch()
  if (import.meta.client) scheduleFilterValueFetch()
})

onBeforeUnmount(() => {
  if (sheetTimer) clearTimeout(sheetTimer)
  if (filterValueTimer) clearTimeout(filterValueTimer)
})

/**
 * リンクの貼り付け。貼った文字から ID が読めるなら欄をその文字に置き換えて**即**タブ候補を引く
 * (手打ちと同じ debounce を待たない = 貼り付けたらすぐ候補が出る)。
 * ID が読めない文字を貼ったときは何もしない(v-model の入力そのまま = 下の案内が出る)。
 */
function onPaste(e: ClipboardEvent): void {
  const text = (e.clipboardData?.getData('text') ?? '').trim()
  const id = spreadsheetIdFrom(text)
  if (!id) return
  spreadsheetId.value = text
  if (sheetTimer) {
    clearTimeout(sheetTimer)
    sheetTimer = null
  }
  void loadSheetNames(id)
}

/**
 * 選んだシートを**サービスアカウントが読めるか** + ワークシート名の一覧を引く
 * (`GET /api/sheet-names` = アプリ側の鍵で読む)。タブを名前で選ぶため、兼 共有の確認
 * (候補はこのログインの Google 権限で出しているので、共有されていないシートを選べる)。
 * `reason === 'not_shared'` のとき共有案内を出す。リンクの `#gid=` は名前にならない。
 */
async function loadSheetNames(id: string): Promise<void> {
  if (!id || loadingSheetNames.value) return
  loadingSheetNames.value = true
  sheetNamesNote.value = null
  try {
    const res = await $fetch<SheetNamesResponse>('/api/sheet-names', {
      query: { spreadsheetId: id, ...(worksheet.value.trim() ? { worksheet: worksheet.value.trim() } : {}) },
      headers: useRequestHeaders(['cookie']),
    })
    sheetNames.value = res.ok ? res.titles : []
    spreadsheetTitle.value = res.ok ? res.spreadsheetTitle : null
    headers.value = res.ok ? (res.headers ?? []) : []
    headerWorksheet.value = res.ok ? res.headerWorksheet : null
    sheetNamesReason.value = res.ok ? 'ok' : res.reason
    sheetNamesNote.value = res.ok ? null : (res.error ?? 'シートの読み取りに失敗しました')
    // 自動命名(未保存の新規ドラフト)や空の名前は、読めたシート名をそのまま表示名にする
    if (res.ok && res.spreadsheetTitle && (!name.value.trim() || AUTO_DATASET_NAME_RE.test(name.value))) {
      name.value = res.spreadsheetTitle.slice(0, SOURCE_NAME_MAX_LENGTH)
    }
  } catch (e) {
    sheetNames.value = []
    sheetNamesReason.value = 'read_failed'
    sheetNamesNote.value = describeError(e)
  } finally {
    loadingSheetNames.value = false
  }
}

/** 共有先のアドレスをコピー(共有ダイアログに貼り付けて「共有されていない」を解消するため)。 */
async function copySaEmail(): Promise<void> {
  const email = serviceAccountEmail.value
  if (!email) return
  try {
    await navigator.clipboard.writeText(email)
    copiedEmail.value = true
  } catch {
    copiedEmail.value = false
    sheetNamesNote.value = 'アドレスをコピーできませんでした。表示されている文字を手でコピーしてください'
  }
}

function loadForm(source: SyncSource | null): void {
  if (!source) return
  name.value = source.name
  spreadsheetId.value = source.spreadsheetId
  worksheet.value = source.worksheet ?? ''
  codeColumn.value = source.codeColumn
  includeColumns.value = source.includeColumns.join('\n')
  excludeColumns.value = source.excludeColumns.join('\n')
  filterColumn.value = source.filterColumn ?? ''
  filterValues.value = source.filterValues.join('\n')
  renameText.value = Object.entries(source.rename).map(([from, to]) => `${from} -> ${to}`).join('\n')
  enabledFlag.value = source.enabled
}
loadForm(sources.value[0] ?? null)
watch(selected, (s) => loadForm(s))

// ── カラムの選択(ヘッダーの候補から選ぶ)─────────────────────────────────────
/** 2つのテキスト欄が単一のソース(`selectColumns` の意味そのまま: 取り込みリスト空 = 全カラム − 除外)。 */
const includeList = computed<string[]>(() => parseList(includeColumns.value))
const excludeList = computed<string[]>(() => parseList(excludeColumns.value))
/** 取り込み列の**並び順**(取り込みリストが空なら ヘッダー順の 全カラム − 除外)。表示順の preview はこれ。 */
const includeOrder = computed<string[]>(() =>
  includeList.value.length > 0
    ? includeList.value
    : headers.value.filter((h) => columnIncluded(h, includeList.value, excludeList.value)),
)
/**
 * 列の行の**表示順**。取り込み列は `includeOrder`(取り込みリストの行順 = 商品表示順)そのままに並べ、
 * 除けている列とこのタブに見えない旧名を後ろに足す(↑↓ で並び替えると**行の表示も動く** — 実測の指摘)。
 * 取り込み順の文字列表は**不要になった**(行の並びが順そのもの — 実測の指摘)。
 */
const orderedRows = computed<Array<{ name: string; inSheet: boolean; included: boolean }>>(() => {
  const rows: Array<{ name: string; inSheet: boolean; included: boolean }> = includeOrder.value.map((n) => ({
    name: n,
    inSheet: headers.value.includes(n),
    included: true,
  }))
  for (const h of headers.value) {
    if (!columnIncluded(h, includeList.value, excludeList.value)) rows.push({ name: h, inSheet: true, included: false })
  }
  for (const n of missingExclude.value) rows.push({ name: n, inSheet: false, included: false })
  return rows
})

/** ↑↓ で取り込み列の順を変える(暗黙の全カラムなら先に明示リストに写す)。 */
function moveHeader(name: string, dir: -1 | 1): void {
  includeColumns.value = moveColumn(name, includeList.value, excludeList.value, headers.value, dir).join('\n')
}

/** 取り込みリストでの位置(1始まり)。除けている列は null。 */
function orderOf(name: string): number | null {
  return columnOrderOf(name, includeList.value, excludeList.value, headers.value)
}

/** 取り込みリストが空なら「全カラム − 除外」モード(画面の要約に書く)。 */
const columnMode = computed<'include' | 'exclude'>(() => (includeList.value.length > 0 ? 'include' : 'exclude'))
/** 実際に取り込まれる列数(ヘッダー読取時の要約用)。 */
const includedCount = computed(() =>
  headers.value.filter((h) => columnIncluded(h, includeList.value, excludeList.value)).length,
)
/** 設定に書いてあるのに今のタブに見えない名前(列名が変わった旧設定)。 */
const missingInclude = computed(() => missingColumns(includeList.value, headers.value))
const missingExclude = computed(() => missingColumns(excludeList.value, headers.value))

// ── 行フィルタの値の候補(選んだ列の値を読む)───────────────────────────────────
/** 選んだカラムの値の候補(件数順)。シートの中身を読むので**カラムを選んだ後**に引き直す。 */
const filterValueCandidates = ref<Array<{ value: string; count: number }>>([])
/** 値の読み取りの理由(`ok` = 候補あり)。失敗は手入力欄を普通に出す材料になる。 */
const filterValuesReason = ref<'ok' | 'key_missing' | 'id_invalid' | 'not_shared' | 'not_found' | 'read_failed' | 'column_missing'>('ok')
const filterValuesRead = ref(0)
const filterValuesTruncated = ref(false)
const loadingFilterValues = ref(false)
/** 値の欄のソース(テキスト欄そのまま)。チップの選択はこのリストを読む。 */
const filterValueList = computed<string[]>(() => parseList(filterValues.value))

/** 候補が読めないときの案内(空 = 出さない)。手入力が残っているので入力続行はできる。 */
const filterValuesNote = computed(() => {
  if (loadingFilterValues.value || filterValuesReason.value === 'ok') return null
  const reason = filterValuesReason.value
  if (reason === 'not_shared') return 'この列の値が読めません(サービスアカウントの共有不足)。下のテキストで値を入力してください。'
  if (reason === 'not_found') return 'シートが見つかっていません。下のテキストで値を入力してください。'
  if (reason === 'column_missing') return '選ばれたカラムがこのワークシートのヘッダーに見えません(タブを変えると直ることがあります)。'
  if (reason === 'key_missing') return 'サービスアカウントの鍵が未設定なので値は読みません。'
  return '値を読めませんでした。下のテキストで値を入力してください。'
})

let filterValueTimer: ReturnType<typeof setTimeout> | null = null
/** 最後に読んだ (ID・タブ・カラム)。同じ組み合わせの再読みはしない(初期読込みとタブ読込みの重複を防ぐ)。 */
let filterValueKey = ''

/** 選んだカラムの値を集計して候補を出す(連打しない)。 */
async function loadFilterValues(column: string): Promise<void> {
  const id = resolvedSpreadsheetId.value
  if (!id) return
  const key = `${id}|${worksheet.value.trim()}|${column}`
  if (key === filterValueKey) return
  loadingFilterValues.value = true
  filterValueCandidates.value = []
  filterValuesReason.value = 'ok'
  try {
    const res = await $fetch<SheetColumnValuesResponse>('/api/sheet-column-values', {
      query: {
        spreadsheetId: id,
        column,
        ...(worksheet.value.trim() ? { worksheet: worksheet.value.trim() } : {}),
      },
      headers: useRequestHeaders(['cookie']),
    })
    filterValueCandidates.value = res.ok ? res.values : []
    filterValuesReason.value = res.ok ? 'ok' : res.reason
    filterValuesRead.value = res.rowsRead
    filterValuesTruncated.value = res.truncated
    filterValueKey = key
  } catch (e: unknown) {
    filterValueCandidates.value = []
    filterValuesReason.value = 'read_failed'
    filterValueKey = ''
    void describeApiError(e)
  } finally {
    loadingFilterValues.value = false
  }
}

/** 犹待してその列の値を引き直す。空 = フィルタなし = 候補も読まない。 */
function scheduleFilterValueFetch(): void {
  if (filterValueTimer) clearTimeout(filterValueTimer)
  const trimmed = filterColumn.value.trim()
  if (!trimmed) {
    filterValueCandidates.value = []
    filterValuesReason.value = 'ok'
    filterValueKey = ''
    return
  }
  filterValueTimer = setTimeout(() => {
    filterValueTimer = null
    void loadFilterValues(trimmed)
  }, 300)
}

/**
 * カラムを変えたら(犹待して)その列の値を引き直す。`immediate` は**保存済みの設定でカラムが既に選ばれている**
 * 場合に必要(`loadForm` が watch より先に走る = 初期値では発火しない)。SSR では引かない(クライアントのみ)。
 */
watch(filterColumn, () => {
  if (!import.meta.client) return
  filterValueCandidates.value = []
  filterValuesReason.value = 'ok'
  scheduleFilterValueFetch()
}, { immediate: true })

/** 値をタップして 有効 ⇄ 無効 を切り替える(`toggleFilterValue`)。 */
function toggleFilterValueClick(name: string): void {
  filterValues.value = toggleFilterValue(name, filterValueList.value).join('\n')
}

/** 列をタップして 取る ⇄ 除ける を切り替える(shared/utils/sync の `toggleColumn`)。 */
function toggleHeader(name: string): void {
  const next = toggleColumn(name, includeList.value, excludeList.value, headers.value)
  includeColumns.value = next.include.join('\n')
  excludeColumns.value = next.exclude.join('\n')
}

/** 取り込み・除外を空に戻す(= 全カラム)。 */
function includeEverything(): void {
  includeColumns.value = ''
  excludeColumns.value = ''
}

/** 暗黙の「全カラム − 除外」を明示の取り込みリストに写す(以後は選んだ列だけ)。 */
function freezeInclude(): void {
  includeColumns.value = snapshotInclude(headers.value, includeList.value, excludeList.value).join('\n')
  excludeColumns.value = ''
}

/** 今のタブに見えない名前を 取り込み / 除外 のリストから落とす(リネームされた列の旧設定)。 */
function dropMissingColumns(): void {
  includeColumns.value = includeList.value.filter((n) => headers.value.includes(n)).join('\n')
  excludeColumns.value = excludeList.value.filter((n) => headers.value.includes(n)).join('\n')
}

/** 改行/カンマ区切りを項目リストへ。 */
function parseList(text: string): string[] {
  return text.split(/[\n,]/).map((v) => v.trim()).filter(Boolean)
}

/** 「元 -> 新」/「元 = 新」の行を rename map に(区切りが無い行は無視)。 */
function parseRename(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    const hit = t.split(/\s*(?:->|→|=)\s*/)
    const [fromRaw, toRaw] = hit
    if (hit.length !== 2 || fromRaw === undefined || toRaw === undefined) continue
    const from = fromRaw.trim()
    const to = toRaw.trim()
    if (from && to) out[from] = to
  }
  return out
}

/** 選択中のソースのフォーム値(未保存の編集を list に写して送る)。 */
function formPayload(source: SyncSource): SyncSource {
  return {
    ...source,
    name: name.value.trim() || source.name,
    // リンク文字列からも ID を解決して送る(server でも同じ正規化走るが、ドラフトのプレビュー
    // 案内と送信値を一致させるためここで解決する)
    spreadsheetId: resolvedSpreadsheetId.value,
    worksheet: worksheet.value.trim() || null,
    codeColumn: codeColumn.value.trim() || 'ID',
    includeColumns: parseList(includeColumns.value),
    excludeColumns: parseList(excludeColumns.value),
    filterColumn: filterColumn.value.trim() || null,
    filterValues: parseList(filterValues.value),
    rename: parseRename(renameText.value),
    enabled: enabledFlag.value,
  }
}

/** 送るリスト = 全ソース(選択中のものはフォーム値で上書き)。id 無しは新規 insert。 */
function payloadSources(): SyncSource[] {
  return sources.value.map((s) => (s.id === selected.value?.id ? formPayload(s) : s))
}

const saving = ref(false)
const previewing = ref(false)
const importing = ref(false)
const importProgress = ref('')
const errorMessage = ref<string | null>(null)
const savedAt = ref<string | null>(configState.value?.updatedAt ?? null)
const preview = ref<SourcePreviewResponse | null>(null)
const importNote = ref<string | null>(null)

/** API の失敗を画面向けの案内にする(shared/utils/apiError の理由コード → 文言。401/403 もここで決める)。 */
function describeError(e: unknown): string {
  return describeApiError(e).friendly
}

async function saveSources() {
  saving.value = true
  errorMessage.value = null
  preview.value = null
  try {
    const res = await $fetch<SourceConfigResponse>('/api/sync-config', {
      method: 'POST',
      headers: useRequestHeaders(['cookie']),
      body: { sources: payloadSources() },
    })
    configState.value = res
    savedAt.value = res.updatedAt
    // 正規化された値をフォームに反映(不正入力の補正が見えるようにする)。
    // 新規作成は server が id を振る = プレビューと取り込みが使えるようになる。
    const hit = res.sources.find((s) => s.name === (name.value.trim() || selected.value?.name)) ?? res.sources[selectedIndex.value] ?? null
    loadForm(hit)
  } catch (e) {
    errorMessage.value = describeError(e)
  } finally {
    saving.value = false
  }
}

/** 新しいデータセットのドラフトを追加(保存すると id が振られ、取り込みできる)。 */
function addDataset() {
  sources.value.push({
    id: null,
    name: `新しいデータセット ${sources.value.length + 1}`,
    spreadsheetId: '',
    worksheet: null,
    codeColumn: 'ID',
    includeColumns: [],
    excludeColumns: [],
    filterColumn: null,
    filterValues: [],
    rename: {},
    enabled: true,
    updatedAt: null,
    updatedBy: null,
  })
  selectedIndex.value = sources.value.length - 1
  loadForm(sources.value[selectedIndex.value] ?? null)
  importNote.value = '新しいデータセットを作成しました(「定義を保存」で取り込みできるようになります)'
}

/** 選択中のデータセットを定義から削除(記録モードが紐づいていると server が 400 にする = 無効化を使ってください)。 */
async function removeSelected() {
  const target = selected.value
  if (!target) return
  if (target.id === null) {
    sources.value.splice(selectedIndex.value, 1)
    selectedIndex.value = 0
    loadForm(sources.value[0] ?? null)
    importNote.value = '未保存のデータセットを画面から除去しました'
    return
  }
  errorMessage.value = null
  try {
    const next = sources.value.filter((s) => s.id !== target.id)
    const res = await $fetch<SourceConfigResponse>('/api/sync-config', {
      method: 'POST',
      headers: useRequestHeaders(['cookie']),
      body: { sources: next },
    })
    configState.value = res
    selectedIndex.value = 0
    loadForm(res.sources[0] ?? null)
    importNote.value = `データセット "${target.name}" を削除しました`
  } catch (e) {
    errorMessage.value = describeError(e)
  }
}

/** 選択中のデータセットのシートを**読み取りのみ**でプレビュー(書き込まない)。 */
async function runPreview() {
  const target = selected.value
  if (target?.id == null) {
    importNote.value = 'プレビューは保存済みのデータセットで実行できます(先に「定義を保存」)'
    return
  }
  previewing.value = true
  errorMessage.value = null
  try {
    preview.value = await $fetch<SourcePreviewResponse>('/api/source-preview', {
      method: 'POST',
      headers: useRequestHeaders(['cookie']),
      body: { sourceId: target.id },
    })
  } catch (e) {
    errorMessage.value = describeError(e)
  } finally {
    previewing.value = false
  }
}


// ── スマホへの取り込み(端末内のミラー)──────────────────
const {
  meta: offlineMeta,
  metas: offlineMetas,
  activeSourceId,
  localWork,
  uidMismatch,
  queueCount: offlineQueueCount,
  refreshQueueCount,
  refreshMeta,
} = useOfflineState()

/**
 * ミラーのメタに写す **uid**(取り込んだ利用者)。auth-state が未解決なら `/api/me` で引く
 * (解決できないときは null = 取り込みしない。uid の無いメタは別ユーザが読めるので置かない)。
 */
async function currentUid(): Promise<string | null> {
  const known = authState.value?.uid
  if (known) return known
  try {
    const me = await $fetch<MeState>('/api/me')
    authState.value = me
    return me.uid
  } catch {
    return null
  }
}

/**
 * 選択中のデータセットを**この端末に取り込む**(GET /api/import の分页を最後まで読む)。
 * 取り込みは**そのデータセットのコピーだけ**を置き換える(他のデータセットのローカルコピーは温存)し、
 * 取り込んだデータセットを「作業中のデータセット」に選ぶ。
 * SW の precache 用に作業ページの HTML もためる(dev では SW が無いので素通し)。
 */
async function importToPhone() {
  const target = selected.value
  if (target?.id == null) {
    importNote.value = '取り込みは保存済みのデータセットで実行できます(先に「定義を保存」)'
    return
  }
  if (importing.value) return
  const uid = await currentUid()
  if (!uid) {
    errorMessage.value = 'ログイン情報が解決できないため取り込みできません(再ログインしてから実行してください)'
    return
  }
  importing.value = true
  errorMessage.value = null
  importNote.value = null
  const sourceId = target.id
  const rows: OfflineItemRow[] = []
  let cursor = ''
  let capped = false
  let total = 0
  try {
    for (;;) {
      const page = await $fetch<ImportPageResponse>('/api/import', {
        query: { sourceId, limit: OFFLINE_PAGE_BATCH, ...(cursor ? { cursor } : {}) },
        headers: useRequestHeaders(['cookie']),
      })
      rows.push(...page.rows.map((r) => ({ code: r.code, payload: r.payload, sourceId })))
      total = page.total
      importProgress.value = `${rows.length}/${total}件 を取り込み中…`
      if (!page.nextCursor) break
      if (rows.length >= OFFLINE_ITEM_MAX) {
        capped = true
        break
      }
      cursor = page.nextCursor
    }
    const cfg = await $fetch<ScanConfigResponse>('/api/scan-config', { query: { sourceId } })
    const meta: OfflineMeta = {
      enabled: true,
      sourceId,
      uid,
      sourceName: target.name,
      source: target,
      snapshotAt: new Date().toISOString(),
      itemCount: rows.length,
      config: cfg,
      capped,
    }
    await offlineSaveSnapshot(meta, rows)
    writeOfflineMetaToStorage(meta)
    activeSourceId.value = sourceId
    writeActiveSourceToStorage(sourceId)
    await refreshMeta()
    await refreshQueueCount()
    // オフライン起動用のページキャッシュをためる(SW が NetworkFirst で缓存)
    await fetch('/scan').catch(() => {})
    await fetch('/items').catch(() => {})
    await fetch('/').catch(() => {})
    importNote.value = `取り込み完了: "${target.name}" ${rows.length}件${capped ? `(端末の上限 ${OFFLINE_ITEM_MAX}件で打ち切り)` : ''}。作業中のデータセットを "${target.name}" に切り替えました(他のデータセットのローカルコピーは残っています)。以後の照会・一覧・記録はこの端末内のデータに対して走ります(任意のタイミングでシートへ書き戻します)。`
  } catch (e) {
    errorMessage.value = describeError(e)
  } finally {
    importing.value = false
    importProgress.value = ''
  }
}

/** 端末の全データ(全ローカルコピー)を完全削除。ためた記録は捨てずに氏名だけ除去する(確定できる)。 */
async function deleteMirror() {
  try {
    const { strippedNames, queueKept } = await purgeDeviceData()
    await refreshMeta()
    offlineQueueCount.value = queueKept
    importNote.value =
      `端末の取り込みデータとページキャッシュを削除しました${
        strippedNames > 0 ? ` / 記録の待機 ${strippedNames}件の氏名を除去しました` : ''
      }${queueKept > 0 ? ` / 待機 ${queueKept}件は code として残ります(「スキャン」で確定できます)` : ''}`
  } catch (e) {
    errorMessage.value = describeError(e)
  }
}

/** ローカルコピーを切り替えて作業する(シートは読み直さない。/scan・/items・/result が同じ選択に従う)。 */
function switchCopy(copy: OfflineMeta): void {
  writeActiveSourceToStorage(copy.sourceId)
  activeSourceId.value = copy.sourceId
  importNote.value = `作業中のデータセットを "${copy.sourceName}" に切り替えました(ローカルコピーを使うためシートは読み直しません)`
}

/** そのデータセットのローカルコピーだけを捨てる(他データセットのコピーは温存。ためた記録は氏名だけ除去して残す)。 */
async function deleteCopy(copy: OfflineMeta): Promise<void> {
  try {
    const { purgedRows, strippedNames } = await offlinePurgeSource(copy.sourceId)
    await refreshMeta()
    await refreshQueueCount()
    importNote.value = `"${copy.sourceName}" の端末コピーを削除しました(${purgedRows}行)${
      strippedNames > 0 ? ` / このデータセットの記録待機 ${strippedNames}件の氏名を除去しました` : ''
    }`
  } catch (e) {
    errorMessage.value = describeError(e)
  }
}

function sampleEntries(row: { payload: Record<string, string> }): string {
  return Object.entries(row.payload).map(([k, v]) => `${k}: ${v}`).join(' / ')
}

const serviceAccountConfigured = computed(() => configState.value?.serviceAccountConfigured ?? false)
/** シートを共有する先のアドレス(一覧が空のときの案内に載せる)。鍵が無いときは null。 */
const serviceAccountEmail = computed(() => configState.value?.serviceAccountEmail ?? null)
const rowMissing = computed(() => configState.value?.rowMissing ?? false)
/** 端末のローカルコピーの表示(複数保持。作業中のコピーを先頭に書く)。 */
const mirrorLabel = computed(() => {
  const copies = offlineMetas.value
  if (copies.length === 0) return '端末に取り込みデータはありません'
  const parts = copies.map((m) => `"${m.sourceName}" ${m.itemCount}件・取り込み ${formatJst(m.snapshotAt)}${m.capped ? '(上限で打ち切り)' : ''}${m.enabled ? '' : '(解除中)'}`)
  const active = offlineMeta.value
  if (!active) return `ローカルコピー ${copies.length}データセット: ${parts.join(' / ')}(作業中のデータセットは未取り込み)`
  if (uidMismatch.value) return `ローカルコピー ${copies.length}データセット: ${parts.join(' / ')} / 作業中 "${active.sourceName}" は別利用者が取り込んだデータ(この画面では使いません)`
  return `ローカルコピー ${copies.length}データセット: ${parts.join(' / ')} / 作業中 "${active.sourceName}"${localWork.value ? '・ローカル作業 ON' : '・ローカル作業 OFF'}`
})
/** 作業中のデータセットの id(chip の「作業中」表示用)。 */
const workingSourceId = computed(() => activeSourceId.value)
</script>


<template>
  <div class="page">
    <h1>Spreadsheet データセット</h1>

    <div v-if="errorMessage" class="error card">{{ errorMessage }}</div>
    <div v-if="importNote" class="card">{{ importNote }}</div>

    <div v-if="!serviceAccountConfigured" class="error card">
      サービスアカウント鍵がありません。Worker の secret <code>GOOGLE_SERVICE_ACCOUNT_JSON</code> に
      鍵 JSON を設定してください(リポジトリには載せません)。取り込みと書き戻しはできません。
    </div>
    <div v-if="rowMissing" class="card">
      <p class="error">データセットの定義がありません(migrations/0007 の適用、または上の「定義を保存」で作成されます)。</p>
    </div>

    <div class="card">
      <h2>データセットの選択</h2>
      <div class="chips">
        <button
          v-for="(s, i) in sources"
          :key="s.id ?? s.name"
          class="chip"
          :class="{ active: i === selectedIndex }"
          type="button"
          @click="selectedIndex = i"
        >
          {{ s.name }}<span v-if="s.id === null" class="muted">(未保存)</span><span v-if="!s.enabled" class="muted">(無効)</span>
        </button>
        <button class="chip secondary" type="button" @click="addDataset">+ データセットを追加</button>
      </div>
      <p class="muted">
        定義は DB(public.sync_sources)に複数保持します。データ本体は Supabase に置かず、
        作業する端末に取り込みます(シートが唯一の正)。
      </p>
    </div>

    <div v-if="selected" class="card">
      <h2>定義の編集: {{ selected.name }}</h2>
      <label class="label" for="dsName">表示名(選択に出る名前)</label>
      <input id="dsName" class="field" v-model="name" placeholder="例: 2026 本番のチケット" />

      <label class="label" for="spreadsheetId">スプレッドシート(Google Drive のアプリ / Web でシートを開き、「リンクをコピー」してここに貼り付け)</label>
      <input
        id="spreadsheetId"
        class="field"
        v-model="spreadsheetId"
        placeholder="例: https://docs.google.com/spreadsheets/d/1Abc-…/edit#gid=0(ID だけでも可)"
        @paste="onPaste"
      />

      <!-- 貼り付けたシートの確認。このアプリは Drive の一覧を作らない(Google の Drive 権限を昇格しない)ので、
           貼った後に<strong>アプリ側の鍵で読めた情報</strong>を出す = シート名(URL には名前が入らない)と
           ワークシートのタブ候補。貼り付けたら自動で読み、手打ちのときは 300ms 後に読む -->
      <div v-if="loadingSheetNames" class="loading">
        <span class="spinner" aria-hidden="true"></span>シートを読み込み中…
      </div>
      <!-- 貼ったシートの確認。リンクは**枠も下線も無い**さり気ない形(色と文字の大きさだけで立てる)。
           実測の指摘: 筆画が潰れて読めない → 色を accent(コントラスト 8.3:1)・15px・weight 500 にしている -->
      <p v-else-if="spreadsheetTitle" class="muted">
        このシート: <strong>{{ spreadsheetTitle }}</strong><span v-if="resolvedSpreadsheetId"> ·
          <a class="open-link" :href="`https://docs.google.com/spreadsheets/d/${resolvedSpreadsheetId}/edit`" target="_blank" rel="noopener">Drive で開く</a></span>
      </p>
      <p v-if="parsedFromLink" class="muted">
        リンクから ID を取り出しました: <span class="mono breakable">{{ resolvedSpreadsheetId }}</span>
      </p>
      <p v-else-if="spreadsheetId.trim() && !resolvedSpreadsheetId" class="muted">
        ID を読み出せません。Drive の「共有」→「リンクをコピー」でシートの URL を貼るか、ID 部分を入力してください
      </p>
      <p class="muted">
        リンクの <span class="mono">#gid=…</span> はタブの内部 ID で、ワークシート名にはなりません
        (特定のタブを読む場合は下の「ワークシート名」で指定してください)
      </p>

      <label class="label" for="worksheet">ワークシート名(空 = 最初のシート)</label>
      <input id="worksheet" class="field" v-model="worksheet" placeholder="フォームの回答 1" />
      <!-- タブ候補はワークシート名の欄の直下に出す(貼り付けた後に「このタブを選ぶ」の場所)。
           候補はアプリが読めるシート名の一覧 = 読めないシートは下の共有案内になる -->
      <div v-if="sheetNames.length" class="chips">
        <button
          v-for="t in sheetNames"
          :key="t"
          class="chip"
          :class="{ active: t === worksheet }"
          type="button"
          @click="worksheet = t"
        >{{ t }}</button>
      </div>
      <p v-if="sheetNamesNote" class="muted">{{ sheetNamesNote }}</p>
      <p v-else-if="sheetNames.length" class="muted">このシートのワークシート(選ぶと上の欄に写ります。空のままなら最初のシート)</p>
      <!-- アプリ側(サービスアカウント)が読めないときの共有導線。シートは Drive 側で選ばれているので、
           共有されていなければここで共有先を示して再確認する -->
      <p v-if="sheetNamesReason === 'not_shared'" class="share">
        このシートをアプリが読み取れません(<strong>共有されていません</strong>)。シートの共有ダイアログで
        「アプリの読み取り先」のアドレスを共有してください(閲覧/読み取りの権限で取り込みは可。
        記録を書く運用では編集の権限が必要)。共有後に下の「共有を確認」で直ります。
      </p>
      <div class="actions">
        <button class="btn secondary" type="button" :disabled="loadingSheetNames || !resolvedSpreadsheetId" @click="loadSheetNames(resolvedSpreadsheetId)">
          {{ loadingSheetNames ? '読み込み中…' : '共有を確認 / タブを見る' }}
        </button>
        <button v-if="serviceAccountEmail" class="btn secondary" type="button" @click="copySaEmail">
          {{ copiedEmail ? 'コピーしました' : '共有先のアドレスをコピー' }}
        </button>
      </div>
      <!-- 説明は折りたたみ(貼り付けの流れが本体なので、場所を取らない) -->
      <details class="notes">
        <summary>シートの選び方(Drive アプリに任せる)と共有先</summary>
        <p class="muted">
          このアプリは Drive のファイル一覧を作らず、Google の Drive 権限も要求しません。Drive のアプリか Web で目的のシートを開き、共有ダイアログの「リンクをコピー」を上の欄に貼り付けてください。貼り付くとこのアプリが読み取りできるか確認し、シート名とワークシートのタブを候補として出します
        </p>
        <!-- メールアドレスは折り返されない token なので、本文と同じ行に置くと画面幅を超えて
             ページ全体の横スクロールになる(実測)。1行目に独立で置く = 本文は折り返されない -->
        <p class="muted">アプリの読み取り先(共有する相手): <span class="mono breakable">{{ serviceAccountEmail ?? '鍵未設定' }}</span></p>
      </details>

      <!-- カラムの指定は**ヘッダーの候補から選ぶ**(シートの中身を読まずに 1行目だけ読む)。
           手書きは打ち間違いの元なので、選択・タップで決める。候補はそのタブのヘッダー = タブを変えると引き直す -->
      <label class="label" for="codeColumn">code カラム(QR 照会キー)</label>
      <!-- 選べるのは1つだけ = **ドロップダウン**(チップより場所を取らず、同じ大きさで揃う)。候補が無ければ手入力のまま -->
      <select v-if="headers.length" id="codeColumn" class="field" v-model="codeColumn">
        <option v-for="h in headers" :key="h" :value="h">{{ h }}</option>
        <!-- 旧設定でこのタブに見えない名前は選中のまま出せる(選べないと「今の値」が見えない) -->
        <option v-if="codeColumn.trim() && !headers.includes(codeColumn.trim())" :value="codeColumn.trim()">
          {{ codeColumn.trim() }}(このタブに見えない)
        </option>
      </select>
      <input v-else id="codeColumn" class="field" v-model="codeColumn" placeholder="ID" />
      <p v-if="headers.length && codeColumn.trim() && !headers.includes(codeColumn.trim())" class="error">
        code カラム "{{ codeColumn.trim() }}" はこのシートのヘッダーに見えません(取り込みは失敗します)
      </p>

      <label class="label">取り込みカラム(**行の並びが取り込み順 = 商品表示順**。タップで 取る ⇄ 除ける、↑↓ で並び替える)</label>
      <!-- 列の選択は**均一の行**(チップは名前によって幅がまちまち = 実測の指摘「統一感がない」)。
           1行 = 状態(✓ / 除)+ 名前 + 取り込み順の番号 + ↑↓。**行の並びそのものが取り込み順**(↑↓ で表示も動く)。 -->
      <div v-if="headers.length" class="col-list">
        <div
          v-for="row in orderedRows"
          :key="row.name"
          class="col-row"
          :class="{ off: !row.included, missing: !row.inSheet }"
        >
          <button class="col-toggle" type="button" :aria-pressed="row.included" @click="toggleHeader(row.name)">
            <span class="col-check">{{ row.included ? '✓' : '除' }}</span>
            <span class="col-name">{{ row.name }}</span>
            <span v-if="!row.inSheet" class="col-suffix">(このタブに見えない)</span>
          </button>
          <span class="col-num">{{ orderOf(row.name) ?? '' }}</span>
          <span class="col-move">
            <button class="col-btn" type="button" :disabled="orderOf(row.name) === 1" @click="moveHeader(row.name, -1)">↑</button>
            <button class="col-btn" type="button" :disabled="orderOf(row.name) === includeOrder.length" @click="moveHeader(row.name, 1)">↓</button>
          </span>
        </div>
      </div>
      <div v-if="headers.length" class="actions">
        <button class="btn secondary" type="button" @click="includeEverything">すべて取り込む</button>
        <button class="btn secondary" type="button" @click="freezeInclude">今 取っている列だけ確定</button>
      </div>
      <p v-if="missingInclude.length || missingExclude.length" class="error">
        このタブに見えない名前が設定に残っています: {{ [...missingInclude, ...missingExclude].join(', ') }}
      </p>
      <div v-if="missingInclude.length || missingExclude.length" class="actions">
        <button class="btn secondary danger" type="button" @click="dropMissingColumns">このタブに見えない名前を消す</button>
      </div>

      <label class="label" for="filterColumn">行フィルタのカラム(有効レコードを表す列。空 = フィルタなし)</label>
      <select v-if="headers.length" id="filterColumn" class="field" v-model="filterColumn">
        <option value="">フィルタなし</option>
        <option v-for="h in headers" :key="h" :value="h">{{ h }}</option>
        <option v-if="filterColumn.trim() && !headers.includes(filterColumn.trim())" :value="filterColumn.trim()">
          {{ filterColumn.trim() }}(このタブに見えない)
        </option>
      </select>
      <input v-else id="filterColumn" class="field" v-model="filterColumn" placeholder="例: 有効 / 入金状況" />

      <!-- 値は**カラムを選んだ後に**指定する流れなので折りたたみに入れない(実測の指摘)。
           選んだ列の値を読んで候補を出す = タップで 有効 ⇄ 無効(複数選べる)。値を集計するのはこの API のみ -->
      <label class="label" for="filterValues">有効な値({{ filterValueList.length ? `選んだ ${filterValueList.length}値だけ有効` : '空 = 値が非空なら有効' }})</label>
      <div v-if="loadingFilterValues" class="loading">
        <span class="spinner" />この列の値を読んでいます…
      </div>
      <div v-else-if="filterValueCandidates.length" class="chips scroll-chips">
        <button
          v-for="v in filterValueCandidates"
          :key="v.value"
          class="chip"
          :class="{ active: filterValueIncluded(v.value, filterValueList) }"
          type="button"
          @click="toggleFilterValueClick(v.value)"
        >
          <span class="mark">{{ filterValueIncluded(v.value, filterValueList) ? '✓' : '' }}</span>{{ v.value }}
          <span class="chip-count">{{ v.count }}</span>
        </button>
      </div>
      <p v-if="filterValuesNote" class="error">{{ filterValuesNote }}</p>
      <p v-else-if="filterValueCandidates.length" class="muted">
        読んだ行数: {{ filterValuesRead }}行{{ filterValuesTruncated ? '(上限まで読んだ = それ下の行の値は候補にありません)' : '' }}
      </p>
      <!-- 候補が読めたときは手入力欄を折りたたみ(フォールバック)。読めないときは普通に出す(入力は続行できる) -->
      <details v-if="filterValueCandidates.length" class="notes">
        <summary>有効な値をテキストで(候補が読めないときのフォールバック)</summary>
        <textarea id="filterValues" class="field" rows="3" v-model="filterValues"></textarea>
      </details>
      <template v-else>
        <textarea id="filterValues" class="field" rows="3" v-model="filterValues"></textarea>
      </template>

      <!-- 手入力の欄は**フォールバック**(候補が読めないとき・列名が変わったとき)なので折りたたみ。
           普段は行の並びと ↑↓ で順を表す(実測の指摘「折りたたんで普段は見えなくて良い」) -->
      <details class="notes">
        <summary>テキストで直接編集(取り込み / 除外のリスト、キー名の変更)</summary>
        <label class="label" for="includeColumns">取り込みカラム(改行/カンマ区切り。この行順が商品表示順)</label>
        <textarea id="includeColumns" class="field" rows="4" v-model="includeColumns"></textarea>

        <label class="label" for="excludeColumns">除外カラム(取り込みカラムが空のとき有効)</label>
        <textarea id="excludeColumns" class="field" rows="2" v-model="excludeColumns"></textarea>

        <label class="label" for="rename">キー名の変更(1行 1ペア: <span class="mono">元 -&gt; 新</span>)</label>
        <textarea id="rename" class="field" rows="3" v-model="renameText"></textarea>
      </details>

      <label class="label checkbox">
        <input id="dsEnabled" type="checkbox" v-model="enabledFlag" />
        このデータセットを運用に載せる(オフにすると選択に出ません。削除はしません)
      </label>

      <p v-if="savedAt" class="muted">最終保存: {{ savedAt }}<span v-if="configState?.updatedBy"> ({{ configState.updatedBy }})</span></p>

      <div class="actions">
        <button class="btn secondary" type="button" :disabled="saving" @click="saveSources">
          {{ saving ? '保存中…' : '定義を保存' }}
        </button>
        <button class="btn secondary" type="button" :disabled="previewing || !resolvedSpreadsheetId" @click="runPreview">
          {{ previewing ? '読み込み中…' : 'シートをプレビュー' }}
        </button>
        <button class="btn" type="button" :disabled="importing || !resolvedSpreadsheetId" @click="importToPhone">
          {{ importing ? '取り込み中…' : 'このスマホに取り込む' }}
        </button>
        <button class="btn secondary" type="button" @click="removeSelected">このデータセットを削除</button>
      </div>
      <p v-if="importProgress" class="muted">{{ importProgress }}</p>
    </div>

    <div class="card">
      <h2>この端末のデータ</h2>
      <p class="muted">{{ mirrorLabel }}</p>
      <!-- ローカルコピー(複数保持)。切り替えはシートを読み直さず、削除はこのコピーだけ捨てる -->
      <div v-if="offlineMetas.length" class="chips">
        <button
          v-for="copy in offlineMetas"
          :key="copy.sourceId"
          class="chip"
          :class="{ active: copy.sourceId === workingSourceId }"
          type="button"
          @click="switchCopy(copy)"
        >切り替えて作業: {{ copy.sourceName }}<span class="muted"> {{ copy.itemCount }}件</span><span v-if="!copy.enabled" class="muted">(解除中)</span></button>
        <button
          v-for="copy in offlineMetas"
          :key="`rm-${copy.sourceId}`"
          class="chip secondary danger"
          type="button"
          @click="deleteCopy(copy)"
        >このコピーを削除: {{ copy.sourceName }}</button>
      </div>
      <p class="muted">
        取り込み済みのデータセットに対して、照会・一覧・スキャン記録が走ります(通信があるときもローカル優先)。
        複数のデータセットをこの端末に同時に保持でき、切り替えは取り込み直しなしでローカルコピーを引き当てます。
        記録の待機 {{ offlineQueueCount }}件は「スキャン」画面で任意のタイミングにシートへ書き戻します。
      </p>
      <p v-if="uidMismatch" class="error">
        作業中のデータは別の利用者が取り込んだものです(氏名・備考を含むためこの画面では使いません)。
        下の「端末のデータを完全に削除」で捨てられます。
      </p>
      <div class="actions">
        <NuxtLink class="btn secondary" to="/scan">スキャン(作業)</NuxtLink>
        <NuxtLink class="btn secondary" to="/items">一覧</NuxtLink>
        <!-- 全ミラー + localStorage + ページキャッシュをまとめて捨てる(記録の待機は氏名だけ除去して残す) -->
        <button class="btn secondary danger" type="button" @click="deleteMirror">端末のデータを完全に削除</button>
      </div>
    </div>


    <div v-if="preview" class="card">
      <h2>プレビュー結果</h2>
      <p v-if="!preview.ok" class="error">シートを読み取れません: {{ preview.error }}</p>
      <template v-else>
        <p class="muted">シート: {{ preview.sheetTitle }} / データ {{ preview.dataRows }}行(code 空スキップ {{ preview.skipped }} / 行フィルタ除外 {{ preview.filtered }})</p>
        <p class="muted">取り込み対象 {{ preview.rowCount }}件 / payload のキー: {{ preview.payloadKeys.join(', ') }}</p>
        <p v-if="preview.truncated" class="error">シートがサーバー側の上限を超えています。取り込みは打ち切られます。</p>
        <p v-if="!preview.worksheetMatched" class="muted">
          設定のワークシート名が見つからないため「{{ preview.sheetTitle }}」を使用しました。(シート一覧: {{ preview.sheetTitles.join(', ') }})
        </p>
        <p v-if="preview.codeColumnMissing" class="error">code カラムがヘッダーにありません。</p>
        <p v-if="preview.filterColumnMissing" class="error">行フィルタのカラムがヘッダーにありません。</p>
        <p class="muted">ヘッダー {{ preview.headers?.length ?? 0 }} columns: {{ preview.headers?.join(', ') }}</p>
        <p class="muted">取り込み対象カラム: {{ preview.columns.join(', ') }}</p>
        <table v-if="preview.sample.length" class="sample">
          <tbody>
            <tr v-for="row in preview.sample" :key="row.code">
              <td class="mono">{{ row.code }}</td>
              <td>{{ sampleEntries(row) }}</td>
            </tr>
          </tbody>
        </table>
        <p class="muted">サンプルは先頭 {{ preview.sample.length }}行のみ表示しています。</p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.label {
  display: block;
  color: var(--muted);
  font-size: 13px;
  margin: 12px 0 6px;
}

.label.checkbox {
  display: flex;
  gap: 8px;
  align-items: center;
}

.mono {
  font-family: ui-monospace, "SFMono-Regular", Menlo, monospace;
  font-size: 13px;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  border: 1px solid #334155;
  border-radius: 8px;
  padding: 6px 10px;
  background: #0f172a;
  color: var(--text);
  font-size: 13px;
}

.chip.active {
  border-color: var(--accent, #38bdf8);
  background: #1e293b;
}

.chip.danger {
  color: var(--danger, #f87171);
}

/* カラムの候補(ヘッダー)。長いシートだと 30列以上になるので**スクロール箱**にして場所を取らない */
/* 列の選択は**均一の行**(チップは名前によって幅がまちまち = 実測の指摘「統一感がない」)。
   1行 = 状態(✓ / 除)+ 名前 + 取り込み順の番号 + ↑↓。長いシートはスクロール箱に収める */
.col-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 230px;
  overflow-y: auto;
  margin-top: 6px;
}

.col-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 4px 8px;
  border: 1px solid #2b3a52;
  border-radius: 8px;
  background: #111c2b;
}

.col-row.off {
  border-color: #334155;
  background: #0d1722;
}

.col-toggle {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px 4px;
  border: 0;
  background: transparent;
  font-size: 15px;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.col-toggle:hover,
.col-toggle:focus-visible {
  color: var(--accent, #38bdf8);
}

.col-check {
  min-width: 22px;
  color: var(--accent, #38bdf8);
}

.col-row.off .col-check {
  color: var(--danger, #f87171);
}

.col-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 取り込み順の番号(並び順が商品表示順なので位置が見える) */
.col-num {
  min-width: 24px;
  font-size: 12px;
  color: var(--accent, #38bdf8);
  text-align: center;
}

.col-row.off .col-num {
  color: #475569;
}

.col-move {
  display: flex;
  gap: 6px;
}

/* ↑↓ は「並び順を変える」操作なので**見えていなければならない**(実測の指摘「矢印キーが見えない」)。
   小さな暗い枠では消える → 44x44px・20px・accent の文字(コントラスト 6.7:1)にする */
.col-btn {
  min-width: 44px;
  min-height: 44px;
  padding: 8px 10px;
  border: 1px solid #4b6a8f;
  border-radius: 8px;
  background: #1b2b3f;
  color: var(--accent, #38bdf8);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}

.col-btn:hover:not(:disabled),
.col-btn:focus-visible {
  border-color: var(--accent, #38bdf8);
  background: #22364e;
  color: #7dd6f5;
}

/* 効かない場所(先頭の ↑ / 最後尾の ↓)も**薄く消えない**(無効は色と枠で示す) */
.col-btn:disabled {
  color: var(--muted, #94a3b8);
  border-color: #334155;
  background: #0d1722;
  cursor: default;
}

/* 値の候補の件数(「有効な値がこの値を持つ行が何本あるか」) */
.chip-count {
  margin-left: 6px;
  font-size: 12px;
  color: var(--muted, #94a3b8);
}

/* このタブに見えない旧名(リネームされた列)は行の末尾に注記を添える */
.col-row.missing {
  border-color: #5b3a44;
}

.col-suffix {
  font-size: 12px;
  color: var(--danger, #f87171);
  white-space: nowrap;
}

/* カラムのチップはタップで切り替わる(実測の指摘「クリック感が無い」対策: hover でアクセント) */
.chip:hover,
.chip:focus-visible {
  border-color: var(--accent, #38bdf8);
  cursor: pointer;
}

.scroll-chips {
  max-height: 200px;
  overflow-y: auto;
  margin-top: 6px;
}

/* 今 取り込まれない列(除けている)は薄く見せる = ✓ と 除 の区別が一目で分かる */
.chip.excluded {
  border-color: #3a4a63;
  color: var(--muted, #94a3b8);
}

.mark {
  margin-right: 4px;
  color: var(--accent, #38bdf8);
}

.chip.excluded .mark {
  color: var(--danger, #f87171);
}

/* シートを開くリンク(案内文の中にさり気なく置く)。色と大きさだけで立て、枠・下線は無い */
.open-link {
  font-size: 15px;
  font-weight: 500;
}

/* 貼り付けた後のシート読み中(ボタン押しが効いていることを見せる) */
.loading {
  display: flex;
  gap: 8px;
  align-items: center;
  margin: 8px 0;
  font-size: 13px;
  color: var(--muted, #94a3b8);
}

.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid #334155;
  border-top-color: var(--accent, #38bdf8);
  border-radius: 50%;
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* 共有されていないときの案内(アプリが読めない = 取り込みは失敗する)。共有導線を目立たせる */
.share {
  border: 1px solid var(--danger, #f87171);
  border-radius: 8px;
  padding: 8px 10px;
  margin-top: 8px;
  color: var(--danger, #f87171);
  font-size: 13px;
}

/**
 * 折り返されない長い token(メールアドレス・シート ID)を強制的に折り返す。
 * `mono` は等幅の長い文字列なので、折り返し指定が無いと要素が画面幅を超えて
 * ページ全体の横スクロールになる(実測: 共有先のアドレスの案内行)。
 */
.breakable {
  overflow-wrap: anywhere;
  word-break: break-word;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.sample {
  width: 100%;
  border-collapse: collapse;
  margin-top: 8px;
  font-size: 13px;
}

.sample td {
  border-top: 1px solid #334155;
  padding: 6px 4px;
  vertical-align: top;
  color: var(--muted);
}

.sample td.mono {
  color: var(--text);
  white-space: nowrap;
}
</style>

