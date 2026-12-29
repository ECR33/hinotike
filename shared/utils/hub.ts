/**
 * VMS（hinogaku-hub）接続の共通ユーティリティ（M5・2026-12-26）。
 * pages（VMS 受付画面）とテストから使えるよう、Nuxt 依存の import は置かない。
 *
 * 受付 QR の payload 形式（hinogakuforms の既存 qr_payload と同一・決定済み）:
 *   `テナント|イベントコード|申込番号`  例: `hinogaku|tfd2026|12`
 * - slack2mail のメール添付 QR（列値をそのまま QR 化）も hinogakuforms の完了画面 QR も
 *   この形式なので、スキャン側はこのパーサ1本で全経路さばける。
 * - 窓口（window）は QR に載せない（受付端末ごとに固定する運用・2026-12-26 決定）。
 * - online 前提（2026-12-26 決定）。オフライン時のミラー照合は行わない。
 */

/** 本番 HUB のベース URL（runtimeConfig の public.hubUrl で空以外のとき上書き可） */
export const HUB_URL = 'https://hinogaku-hub.hinogakupta.workers.dev'

/** 受付 QR から取り出したチケット（イベント + 誰の番号か） */
export interface CheckinTicket {
  tenant: string
  code: string
  number: string
}

/**
 * 受付 QR の payload を解析する。`テナント|コード|番号` の3分割・全非空が条件。
 * 形式が違う QR（利用者登録用 `hinotike-registration:...` やアイテムコード、
 * 受付コード表記 `3001-2345` など）は null を返す（呼び出し側で案内する）。
 */
export function parseCheckinPayload(text: string): CheckinTicket | null {
  const parts = String(text).trim().split('|')
  if (parts.length !== 3) return null
  const [tenant, code, number] = parts.map((p) => p.trim())
  if (!tenant || !code || !number) return null
  // 壊れた読み取り（改変・スペース混入）を弾く: コード・番号に空白・区切り文字が残らないこと
  if (/[\s|]/.test(code) || /[\s|]/.test(number)) return null
  // 番号は数字のみ（名簿の「番号」列 = 申込連番）。先頭ゼロは許す
  if (!/^\d{1,10}$/.test(number)) return null
  // コードは英数と - _ のみ（catalog の event_code 制約に合わせる）
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) return null
  return { tenant, code, number }
}

/** HUB checkin/search の応答（docs/m5-hinotike-integration.md §2） */
export interface HubCheckinResult {
  status: 'recorded' | 'done' | 'unknown'
  number: string
  /** 券面・表示用のフィールド（display + print 列。recorded のときだけ） */
  fields?: Record<string, string>
  message?: string
  job?: { id: string; status: string } | null
}

export interface HubSearchResult {
  query: string
  matches: { number: string; fields: Record<string, string> }[]
}

/** HUB への通信失敗（ネットワーク・認証・サーバーエラー）。friendly は画面向けの文言 */
export interface HubFailure {
  kind: 'network' | 'auth' | 'server'
  friendly: string
  detail?: string
}

export type HubCallResult<T> = { ok: true; data: T } | { ok: false; error: HubFailure }

/** HUB の HTTP 応答を HubCallResult に直す */
function toHubResult<T>(res: { ok: boolean; status: number; body?: unknown }): HubCallResult<T> {
  if (res.ok) return { ok: true, data: res.body as T }
  const body = (res.body ?? {}) as { error?: string; reason?: string; detail?: string }
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      error: {
        kind: 'auth',
        friendly: body.error ?? '認証に失敗しました。再度ログインしてください',
        detail: body.detail,
      },
    }
  }
  return {
    ok: false,
    error: {
      kind: 'server',
      friendly: body.error ?? `HUB が応答しませんでした（HTTP ${res.status}）`,
      detail: body.detail,
    },
  }
}

interface HubRequestOpts {
  /** hinotike セッションの access_token（HUB が JWKS + is_registered_user() で検証する） */
  token: string
  hubUrl: string
}

async function hubFetchJson<T>(
  opts: HubRequestOpts,
  path: string,
  init: { method: 'GET' | 'POST'; body?: string },
): Promise<HubCallResult<T>> {
  const url = `${opts.hubUrl.replace(/\/$/, '')}${path}`
  let lastError: HubFailure | null = null
  // ネットワーク失敗は1回だけ再試行（受付は即時性が必要だが、電波の一瞬の断は吸収する）
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: init.method,
        headers: { Authorization: `Bearer ${opts.token}`, 'Content-Type': 'application/json' },
        body: init.body,
      })
      const bodyText = await res.text()
      const body = bodyText ? (JSON.parse(bodyText) as unknown) : undefined
      return toHubResult<T>({ ok: res.ok, status: res.status, body })
    } catch (e: unknown) {
      lastError = { kind: 'network', friendly: 'HUB に接続できませんでした。電波状況を確認してください', detail: String(e) }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 400))
    }
  }
  return { ok: false, error: lastError ?? { kind: 'network', friendly: 'HUB に接続できませんでした' } }
}

/** POST /api/event/<code>/checkin — 受付記録（冪等: 再送しても二重記録・二重印刷にならない） */
export async function hubCheckin(
  opts: HubRequestOpts,
  ticket: CheckinTicket,
  window: string,
): Promise<HubCallResult<HubCheckinResult>> {
  return hubFetchJson<HubCheckinResult>(opts, `/api/event/${encodeURIComponent(ticket.code)}/checkin`, {
    method: 'POST',
    body: JSON.stringify({ number: ticket.number, window }),
  })
}

/** GET /api/event/<code>/search?q= — QR が読めないときの番号検索（unknown 時の ヒアリング 補助） */
export async function hubSearch(opts: HubRequestOpts, code: string, q: string): Promise<HubCallResult<HubSearchResult>> {
  return hubFetchJson<HubSearchResult>(opts, `/api/event/${encodeURIComponent(code)}/search?q=${encodeURIComponent(q)}`, {
    method: 'GET',
  })
}

/** グループメンバー（/api/group の返却・2026-12-29 代表者受付: メンバー1人→グループ全員） */
export interface HubGroupMember {
  number: string
  /** 券面・表示用のフィールド（display + print 列） */
  fields: Record<string, string>
  /** 印刷済みか（HUB の DO 冪等キャッシュ由来） */
  printed: boolean
}

/** GET /api/event/<code>/group?q= の応答 */
export interface HubGroupResult {
  /** グループの値（名簿の groupColumn） */
  group: string
  members: HubGroupMember[]
}

/** GET /api/event/<code>/group?q=<メンバーの番号 or 氏名> — グループ（同伴者まとめ）全員を返す。
 *  代表者受付用（2026-12-29）: スキャンしたメンバー1人を起点に、同じグループの全員を取得する。 */
export async function hubGroup(opts: HubRequestOpts, code: string, q: string): Promise<HubCallResult<HubGroupResult>> {
  return hubFetchJson<HubGroupResult>(opts, `/api/event/${encodeURIComponent(code)}/group?q=${encodeURIComponent(q)}`, {
    method: 'GET',
  })
}