<script setup lang="ts">
// VMS 受付（M5・2026-12-26 実装）。doc/docs ではなく docs/m5-hinotike-integration.md の決定に基づく:
// - QR payload は `テナント|イベントコード|申込番号`（hinogakuforms の qr_payload と同一形式）。
//   slack2mail のメール添付 QR もこの形式なので、この画面は全経路の受付 QR をさばける。
// - 窓口（window）は **この端末の固定値**（QR には載せない・2026-12-26 決定）。
//   localStorage に保存し、再訪・リロード後も引き継ぐ。窓口ごとに1端末という運用。
// - **オンライン前提**（2026-12-26 決定: 地下のオフライン運用は今回あきらめた）。
//    hinotike 既存のミラー/キュー機能には触らない（この画面は HUB に直接 POST するだけ）。
// - 認証は hinotike のセッション（Supabase）をそのまま使う。HUB 側は
//   hinotike プロジェクトの JWKS + is_registered_user() RPC で検証する（docs/auth-login-design.md）。
//   したがって HUB_TOKEN の入力や配布は不要。
//
// 既存画面（/scan の照会・記録モード）とは別ページにして、従来機能への影響をゼロにする。
// 入口は BottomNav の「管理」dropdown と /scan の管理欄（「VMS 受付」リンク）。

import { parseCheckinPayload, hubCheckin, hubSearch, hubGroup, HUB_URL, type HubCheckinResult, type HubGroupResult, type CheckinTicket } from '#shared/utils/hub'
import { formatJst } from '#shared/utils/scan'

definePageMeta({ keepalive: true, scrollToTop: false })

const runtimeConfig = useRuntimeConfig()
/** HUB のベース URL（public.hubUrl で空以外を指定すると上書き。dev の wrangler dev 用） */
const hubUrl = String(runtimeConfig.public.hubUrl ?? '') || HUB_URL

// ── 窓口（この端末の固定値）──────────────────────────────
const WINDOW_STORAGE_KEY = 'vms-hub-window'
const hubWindow = ref('1')
onMounted(() => {
  const saved = localStorage.getItem(WINDOW_STORAGE_KEY)
  if (saved !== null && /^\d{1,2}$/.test(saved)) hubWindow.value = saved
})
function saveWindow() {
  const v = hubWindow.value.replace(/\D/g, '').slice(0, 2)
  hubWindow.value = v === '' ? '1' : String(Math.min(99, Number(v)))
  localStorage.setItem(WINDOW_STORAGE_KEY, hubWindow.value)
}

// ── セッション（この端末での受付結果）─────────────────────
interface HubEntry {
  code: string // イベントコード（QR 由来）
  number: string // 申込番号
  status: 'recorded' | 'done' | 'unknown' | 'error' | 'invalid'
  /** recorded のとき: 券面・表示用のフィールド（display + print 列） */
  fields?: Record<string, string>
  /** error/invalid のとき: 画面向けの文言 */
  message?: string
  at: string
}
const session = ref<HubEntry[]>([])
const last = ref<HubEntry | null>(null)
const errorMessage = ref<string | null>(null)
const busy = ref(false)

const recordedCount = computed(() => session.value.filter((e) => e.status === 'recorded').length)
const doneCount = computed(() => session.value.filter((e) => e.status === 'done').length)
const unknownCount = computed(() => session.value.filter((e) => e.status === 'unknown').length)

// ── グループ（同伴者まとめ）受付（2026-12-29 代表者受付）─────────────────────
// スキャンしたメンバー1人を起点に、同じグループの全員を表示→選んでまとめて印刷。
// 遅れてくる人はチェックを外し、到着時に個別スキャンで印刷できる。
const groupInfo = ref<HubGroupResult | null>(null)
const groupSelected = ref<string[]>([])
const groupBusy = ref(false)
const groupSummary = ref('')
// グループ印刷に必要なイベント文脈（直近スキャン QR 由来: tenant/code）
const groupCtx = ref<{ tenant: string; code: string } | null>(null)

function pushEntry(entry: HubEntry) {
  session.value.push(entry)
  last.value = entry
  // 直近が見えれば十分（受付は数百人までなので上限は広めに）
  if (session.value.length > 500) session.value.splice(0, session.value.length - 500)
}

/** hinotike セッションの access_token（HUB が検証する）。未解決なら null */
async function accessToken(): Promise<string | null> {
  const supabase = useSupabaseClient()
  const { data } = await supabase.auth.getSession()
  return data.session?.access_token ?? null
}

async function onDetected(raw: string) {
  if (busy.value) return
  errorMessage.value = null
  const ticket = parseCheckinPayload(raw)
  if (!ticket) {
    // 受付 QR 以外の読み取り（利用者登録用 QR・アイテムコード・受付コード表記など）
    errorMessage.value = '受付券のQRではありません（テナント|イベントコード|番号 形式のQRを読み取ってください）'
    pushEntry({ code: '', number: '', status: 'invalid', message: '受付QR以外のコード', at: new Date().toISOString() })
    return
  }
  const token = await accessToken()
  if (!token) {
    errorMessage.value = 'ログインセッションを取得できませんでした。再度ログインしてください'
    return
  }
  busy.value = true
  try {
    const res = await hubCheckin({ token, hubUrl }, ticket, hubWindow.value)
    const at = new Date().toISOString()
    if (!res.ok) {
      errorMessage.value = res.error.friendly
      pushEntry({ code: ticket.code, number: ticket.number, status: 'error', message: res.error.friendly, at })
      return
    }
    pushEntry({ code: ticket.code, number: ticket.number, status: res.data.status, fields: res.data.fields, message: res.data.message, at })
    // 代表者受付: スキャンしたメンバーを起点にグループ全員の取得を試みる（不在なら静かに skip・
    // 受付本体は成功済みのため。2026-12-29）
    if (res.data.status === 'recorded' || res.data.status === 'done') {
      void loadGroupFor(ticket)
    }
  } catch (e: unknown) {
    errorMessage.value = String(e)
  } finally {
    busy.value = false
  }
}

/** スキャンしたメンバー1人を起点にグループ全員の取得（2026-12-29 代表者受付）。
 *  グループ不在（グループ列なし・その人がグループ所属でない）なら表示せず静かに skip。 */
async function loadGroupFor(ticket: CheckinTicket) {
  const token = await accessToken()
  if (!token) return
  const res = await hubGroup({ token, hubUrl }, ticket.code, ticket.number)
  if (!res.ok || !res.data.members || res.data.members.length === 0) {
    groupInfo.value = null
    return
  }
  groupInfo.value = res.data
  groupCtx.value = { tenant: ticket.tenant, code: ticket.code }
  groupSummary.value = ''
  // 既定選択: 「未印刷」の全員（印刷済みは既定で外す）
  groupSelected.value = res.data.members.filter((m) => !m.printed && m.number).map((m) => m.number)
}

/** 選択中のグループメンバーを印刷（checkin を1人ずつ・冪等・印刷済みは done が返る） */
async function printGroup() {
  if (!groupCtx.value || groupSelected.value.length === 0) return
  const token = await accessToken()
  if (!token) {
    groupSummary.value = 'ログインセッションを取得できませんでした。再度ログインしてください'
    return
  }
  groupBusy.value = true
  let recorded = 0
  let done = 0
  let failed = 0
  try {
    for (const number of groupSelected.value) {
      const res = await hubCheckin({ token, hubUrl }, { tenant: groupCtx.value.tenant, code: groupCtx.value.code, number }, hubWindow.value)
      if (!res.ok) {
        failed++
      } else if (res.data.status === 'recorded') {
        recorded++
      } else if (res.data.status === 'done') {
        done++
      } else {
        failed++
      }
    }
    const parts: string[] = []
    if (recorded) parts.push(`${recorded}件 印刷キュー投入`)
    if (done) parts.push(`${done}件 記録済み`)
    if (failed) parts.push(`${failed}件 失敗`)
    groupSummary.value = `グループ印刷: ${parts.join('・') || '対象なし'}`
  } catch (e: unknown) {
    groupSummary.value = `グループ印刷失敗: ${String(e)}`
  } finally {
    groupBusy.value = false
  }
}

// ── 番号検索（QR が読めない・unknown のときの ヒアリング 補助）──
const searchCode = ref('') // 検索するイベントコード（直近の受付から引き継ぐ）
const searchQuery = ref('')
const searchResults = ref<{ number: string; fields: Record<string, string> }[] | null>(null)
const searchError = ref<string | null>(null)
const searchBusy = ref(false)

async function runSearch() {
  if (searchBusy.value) return
  const q = searchQuery.value.trim()
  if (!q || !searchCode.value) {
    searchError.value = 'イベントコードと検索する番号（または名前の断片）を入力してください'
    return
  }
  const token = await accessToken()
  if (!token) {
    searchError.value = 'ログインセッションを取得できませんでした。再度ログインしてください'
    return
  }
  searchBusy.value = true
  searchError.value = null
  try {
    const res = await hubSearch({ token, hubUrl }, searchCode.value, q)
    if (!res.ok) {
      searchError.value = res.error.friendly
      searchResults.value = null
      return
    }
    searchResults.value = res.data.matches
  } catch (e: unknown) {
    searchError.value = String(e)
  } finally {
    searchBusy.value = false
  }
}

/** 受付結果のフィールド（券面項目）を行にして出す */
function fieldRows(fields: Record<string, string> | undefined): { key: string; value: string }[] {
  if (!fields) return []
  return Object.entries(fields).filter(([, v]) => v !== '' && v !== undefined).map(([key, value]) => ({ key, value }))
}

/** セッション行の状態ラベル */
function statusLabel(status: HubEntry['status']): string {
  switch (status) {
    case 'recorded': return '受付'
    case 'done': return '済'
    case 'unknown': return '該当なし'
    case 'error': return 'エラー'
    case 'invalid': return '受付QR以外'
  }
}
</script>

<template>
  <div class="page">
    <h1>VMS 受付</h1>
    <p class="muted">
      受付券のQRをスキャンすると HUB に受付記録し、券面の印刷キューに入れます（オンライン前提・窓口 {{ hubWindow }}）。
      既存の「QRスキャン」画面（照会・記録モード）とは別の画面です。
    </p>

    <!-- カメラ（/scan と同じ配置方針: レンズは本体上部なのでプレビューは画面寄りの上に置く） -->
    <div class="card">
      <QrScanner :continuous="true" :busy="busy" @detected="onDetected" />
    </div>

    <!-- 窓口（この端末の固定値）。窓口ごとに1端末を想定 -->
    <div class="card window-card">
      <label class="window-row">
        <span>この端末の窓口</span>
        <input
          v-model="hubWindow"
          class="window-input"
          type="number"
          inputmode="numeric"
          min="1"
          max="99"
          @change="saveWindow"
        />
      </label>
      <p class="muted">QR には窓口は載りません。この端末で受付する窓口番号を指定してください（端末ごとの固定・自動保存）。</p>
    </div>

    <!-- 直近の結果（aria-live で読み上げ。unknown は ヒアリング 窓口への誘導文言を返す） -->
    <div v-if="last" class="card result-card" role="status" aria-live="polite">
      <p class="result-head">
        <template v-if="last.status === 'recorded'">受付済み — {{ last.number }} 番（{{ last.code }}）</template>
        <template v-else-if="last.status === 'done'">記録済みです — {{ last.number }} 番（{{ last.code }}）。「印刷済みです」と案内してください</template>
        <template v-else-if="last.status === 'unknown'">該当なし — {{ last.number }} 番（{{ last.code }}）。{{ last.message }}</template>
        <template v-else-if="last.status === 'error'">通信/認証エラー — {{ last.message }}</template>
        <template v-else>{{ last.message }}</template>
        <span class="result-at">{{ formatJst(last.at) }}</span>
      </p>
      <ul v-if="last.status === 'recorded'" class="result-fields">
        <li v-for="row in fieldRows(last.fields)" :key="row.key">
          <span class="result-key">{{ row.key }}</span>
          <span class="result-value">{{ row.value }}</span>
        </li>
      </ul>
      <p v-if="last.status === 'recorded'" class="muted">印刷は RUNNER が自動で行います（完了まで少しお待ちください）。</p>
    </div>

    <!-- グループ（同伴者まとめ）受付（2026-12-29 代表者受付）。
         スキャンしたメンバー1人を起点にグループ全員を表示。遅れてくる人はチェックを外し、
         到着時に個別スキャンで印刷できる。 -->
    <div v-if="groupInfo" class="card group-card">
      <p class="result-head">グループ「{{ groupInfo.group }}」 — {{ groupInfo.members.length }} 名</p>
      <p class="muted">代表者・同伴者の方の受付です。遅れてくる方はチェックを外してください（到着時に個別スキャンで印刷できます）。</p>
      <ul class="group-list">
        <li v-for="m in groupInfo.members" :key="m.number">
          <label class="group-row">
            <input type="checkbox" :value="m.number" v-model="groupSelected" :disabled="!m.number" />
            <span class="session-number">{{ m.number }} 番</span>
            <span v-for="[key, value] in Object.entries(m.fields)" :key="`${m.number}-${key}`" class="session-status">{{ key }}: {{ value }}</span>
            <span v-if="m.printed" class="session-status done">印刷済み</span>
          </label>
        </li>
      </ul>
      <button class="btn" :disabled="groupBusy || groupSelected.length === 0" @click="printGroup">
        <span v-if="groupBusy">印刷中… </span>選択を印刷（{{ groupSelected.length }} 名）
      </button>
      <p v-if="groupSummary" class="muted">{{ groupSummary }}</p>
    </div>

    <p v-if="errorMessage" class="error">{{ errorMessage }}</p>

    <!-- セッションサマリ（この端末での受付。リロードで消えるが、HUB 側の受付ログが正） -->
    <div class="card session-card">
      <p class="muted">
        この端末のセッション: 受付 {{ recordedCount }}件 / 記録済み {{ doneCount }}件 / 該当なし {{ unknownCount }}件
      </p>
      <ul class="session-list">
        <li v-for="(entry, i) in session.slice(-30).reverse()" :key="`${entry.number}-${entry.at}-${i}`">
          <span class="session-status" :class="entry.status">{{ statusLabel(entry.status) }}</span>
          <span class="session-number">{{ entry.code }}{{ entry.code && entry.number ? '・' : '' }}{{ entry.number }}番</span>
          <span class="session-at">{{ formatJst(entry.at) }}</span>
        </li>
      </ul>
      <p v-if="session.length === 0" class="muted">まだ読み取りがありません。受付券のQRを次々とスキャンしてください。</p>
    </div>

    <!-- 番号検索（QR が読めないとき・unknown のとき。直近のイベントコードを既定にする） -->
    <details class="card search-card">
      <summary class="muted">番号で調べる（QR が読めないとき）</summary>
      <div class="search-row">
        <input v-model="searchCode" class="search-input" type="text" placeholder="イベントコード" aria-label="イベントコード" />
        <input v-model="searchQuery" class="search-input" type="text" placeholder="番号または名前の断片" aria-label="検索語" @keydown.enter="runSearch" />
        <button class="btn secondary" :disabled="searchBusy" @click="runSearch">検索</button>
      </div>
      <p v-if="searchError" class="error">{{ searchError }}</p>
      <ul v-if="searchResults" class="session-list">
        <li v-for="m in searchResults" :key="m.number">
          <span class="session-number">{{ m.number }}番</span>
          <span v-for="[key, value] in Object.entries(m.fields)" :key="`${m.number}-${key}`" class="session-status">{{ key }}: {{ value }}</span>
        </li>
      </ul>
      <p v-if="searchResults && searchResults.length === 0" class="muted">該当しませんでした。</p>
    </details>

    <p class="muted">
      <NuxtLink to="/scan">QRスキャン（照会・記録モード）に戻る</NuxtLink>
    </p>
  </div>
</template>

<style scoped>
.window-card p { margin-top: 6px; }
.window-row {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 16px;
}
.window-input {
  width: 72px;
  font-size: 18px;
  padding: 8px;
  border: 1px solid #334155;
  border-radius: 8px;
  background: #0b1220;
  color: var(--text);
}
.result-card .result-head { font-size: 15px; }
.result-at { color: var(--muted); font-size: 12px; margin-left: 6px; }
.result-fields { list-style: none; margin: 6px 0; padding: 0; }
.result-fields li { display: flex; gap: 8px; font-size: 15px; }
.result-key { color: var(--muted); min-width: 6em; }
.result-value { flex: 1; }
.session-card .session-list { list-style: none; margin: 6px 0; padding: 0; }
.session-list li { display: flex; flex-wrap: wrap; gap: 8px; font-size: 13px; padding: 2px 0; }
.session-status { color: var(--muted); }
.session-status.recorded { color: var(--accent); }
.session-status.done { color: var(--muted); }
.session-status.unknown { color: var(--danger); }
.session-status.error { color: var(--danger); }
.session-status.invalid { color: var(--muted); }
.session-at { color: var(--muted); font-size: 11px; margin-left: auto; }
.search-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
.search-input { flex: 1; min-width: 140px; font-size: 14px; padding: 8px; border: 1px solid #334155; border-radius: 8px; background: #0b1220; color: var(--text); }
.group-card .group-list { list-style: none; margin: 6px 0; padding: 0; }
.group-list li { padding: 2px 0; }
.group-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 13px; }
.group-row input[type='checkbox'] { width: 16px; height: 16px; }
</style>