import { describe, it, expect } from 'vitest'
import { parseCheckinPayload } from '#shared/utils/hub'

describe('parseCheckinPayload — 受付 QR（テナント|イベントコード|申込番号）', () => {
  it(' hinogakuforms と同一形式の payload を受理する', () => {
    const t = parseCheckinPayload('hinogaku|tfd2026|12')
    expect(t).toEqual({ tenant: 'hinogaku', code: 'tfd2026', number: '12' })
  })

  it('前後の空白と先頭ゼロの番号を許す', () => {
    const t = parseCheckinPayload(' hinogaku | tfd2026 | 007 ')
    expect(t).toEqual({ tenant: 'hinogaku', code: 'tfd2026', number: '007' })
  })

  it('受付 QR 以外のコードはすべて拒む', () => {
    // 利用者登録用の QR（hinotike 既存の登録フロー）
    expect(parseCheckinPayload('hinotike-registration:550e8400-e29b-41d4-a716-446655440000')).toBeNull()
    // 受付コード表記（8桁+チェックデジットの表示書式）は QR ではない（parse 対象外）
    expect(parseCheckinPayload('3001-2345')).toBeNull()
    // アイテムコード（シート由来の素の値）
    expect(parseCheckinPayload('やまだ-よういん')).toBeNull()
    // 分割数が違う
    expect(parseCheckinPayload('hinogaku|tfd2026')).toBeNull()
    expect(parseCheckinPayload('a|b|c|d')).toBeNull()
    // 空要素
    expect(parseCheckinPayload('||12')).toBeNull()
    expect(parseCheckinPayload('hinogaku||12')).toBeNull()
  })

  it('番号が数字以外は拒む（名簿の「番号」列 = 申込連番）', () => {
    expect(parseCheckinPayload('hinogaku|tfd2026|12a')).toBeNull()
    expect(parseCheckinPayload('hinogaku|tfd2026|')).toBeNull()
    expect(parseCheckinPayload('hinogaku|tfd2026|12345678901')).toBeNull() // 11桁
  })

  it('コードに空白・区切り文字が残る壊れた読み取りを拒む', () => {
    expect(parseCheckinPayload('hinogaku|tfd 2026|12')).toBeNull()
    expect(parseCheckinPayload('hinogaku|tfd|2026|12')).toBeNull() // 4分割にはならないが念のため
  })
})