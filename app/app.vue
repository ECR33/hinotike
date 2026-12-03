<template>
  <div class="shell">
    <!-- @vite-pwa/nuxt: SSRのheadに<link rel="manifest">を注入する(描画自体は空) -->
    <VitePwaManifest />
    <NuxtPage />
    <BottomNav />
  </div>
</template>

<style>
:root {
  --bg: #0f172a;
  --panel: #1e293b;
  --text: #e2e8f0;
  --muted: #94a3b8;
  --accent: #38bdf8;
  --danger: #f87171;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
  -webkit-text-size-adjust: 100%;
}

.shell {
  min-height: 100vh;
  /* 最小 viewport(`svh` = アドレスバーが見えている状態の高さ)基準。`dvh`(動的 viewport)は
     バーの格納/展開で変わるため、バーが展開している状態(リロード直後)では `dvh` が実際に
     見える高さより大きく、min-height が viewport を越えて縦スクロールの種になる
     (実測の報告: リロードでスクロール、QRスキャンから戻ると出ない = バーの展開状態の差)。
     `svh` なら min-height がスクロールを作らず、内容高だけの判断になる */
  min-height: 100svh;
}

.page {
  max-width: 640px;
  margin-inline: auto;
  /* bottom navigation(fixed)にコンテンツが隠れないように下端を確保する。
     バーの実測高さは 72px(padding 6px + 行 60px)なので、90px の Reservation は過大で
     画面高が viewport を超える原因になった(実測: 短いウィンドウで縦スクロールが出る)。
     ノッチ/ホームバーの安全領域ぶん(env)も足す = バーと同じ下端確保。 */
  padding: 16px 16px calc(80px + env(safe-area-inset-bottom));
}

/* カード内の段落の余白を絞る。UA 既定の 1em(上下)は画面高を押し上げて、短いウィンドウで
   viewport を超える原因になった(実測: トップ画面の高さ 343px)。上下 6px + 先頭/末尾 0 */
.card p {
  margin: 6px 0;
}

.card p:first-child {
  margin-top: 0;
}

.card p:last-child {
  margin-bottom: 0;
}

.card {
  background: var(--panel);
  border-radius: 12px;
  padding: 14px;
  /* カード間の余白を絞る(上の h1 と同じ理由 = 内容高を viewport に収める) */
  margin-bottom: 12px;
}

.btn {
  display: inline-block;
  background: var(--accent);
  color: #0b1220;
  border: none;
  border-radius: 10px;
  padding: 12px 18px;
  font-size: 16px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.btn.secondary {
  background: transparent;
  color: var(--text);
  border: 1px solid var(--muted);
}

.btn:disabled { opacity: 0.6; cursor: progress; }

/* 遷移・fetchなど裏の作業中はボタンにスピナーを添えて進行中を示す */
.btn.busy {
  opacity: 0.75;
  cursor: progress;
  pointer-events: none;
}

.spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  vertical-align: -3px;
  margin-right: 8px;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .spinner { animation-duration: 1.6s; }
}

.field {
  width: 100%;
  background: #0b1220;
  color: var(--text);
  border: 1px solid var(--muted);
  border-radius: 10px;
  padding: 12px;
  font-size: 16px;
  box-sizing: border-box;
}

/* 見出しの余白を絞る(短いウィンドウで内容高が viewport を超えないように)。 */
h1 { font-size: 22px; margin: 6px 0; }
h2 { font-size: 18px; margin: 12px 0 8px; }
.muted { color: var(--muted); font-size: 14px; }
/* 本文の中の情報リンク。既定の青は小さい文字だと筆画が潰れて読めない(実測の指摘)ので、
   色と文字の大きさだけで立てる(**枠・下線での強調はしない** — 実測の指摘「下線などで強調しなくてよい」)。
   押せる場所下線は hover / focus-visible のときだけ出す(触る前提では場所が分かる)。 */
a:not(.btn):not(.nav-item):not(.menu-item) {
  color: var(--accent);
  font-weight: 500;
  text-decoration: none;
}

a:not(.btn):not(.nav-item):not(.menu-item):hover,
a:not(.btn):not(.nav-item):not(.menu-item):focus-visible {
  color: #7dd6f5;
  text-decoration: underline;
  text-underline-offset: 3px;
}

.error { color: var(--danger); font-size: 14px; }

/* 説明の折りたたみ(共通)。本体のコンテンツを先にし、説明は縦の場所を取らない */
.notes {
  margin: 0 0 12px;
  border: 1px solid #223049;
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  color: var(--muted);
}

.notes summary {
  cursor: pointer;
  color: var(--accent);
}

.notes .muted {
  margin: 6px 0 0;
}
</style>
