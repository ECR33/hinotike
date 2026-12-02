<script setup lang="ts">
import { describeApiError } from '#shared/utils/apiError'
import { DRIVE_BROWSE_SCOPE, type MeState } from '#shared/utils/auth'
import {
  drivePathLabel,
  SOURCE_NAME_MAX_LENGTH,
  spreadsheetIdFrom,
  spreadsheetIdWasParsedFromLink,
  type DriveFileEntry,
  type DriveFileListResponse,
  type DriveFolderEntry,
  type DriveGroup,
  type ImportPageResponse,
  type SheetAccessReason,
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

/**
 * Drive のブラウザ scope(`drive.metadata.readonly`)の**昇格ラウンド**へのリンク。
 * 通常ログインは Drive の scope を要求しないので、ファイルブラウザを使うときだけここから承認する
 * (Google は incremental authorization で承認済み scope を再同意しない)。サーバーリダイレクトなので
 * 素の a href の意味を保つ(GoogleLoginButton が preventDefault + nextTick でスピナーを出す)。
 */
const driveGrantHref = `/api/auth/login?scope=${encodeURIComponent(DRIVE_BROWSE_SCOPE)}&returnTo=${encodeURIComponent('/sync')}`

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

// ── ファイルブラウザ(Drive のフォルダをたどってシートを選ぶ)──────────────────
/** 「+ データセットを追加」が付ける仮の名前。ファイルを選ぶとこの名前をファイル名に置き換える。 */
const AUTO_DATASET_NAME_RE = /^新しいデータセット \d+$/

const browsing = ref(false)
const driveSearch = ref('')
/** 作業中のフォルダ/共有ドライブ(null = ルート `/`)。 */
const driveFolderId = ref<string | null>(null)
/** ルート `/` から現在の位置までの名前列(パンクリンク。server が返したパスを写す)。 */
const drivePath = ref<DriveFolderEntry[]>([])
/** 群ごとの一覧(ルート `/`: マイドライブ直下 / 共有されている項目 / 共有ドライブ。フォルダの中: 1群)。 */
const driveGroups = ref<DriveGroup[]>([])
const driveNote = ref<string | null>(null)
/** 一覧から選んだファイル(ID 欄を直接編集すると消える = 表示は現在の ID に従う)。 */
const pickedFile = ref<DriveFileEntry | null>(null)

const loadingSheetNames = ref(false)
const sheetNames = ref<string[]>([])
const sheetNamesNote = ref<string | null>(null)
/** サービスアカウントの読み取りの結果理由('not_shared' = 共有案内を出す)。 */
const sheetNamesReason = ref<SheetAccessReason>('ok')
const copiedEmail = ref(false)

/** ID 欄が変わったら、前のシートの情報(選んだファイル・タブ一覧・共有の確認)は捨てて再取得できるようにする。 */
watch(resolvedSpreadsheetId, (id) => {
  pickedFile.value = id && pickedFile.value && pickedFile.value.id === id ? pickedFile.value : null
  sheetNames.value = []
  sheetNamesNote.value = null
  sheetNamesReason.value = 'ok'
  copiedEmail.value = false
})

/**
 * 現在の位置の一覧を出す(`GET /api/drive-files?folder=&search=`)。
 * **このログイン中のユーザの Google 権限**で読む = そのユーザが Drive で見ているものだけが候補
 * (サービスアカウントの権限で読むと、共有されているものすべてが見えて漏れる)。
 * ルート `/` は群に分ける: **マイドライブの直下** / **共有されている項目**(Shared with me)。
 *   ブラウズ scope は `drive.metadata.readonly` なので `drives.list` は読めない(実測: 403)= 共有ドライブ群は出ない。
 * フォルダ(名前順)を先、シート(更新日時新しい順)を後に並べる。シートには親フォルダのパスが付く
 * = 同名のシートが見分けられる(実運用で「チケット」の同名が多数あり、名前だけでは選べなかった)。
 * 失敗は `driveNote` に出すだけ(API は落ちない = 下の ID/リンクの手入力はそのまま使える)。
 */
async function browseFiles(): Promise<void> {
  if (browsing.value) return
  browsing.value = true
  driveNote.value = null
  try {
    const res = await $fetch<DriveFileListResponse>('/api/drive-files', {
      query: {
        ...(driveFolderId.value ? { folder: driveFolderId.value } : {}),
        ...(driveSearch.value.trim() ? { search: driveSearch.value.trim() } : {}),
      },
      headers: useRequestHeaders(['cookie']),
    })
    driveGroups.value = res.groups
    drivePath.value = res.path
    const counts = res.groups.map((g) => `${g.label || 'この場所'}: ${g.folders.length + g.files.length}件`)
    const total = res.groups.reduce((n, g) => n + g.folders.length + g.files.length, 0)
    const where = res.path.length ? `"${res.path[res.path.length - 1]?.name}" の中` : '/(マイドライブの直下 + 共有されている項目)'
    driveNote.value = res.ok
      ? total === 0
        ? `${where}にフォルダもシートがありません${res.search ? ` (検索: "${res.search}")` : ''} — このログインの Google 権限で見える範囲が空です(共有されていないシートは候補に出ません)`
        : `${where}: ${counts.join(' / ')}${res.truncated ? '(上位のみ。名前で絞り込んでください)' : ''} — シートを選ぶと ID とワークシートのタブがこの欄に写ります`
      : (res.error ?? '一覧を取得できません(Drive API が有効か、このログインの Drive の権限を確認してください)')
  } catch (e) {
    driveGroups.value = []
    driveNote.value = describeError(e)
  } finally {
    browsing.value = false
  }
}

/**
 * フォルダ(または共有ドライブ)の中に入る(一覧を作り直す。選ばなかったままでも ID 欄は変わらない)。
 * **検索語は払う**: 検索語が残るとその語に一致する項目しか出ないので、検索で出した共有ドライブや
 * フォルダを開くと中身が見えない(実測: 「日野学園」で検索して「日野学園PTAドライブ」を開いたら空)。
 * Drive の UI も階層を移動すると検索語を解くので同じ扱いにする。
 */
async function openFolder(folder: DriveFolderEntry): Promise<void> {
  driveFolderId.value = folder.id
  driveSearch.value = ''
  await browseFiles()
}

/** ルート `/`(マイドライブの直下 + 共有されている項目)に戻る。検索語も解く。 */
async function backToRoot(): Promise<void> {
  driveFolderId.value = null
  driveSearch.value = ''
  await browseFiles()
}

/** パンクリンクの n番目の位置に戻る(その階層の一覧を作り直す。検索語も解く)。 */
async function backToCrumb(index: number): Promise<void> {
  const hit = drivePath.value[index]
  if (!hit) return
  driveFolderId.value = hit.id
  driveSearch.value = ''
  await browseFiles()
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
      query: { spreadsheetId: id },
      headers: useRequestHeaders(['cookie']),
    })
    sheetNames.value = res.ok ? res.titles : []
    sheetNamesReason.value = res.ok ? 'ok' : res.reason
    sheetNamesNote.value = res.ok ? null : (res.error ?? 'シートの読み取りに失敗しました')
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

/** ファイルを選ぶ → ID 欄に写し、仮の名前をファイル名に直し、そのシートのタブ一覧を引く。 */
function pickFile(f: DriveFileEntry): void {
  pickedFile.value = f
  spreadsheetId.value = f.id
  worksheet.value = ''
  // 同名のシートが多いので、選んだものがどのフォルダのシートかを選んだ注記にも残す
  driveNote.value = `"${f.name}${f.folderPath ? ` (${f.folderPath})` : ''}" を選びました(このシートのタブ一覧を読み込んでいます)`
  // 自動命名(未保存の新規ドラフト)や空の名前は、選んだシート名をそのまま表示名にする
  if (!name.value.trim() || AUTO_DATASET_NAME_RE.test(name.value)) {
    name.value = f.name.slice(0, SOURCE_NAME_MAX_LENGTH)
  }
  void loadSheetNames(f.id)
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

      <label class="label" for="spreadsheetId">スプレッドシート(下の「ファイルを探す」で選ぶか、ID / シートのリンクを直接入力)</label>
      <input
        id="spreadsheetId"
        class="field"
        v-model="spreadsheetId"
        placeholder="例: https://docs.google.com/spreadsheets/d/1Abc-…/edit#gid=0(ID だけでも可)"
      />

      <!-- ファイルブラウザは**データセットの管理者**(users.can_manage_dataset。0014)だけに出す。
           大多数のユーザは設定済みの状態で QR をスキャンするだけなので、Drive の権限を昇格しない
           = 一覧を作る面そのものが管理者の範囲になる(漏洩面の縮小)。ID/リンクの手入力は誰でも使える -->
      <div v-if="me.canManageDataset" class="browser">
        <!-- 通常ログインは Drive の scope を持たない(provider 既定のみ)。押したときだけ
           `drive.metadata.readonly`(名前・場所・更新日時・リンクだけ。シートの中身は読まない)を
           承認する昇格ラウンドに入る(Google の incremental authorization = 承認済み scope は再同意しない) -->
        <div v-if="!me.driveScope" class="grant">
          <GoogleLoginButton :href="driveGrantHref" label="Driveでファイルを探す(権限の昇格)" />
          <p class="muted">Drive のファイル<strong>情報</strong>(名前・場所・更新日時・リンク)だけ読みます。シートの中身は読みません。承認済みならこのボタンは出ません</p>
        </div>
        <!-- 階層の位置(パンクリンク)。ルート `/` = このログインの Google 権限で見える最上位 -->
        <div class="crumbs">
          <button class="chip" :class="{ active: driveFolderId === null }" type="button" @click="backToRoot">/</button>
          <button
            v-for="(c, i) in drivePath"
            :key="c.id"
            class="chip"
            :class="{ active: i === drivePath.length - 1 }"
            type="button"
            @click="backToCrumb(i)"
          >{{ c.name }}</button>
        </div>
        <div class="browser-bar">
          <input
            id="driveSearch"
            class="field grow"
            v-model="driveSearch"
            placeholder="フォルダ名 / シート名で検索(空 = この階層の一覧)"
            @keydown.enter.prevent="browseFiles"
          />
          <button class="btn secondary" type="button" :disabled="browsing" @click="browseFiles">
            {{ browsing ? '読み込み中…' : 'ファイルを探す' }}
          </button>
        </div>
        <!-- 読み込み中は行を伏せて「動いている」ことが分かるようにする(実測: フォルダをクリックすると
             変化が無く、動いているか分からなかった)。古い一覧が残っていると「効かない」に見える -->
        <div v-if="browsing" class="loading">
          <span class="spinner" aria-hidden="true"></span>一覧を読み込み中…
        </div>
        <!-- 群の見出し。ルート `/` は「マイドライブの直下 / 共有されている項目 / 共有ドライブ」に分ける
             (Drive の files.list は親の条件を付けないと全階層を返すので、階層の入口は親の形で決める)。
             フォルダ行は「名前」が出るので、自動作成された識別子のような名前が IDのように見える
             (実測: 32文字の16進のような名前のフォルダが並んでいた) = 群と種類を明示する -->
        <div v-if="!browsing" v-for="(g, gi) in driveGroups" :key="gi" class="group">
          <p class="group-label">
            {{ g.label || 'この場所の中' }}<span class="muted">({{ g.folders.length }}フォルダ / {{ g.files.length }}シート)</span>
          </p>
          <div v-if="g.folders.length" class="folders">
            <button
              v-for="d in g.folders"
              :key="d.id"
              class="folder"
              :class="{ active: d.id === driveFolderId }"
              type="button"
              :title="d.id"
              @click="openFolder(d)"
            >
              <span class="folder-mark">{{ d.kind === 'drive' ? '◆' : '▸' }}</span><span class="fname">{{ d.name }}</span>
              <!-- 「中に入る」の文言は不要(▸ の行をタップすれば中が見える = 体感的に分かる)。
                   共有ドライブだけ種類を載せる = 一覧を縦に膨らませない -->
              <span v-if="d.kind === 'drive'" class="file-place">共有ドライブ</span>
            </button>
          </div>
          <div v-if="g.files.length" class="files">
            <button
              v-for="f in g.files"
              :key="f.id"
              class="file"
              :class="{ active: f.id === resolvedSpreadsheetId }"
              type="button"
              @click="pickFile(f)"
            >
              <span class="fname">{{ f.name }}</span>
              <!-- 場所(親フォルダのパス)。同名のシートが並ぶとき、これが区別の決め手になる。
                   長いパスは末尾2段だけ出す(title に全体) = 候補行が縦に膨らまない -->
              <span v-if="f.folderPath" class="file-place" :title="f.folderPath">{{ drivePathLabel(f.folderPath) }}</span>
              <span v-if="f.modifiedTime" class="muted">{{ formatJst(f.modifiedTime) }}</span>
              <span class="file-id mono muted">{{ f.id }}</span>
            </button>
          </div>
        </div>
        <p v-if="driveNote" class="muted">{{ driveNote }}</p>
        <p v-if="pickedFile" class="muted">
          選択中: {{ pickedFile.name }}<span v-if="pickedFile.folderPath">({{ pickedFile.folderPath }})</span><span v-if="pickedFile.webViewLink"> /
            <a :href="pickedFile.webViewLink" target="_blank" rel="noopener">シートを開く</a></span>
        </p>
        <!-- 説明は一覧の後(折りたたみ)。実測の指摘: 「このログインの権限…」の説明が場所を取り、
             検索結果より前に来てコンテンツに集中できない = 結果を先、説明は畳む -->
        <details class="notes">
          <summary>この一覧について(権限・共有先・階層の動き)</summary>
          <p class="muted">
            一覧は<strong>このログイン(Google)の権限</strong>で見える範囲です(<strong>ファイルの情報だけ</strong>: 名前・場所・更新日時・リンク。シートの中身は読みません)。あなたの Drive で見えないものは候補に出ません。選んだシートをアプリが読めるかは下の「共有を確認」で見ます
          </p>
          <p class="muted">▸ はフォルダ、◆ は共有ドライブ。階層を移動すると<strong>検索語は解れます</strong>(検索語が残るとその語に一致するものしか出ない)。行を選ぶと ID 欄に写るのはスプレッドシートだけです</p>
          <!-- メールアドレスは折り返されない token なので、本文と同じ行に置くと画面幅を超えて
               ページ全体の横スクロールになる(実測)。1行目に独立で置く = 本文は折り返されない -->
          <p class="muted">アプリの読み取り先(共有する相手): <span class="mono breakable">{{ serviceAccountEmail ?? '鍵未設定' }}</span></p>
        </details>
      </div>
      <p v-else class="muted">ファイルブラウザはデータセットの管理者(users.can_manage_dataset)だけが使えます。ID やリンクの手入力はそのまま使えます</p>

      <p v-if="parsedFromLink" class="muted">
        リンクから ID を取り出しました: <span class="mono breakable">{{ resolvedSpreadsheetId }}</span>
      </p>
      <p v-else-if="spreadsheetId.trim() && !resolvedSpreadsheetId" class="muted">
        ID を読み出せません。上の「ファイルを探す」で選ぶか、シートのリンク(共有ダイアログでコピーできる URL)を貼るか、ID 部分を入力してください
      </p>
      <p class="muted">
        リンクの <span class="mono">#gid=…</span> はタブの内部 ID で、ワークシート名にはなりません
        (特定のタブを読む場合は下の「ワークシート名」で指定してください)
      </p>

      <label class="label" for="worksheet">ワークシート名(空 = 最初のシート)</label>
      <input id="worksheet" class="field" v-model="worksheet" placeholder="フォームの回答 1" />
      <div class="actions">
        <button class="btn secondary" type="button" :disabled="loadingSheetNames || !resolvedSpreadsheetId" @click="loadSheetNames(resolvedSpreadsheetId)">
          {{ loadingSheetNames ? '読み込み中…' : '共有を確認 / タブを見る' }}
        </button>
        <button v-if="serviceAccountEmail" class="btn secondary" type="button" @click="copySaEmail">
          {{ copiedEmail ? 'コピーしました' : '共有先のアドレスをコピー' }}
        </button>
      </div>
      <!-- アプリ側(サービスアカウント)が読めないときの共有導線。候補はこのユーザの権限で出しているので、
           共有されていないシートを選ぶことができる = ここで共有先を示して再確認できるようにする -->
      <p v-if="sheetNamesReason === 'not_shared'" class="share">
        このシートをアプリが読み取れません(<strong>共有されていません</strong>)。シートの共有ダイアログで
        「アプリの読み取り先」のアドレスを共有してください(閲覧/読み取りの権限で取り込みは可。
        記録を書く運用では編集の権限が必要)。共有後に上の「共有を確認」で直ります。
      </p>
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

      <label class="label" for="codeColumn">code カラム(QR 照会キー)</label>
      <input id="codeColumn" class="field" v-model="codeColumn" placeholder="ID" />

      <label class="label" for="includeColumns">取り込みカラム(空 = 全カラム。改行/カンマ区切り。個数カラムの並び順が照会結果の商品表示順になります)</label>
      <textarea id="includeColumns" class="field" rows="8" v-model="includeColumns"></textarea>

      <label class="label" for="excludeColumns">除外カラム(取り込みカラムが空のとき有効)</label>
      <textarea id="excludeColumns" class="field" rows="3" v-model="excludeColumns"></textarea>

      <label class="label" for="filterColumn">行フィルタのカラム(有効レコードを表す列。空 = フィルタなし)</label>
      <input id="filterColumn" class="field" v-model="filterColumn" placeholder="例: 有効 / 入金状況" />

      <label class="label" for="filterValues">有効な値(複数可。改行/カンマ区切り。空 = 値が非空なら有効)</label>
      <textarea id="filterValues" class="field" rows="3" v-model="filterValues"></textarea>

      <label class="label" for="rename">キー名の変更(1行 1ペア: <span class="mono">元 -&gt; 新</span>)</label>
      <textarea id="rename" class="field" rows="3" v-model="renameText"></textarea>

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

/* ファイルブラウザ(Drive のフォルダ + シート一覧) */
.browser {
  border: 1px solid #334155;
  border-radius: 10px;
  padding: 10px;
  margin-top: 8px;
  background: #0f172a;
}

/* 階層の位置(パンクリンク)。長いフォルダ名は折り返す(画面幅を超えないようにする) */
.crumbs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}

.crumbs .chip {
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.browser-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.grow {
  flex: 1 1 220px;
  min-width: 0;
}

/* フォルダ(シートより先に並べる。タップで中に入る) */
.folders {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}

.folder {
  display: flex;
  gap: 8px;
  align-items: baseline;
  border: 1px solid #334155;
  border-radius: 8px;
  padding: 6px 10px;
  background: #111c2b;
  color: var(--text);
  font-size: 13px;
  text-align: left;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.folder-mark {
  color: var(--accent, #38bdf8);
}

/* 昇格の導線(通常ログインは Drive の scope を持たない = /sync で押したときだけ承認する) */
.grant {
  margin: 6px 0;
}

/* 読み込み中の表示(クリックが効いていることを見せる)。行は伏せる = 古い一覧が残って「効かない」に見えない */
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

/* 群の見出し(マイドライブの直下 / 共有されている項目 / 共有ドライブ)。行の名前が IDのように見えるのを防ぎ、種類を明確にする */
.group-label {
  margin: 10px 0 4px;
  font-size: 12px;
  color: var(--muted, #94a3b8);
  letter-spacing: 0.04em;
}

/* 群の区切り(左に細い線)。階層の入口が群ごとに分かるようにする */
.group {
  border-left: 2px solid #223049;
  padding-left: 8px;
  margin-top: 6px;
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

.files {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  max-height: 280px;
  overflow-y: auto;
}

.file {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
  border: 1px solid #334155;
  border-radius: 8px;
  padding: 6px 10px;
  background: #0f172a;
  color: var(--text);
  font-size: 13px;
  text-align: left;
}

.file.active {
  border-color: var(--accent, #38bdf8);
  background: #1e293b;
}

/* 現在開いているフォルダ行(パンクリンクと対応して「ここにいる」が見える) */
.folder.active {
  border-color: var(--accent, #38bdf8);
  background: #1e293b;
}

/* タップできることを示す(実測: クリック感が無かった) */
.folder:hover,
.file:hover {
  border-color: var(--accent, #38bdf8);
  cursor: pointer;
}

.fname {
  font-weight: 600;
}

/* シートの場所(親フォルダのパス)。名前と更新日時の間に出す = 同名のシートが見分けられる */
.file-place {
  color: var(--accent, #38bdf8);
  font-size: 12px;
  overflow-wrap: anywhere;
  word-break: break-word;
}

/**
 * 折り返されない長い token(メールアドレス・シート ID)を強制的に折り返す。
 * `mono` は等幅の長い文字列なので、折り返し指定が無いと要素が画面幅を超えて
 * ページ全体の横スクロールになる(実測: ファイルブラウザの案内行)。
 */
.breakable {
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* ファイル候補の ID は1行目(名前・更新日時)の下に置く = 短い項目の並びを崩さない */
.file-id {
  flex: 1 1 100%;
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

