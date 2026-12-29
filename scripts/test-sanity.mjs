#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolvePortalUrls,
  isPdfUrl,
  isUnsupportedDocUrl,
  scoreElectionDateMatch,
  fetchWithRetry,
  discoverResultLink,
  discoverLatestPdfLink,
  extractElectionLinksForAi,
  extractTables,
  hasCandidateTableHeader,
  parseCandidatesFromTables,
  parseMetadataFromHtml,
  validateExtractionSanity,
  extractCompactHtmlForLlm,
  hasHtmlCountingSignals,
} from './collect.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'config', 'elections.json'), 'utf-8'));

const byId = new Map(config.elections.map((e) => [e.id, e]));
const hitachinakaCfg = byId.get('2026-12-13-ibaraki-pref-hitachinaka');
const kasamaCfg = byId.get('2026-12-13-ibaraki-kasama-city');
const takahagiCfg = byId.get('2026-12-13-ibaraki-pref-takahagi-kitaibaraki');
const hodatsuCfg = byId.get('2026-12-13-ishikawa-hodatsushimizu-town');
const tottoriCfg = byId.get('2026-11-22-tottori-city');
const kasumigauraCfg = byId.get('2026-12-20-ibaraki-kasumigaura-city');
const yachiyoCfg = byId.get('2026-12-20-chiba-yachiyo-city');

assert.ok(
  hitachinakaCfg && kasamaCfg && takahagiCfg && hodatsuCfg && tottoriCfg && kasumigauraCfg && yachiyoCfg,
  '設定ファイルに対象選挙が存在すること'
);

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

// 1. ひたちなか市 確定ページ（得票順列を含むHTML表＋確定時刻＋投票者総数）
test('Hitachinaka 1017703 final table extracts 8,476 votes and passes sanity', () => {
  const html = `
    <html><body>
      <main>
        <h2>選挙速報(22時36分確定) 開票率：100%</h2>
        <table>
          <tr><th>得票順</th><th>当・落</th><th>候補者氏名</th><th>党派名</th><th>新現前元の別</th><th>得票数</th></tr>
          <tr><td>1</td><td>当</td><td>磯崎 たつや（いそざき たつや）</td><td>自由民主党</td><td>現</td><td>14,812</td></tr>
          <tr><td>2</td><td>当</td><td>北原 ゆうじ（きたはら ゆうじ）</td><td>国民民主党</td><td>新</td><td>8,476</td></tr>
          <tr><td>3</td><td>当</td><td>鈴木 みちお（すずき みちお）</td><td>無所属</td><td>新</td><td>7,563</td></tr>
          <tr><td>4</td><td></td><td>大内 きよひと（おおうち きよひと）</td><td>無所属</td><td>新</td><td>7,059</td></tr>
          <tr><td>5</td><td></td><td>丸山 としひで（まるやま としひで）</td><td>参政党</td><td>新</td><td>5,244</td></tr>
        </table>
        <table>
          <tr><th>投票者総数</th><td>43,500</td></tr>
        </table>
      </main>
    </body></html>
  `;
  const tables = extractTables(html);
  const candidates = parseCandidatesFromTables(tables, hitachinakaCfg.parser);
  const meta = parseMetadataFromHtml(html, hitachinakaCfg.parser);
  const sanity = validateExtractionSanity(candidates, meta, hitachinakaCfg);

  assert.equal(candidates.length, 5);
  assert.equal(candidates.find((c) => c.name.includes('北原'))?.votes, 8476);
  assert.equal(meta.progressPct, 100);
  assert.equal(meta.totalVotesCast, 43500);
  assert.equal(meta.officialUpdatedAt, '22時36分');
  assert.equal(sanity.ok, true, `Expected sanity OK, got: ${sanity.reasons.join(' / ')}`);
});

// 2. 昨日の誤報再現（得票順 1〜5 を得票数として誤読したケース）
test('Simulated Hitachinaka bug (1..5 consecutive votes) is blocked by sanity guard', () => {
  const buggyCandidates = [
    { name: '丸山 としひで', votes: 5 },
    { name: '大内 きよひと', votes: 4 },
    { name: '鈴木 みちお', votes: 3 },
    { name: '北原 ゆうじ', votes: 2 },
    { name: '磯崎 たつや', votes: 1 },
  ];
  const prevReport = {
    status: 'counting',
    election_date: '2026-12-13',
    counted_votes: 42000,
  };
  const sanity = validateExtractionSanity(
    buggyCandidates,
    { progressPct: 100, totalVotesCast: 43500 },
    hitachinakaCfg,
    prevReport
  );
  assert.equal(sanity.ok, false);
  const joined = sanity.reasons.join('\n');
  assert.match(joined, /連番/);
  assert.match(joined, /極端に少ない/);
  assert.match(joined, /前回得票合計/);
});

// 3. 別選挙テーブル誤読（注目候補が1名もいない）
test('Missing watched candidate fails sanity check', () => {
  const wrongCandidates = [
    { name: '別候補 A', votes: 12000 },
    { name: '別候補 B', votes: 9500 },
    { name: '別候補 C', votes: 8100 },
    { name: '別候補 D', votes: 6200 },
    { name: '別候補 E', votes: 4100 },
  ];
  const sanity = validateExtractionSanity(
    wrongCandidates,
    { progressPct: 100, totalVotesCast: 40000 },
    hitachinakaCfg
  );
  assert.equal(sanity.ok, false);
  assert.match(sanity.reasons.join('\n'), /注目候補/);
});

// 4. 候補者数欠損（定数割れ / 立候補者の半数未満）
test('Candidate count below seats or half of total_candidates fails sanity check', () => {
  const underSeats = [
    { name: '北原 ゆうじ', votes: 8476 },
    { name: '磯崎 たつや', votes: 14812 },
  ];
  const s1 = validateExtractionSanity(underSeats, { progressPct: 100 }, hitachinakaCfg);
  assert.equal(s1.ok, false);
  assert.match(s1.reasons.join('\n'), /定数/);

  const halfCollapse = Array.from({ length: 20 }, (_, i) => ({
    name: i === 0 ? '羽方 よしのり' : `候補者${i}`,
    votes: 1000 - i * 10,
  }));
  const collapsed = halfCollapse.slice(0, 10);
  const s2 = validateExtractionSanity(collapsed, { progressPct: 100 }, kasamaCfg);
  assert.equal(s2.ok, false);
  assert.match(s2.reasons.join('\n'), /定数/);

  // 定数以上でも立候補者数の半分未満（例: 12定数・28立候補で10名だと定数割れだが、12定数・30立候補なら13名で半分未満）
  const wideCfg = { seats: 10, total_candidates: 30, watch_candidates: [{ name: '候補者0', aliases: [] }] };
  const s3 = validateExtractionSanity(
    Array.from({ length: 12 }, (_, i) => ({ name: `候補者${i}`, votes: 500 + i })),
    { progressPct: 100 },
    wideCfg
  );
  assert.equal(s3.ok, false);
  assert.match(s3.reasons.join('\n'), /半分未満/);
});

// 5. 得票率（%）列誤読（小数ありで合計≒100）
test('Vote-rate percentage column misread fails sanity check', () => {
  const pctCandidates = [
    { name: '磯崎 たつや', votes: 34.3 },
    { name: '北原 ゆうじ', votes: 19.6 },
    { name: '鈴木 みちお', votes: 17.5 },
    { name: '大内 きよひと', votes: 16.4 },
    { name: '丸山 としひで', votes: 12.2 },
  ];
  const sanity = validateExtractionSanity(pctCandidates, { progressPct: 100 }, hitachinakaCfg);
  assert.equal(sanity.ok, false);
  assert.match(sanity.reasons.join('\n'), /得票率/);
});

// 6. 前回有効データからの得票大幅減少
test('Massive vote drop from previous valid report fails sanity check', () => {
  const dropped = [
    { name: '大足 光司', votes: 1200 },
    { name: '小川 ともひさ', votes: 950 },
    { name: '前田 利勝', votes: 800 },
  ];
  const prevReport = {
    status: 'counting',
    election_date: '2026-12-13',
    counted_votes: 15000,
  };
  const sanity = validateExtractionSanity(dropped, { progressPct: 50 }, takahagiCfg, prevReport);
  assert.equal(sanity.ok, false);
  assert.match(sanity.reasons.join('\n'), /前回得票合計/);
});

// 7. 実在の正常データ各種が誤検知されないこと
test('Real-world valid election snapshots pass sanity and metadata checks', () => {
  // 笠間途中（17.05%、28名全員200票、投票者総数31,671）
  const kasamaMid = Array.from({ length: 28 }, (_, i) => ({
    name: i === 3 ? '羽方 よしのり' : `笠間候補${i}`,
    votes: 200,
  }));
  kasamaMid[0].votes = 200; // 全員200で5,600票想定
  const sKasamaMid = validateExtractionSanity(
    kasamaMid,
    { progressPct: 17.05, totalVotesCast: 31671 },
    kasamaCfg
  );
  assert.equal(sKasamaMid.ok, true, sKasamaMid.reasons.join(' / '));

  // 笠間確定（22時50分確定、按分小数あり31,108.999票）
  const kasamaFinalHtml = `
    <p>当日有権者数：60,737人 投票者数：31,671人 22時50分確定 開票率：100％</p>
  `;
  const kasamaMeta = parseMetadataFromHtml(kasamaFinalHtml, kasamaCfg.parser);
  assert.equal(kasamaMeta.officialUpdatedAt, '22時50分');
  assert.equal(kasamaMeta.progressPct, 100);
  assert.equal(kasamaMeta.totalVotesCast, 31671);

  const kasamaFinalCands = Array.from({ length: 28 }, (_, i) => ({
    name: i === 3 ? '羽方 よしのり' : i === 8 ? '田村 幸子' : `笠間候補${i}`,
    votes: i === 8 ? 1223.968 : 1106.85,
  }));
  const sKasamaFinal = validateExtractionSanity(kasamaFinalCands, kasamaMeta, kasamaCfg);
  assert.equal(sKasamaFinal.ok, true, sKasamaFinal.reasons.join(' / '));

  // 鳥取（43立候補・1名逝去除外で42名・100%）
  const tottoriCands = Array.from({ length: 42 }, (_, i) => ({
    name: i === 10 ? '村尾 昌彦' : `鳥取候補${i}`,
    votes: 1200 + i * 20,
  }));
  const sTottori = validateExtractionSanity(
    tottoriCands,
    { progressPct: 100, totalVotesCast: 72000 },
    tottoriCfg
  );
  assert.equal(sTottori.ok, true, sTottori.reasons.join(' / '));

  // 高萩・北茨城（3名、19,288票、totalVotesCast: null）
  const takahagiCands = [
    { name: 'おおあし 光司', votes: 7850 },
    { name: '小川 ともひさ', votes: 6029 },
    { name: '前田 利勝', votes: 5409 },
  ];
  const sTakahagi = validateExtractionSanity(
    takahagiCands,
    { progressPct: 100, totalVotesCast: null },
    takahagiCfg
  );
  assert.equal(sTakahagi.ok, true, sTakahagi.reasons.join(' / '));

  // 宝達志水町（14名、6,416 / 6,496票）
  const hodatsuCands = Array.from({ length: 14 }, (_, i) => ({
    name: i === 4 ? '松本 ゆりこ' : `宝達候補${i}`,
    votes: 458 + (i === 0 ? 4 : 0),
  }));
  const sHodatsu = validateExtractionSanity(
    hodatsuCands,
    { progressPct: 100, totalVotesCast: 6496 },
    hodatsuCfg
  );
  assert.equal(sHodatsu.ok, true, sHodatsu.reasons.join(' / '));
});

// 8. LLM向けHTML圧縮＆非テーブル開票シグナル判定
test('extractCompactHtmlForLlm and hasHtmlCountingSignals behave accurately', () => {
  const nonTableBreakingHtml = `
    <html>
      <head><script>var secret = "ignore_me";</script><style>.x{color:red}</style></head>
      <body>
        <nav><a href="/old">過去の選挙一覧</a></nav>
        <main>
          <h1>ひたちなか市 開票速報（22時30分現在）</h1>
          <p>開票率：96.55%</p>
          <div class="list">
            <div class="item"><span>磯崎 たつや</span><span>14,500票</span></div>
            <div class="item"><span>北原 ゆうじ</span><span>8,000票</span></div>
          </div>
        </main>
        <footer>著作権情報</footer>
      </body>
    </html>
  `;
  const compact = extractCompactHtmlForLlm(nonTableBreakingHtml, hitachinakaCfg);
  assert.equal(compact.includes('ignore_me'), false);
  assert.equal(compact.includes('過去の選挙一覧'), false);
  assert.equal(compact.includes('著作権情報'), false);
  assert.equal(compact.includes('北原 ゆうじ'), true);
  assert.equal(hasHtmlCountingSignals(nonTableBreakingHtml, hitachinakaCfg), true);

  const turnoutOnlyHtml = `
    <html><body>
      <h1>宝達志水町議会議員選挙 投票結果(速報)</h1>
      <p>当日有権者数 9,974人 投票者総数 6,496人 投票率 65.13%</p>
      <p>松本 ゆりこ 等立候補者情報</p>
    </body></html>
  `;
  assert.equal(hasHtmlCountingSignals(turnoutOnlyHtml, hodatsuCfg), false);

  const preCountHtml = `
    <html><body>
      <h1>開票速報</h1>
      <p>現在、開票開始前です。21時頃から開票速報を掲載します。注目候補：北原 ゆうじ</p>
    </body></html>
  `;
  assert.equal(hasHtmlCountingSignals(preCountHtml, hitachinakaCfg), false);
});

// 9. かすみがうら市: 開票前の空「票」テーブル判定（Gemini不要待機）
test('Kasumigaura pre-count empty table is detected as waiting table without counting candidates', () => {
  const preHtml = `
    <html><body>
      <h2>開票中間（ 時 分現在）</h2>
      <table>
        <tr><td>候補者氏名（届出順）</td><td>届出政党</td><td>得票数</td></tr>
        <tr><td>こざの 定信</td><td>無所属</td><td>票</td></tr>
        <tr><td>桜井 しげゆき</td><td>無所属</td><td>票</td></tr>
        <tr><td>桜井 けんいち</td><td>国民民主党</td><td>票</td></tr>
        <tr><td>さくらい 孝行</td><td>無所属</td><td>票</td></tr>
      </table>
      <h2>開票結果（確定時刻 時 分）</h2>
      <table>
        <tr><td>候補者氏名（届出順）</td><td>届出政党</td><td>得票数</td></tr>
        <tr><td>桜井 けんいち</td><td>国民民主党</td><td>票</td></tr>
      </table>
    </body></html>
  `;
  const tables = extractTables(preHtml);
  const candidates = parseCandidatesFromTables(tables, kasumigauraCfg.parser);
  const meta = parseMetadataFromHtml(preHtml, kasumigauraCfg.parser);
  assert.equal(candidates.length, 0);
  assert.equal(hasCandidateTableHeader(tables, kasumigauraCfg.parser), true);
  assert.equal(meta.isFinal, false);
});

// 10. かすみがうら市: 2テーブル同数時は合計票が多い「開票結果」を優先＆同姓3名誤マッチ防止
test('Kasumigaura prefers 2nd final table over intermediate table and distinguishes 3 Sakurais', () => {
  const names = [
    'こざの 定信',
    '桜井 しげゆき',
    '小倉 ひろし',
    '桜井 けんいち',
    ...Array.from({ length: 16 }, (_, i) => `候補${i + 5}`),
    'さくらい 孝行',
  ];
  const makeRows = (baseVote, sakuraiKenichiVote) =>
    names
      .map((n, i) => `<tr><td>${n}</td><td>党</td><td>${i === 3 ? sakuraiKenichiVote : baseVote + i}票</td></tr>`)
      .join('');

  const finalHtml = `
    <html><body>
      <h2>開票中間（21時30分現在）</h2>
      <table>
        <tr><td>候補者氏名（届出順）</td><td>届出政党</td><td>得票数</td></tr>
        ${makeRows(300, 500)}
      </table>
      <h2>開票結果（確定時刻 22時15分）</h2>
      <table>
        <tr><td>候補者氏名（届出順）</td><td>届出政党</td><td>得票数</td></tr>
        ${makeRows(800, 1450)}
      </table>
    </body></html>
  `;
  const tables = extractTables(finalHtml);
  const candidates = parseCandidatesFromTables(tables, kasumigauraCfg.parser);
  const meta = parseMetadataFromHtml(finalHtml, kasumigauraCfg.parser);
  const sanity = validateExtractionSanity(candidates, { ...meta, progressPct: 100 }, kasumigauraCfg);

  assert.equal(candidates.length, 21);
  assert.equal(candidates[3].name, '桜井 けんいち');
  assert.equal(candidates[3].votes, 1450);
  assert.equal(meta.officialUpdatedAt, '22時15分');
  assert.equal(meta.isFinal, true);
  assert.equal(sanity.ok, true, sanity.reasons.join(' / '));

  // 同姓の別候補（桜井 しげゆき / さくらい 孝行）だけでは注目候補マッチにならないこと
  const wrongSakuraiSanity = validateExtractionSanity(
    [{ name: '桜井 しげゆき', votes: 1200 }, { name: 'さくらい 孝行', votes: 1100 }],
    { progressPct: 100 },
    kasumigauraCfg
  );
  assert.equal(wrongSakuraiSanity.ok, false);
  assert.match(wrongSakuraiSanity.reasons.join('\n'), /注目候補/);
});

// 11. 八千代市: ポータルから過去選挙や投票日ページを誤選択せず当日開票結果だけ拾う
test('Yachiyo portal link discovery ignores past elections and voting info pages', () => {
  const portalBefore = `
    <html><body>
      <a href="/soshiki/53/86694.html">12月20日（日曜日）は八千代市議会議員選挙の投票日</a>
      <a href="/soshiki/53/87275.html">八千代市議会議員選挙の立候補者に関係する書類</a>
      <a href="/soshiki/53/75237.html">令和8年2月8日執行 衆議院議員総選挙 投・開票結果</a>
      <a href="/soshiki/53/64836.html">令和7年5月18日執行 八千代市長選挙 投・開票結果</a>
      <a href="/soshiki/53/4421.html">八千代市議会議員選挙の結果</a>
    </body></html>
  `;
  const foundBefore = discoverResultLink(
    portalBefore,
    'https://www.city.yachiyo.lg.jp/soshiki/53/',
    yachiyoCfg.discover_link_keywords,
    yachiyoCfg.exclude_link_keywords
  );
  assert.equal(foundBefore, null);

  const portalLive = `
    <html><body>
      <a href="/soshiki/53/99999.html">令和8年12月20日執行 八千代市議会議員一般選挙 投・開票結果</a>
      ${portalBefore}
    </body></html>
  `;
  const foundLive = discoverResultLink(
    portalLive,
    'https://www.city.yachiyo.lg.jp/soshiki/53/',
    yachiyoCfg.discover_link_keywords,
    yachiyoCfg.exclude_link_keywords
  );
  assert.equal(foundLive?.url, 'https://www.city.yachiyo.lg.jp/soshiki/53/99999.html');
});

// 12. 八千代市: <h2>開票結果</h2>配下の時刻・確定PDFを優先し、投票状況PDFを除外
test('Yachiyo PDF discovery reads heading context and excludes turnout PDFs', () => {
  const yachiyoResultHtml = `
    <html><body>
      <h2>開票結果（八千代市）</h2>
      <ul>
        <li><a href="/uploaded/attachment/52001.pdf">22時現在 [PDFファイル／381KB]</a></li>
        <li><a href="/uploaded/attachment/52002.pdf">22時42分確定（届出順） [PDFファイル／679KB]</a></li>
      </ul>
      <h2>投票状況（八千代市）</h2>
      <ul>
        <li><a href="/uploaded/attachment/51999.pdf">20時現在 [PDFファイル／167KB]</a></li>
      </ul>
    </body></html>
  `;
  const pdfHit = discoverLatestPdfLink(
    yachiyoResultHtml,
    'https://www.city.yachiyo.lg.jp/soshiki/53/99999.html',
    yachiyoCfg.pdf_link_keywords
  );
  assert.equal(pdfHit?.url, 'https://www.city.yachiyo.lg.jp/uploaded/attachment/52002.pdf');

  // 投票状況PDFしか無い状態では null を返すこと
  const turnoutOnlyPdfs = `
    <html><body>
      <h2>投票状況（八千代市）</h2>
      <ul>
        <li><a href="/uploaded/attachment/51999.pdf">20時現在 [PDFファイル／167KB]</a></li>
      </ul>
    </body></html>
  `;
  const noCountingPdf = discoverLatestPdfLink(
    turnoutOnlyPdfs,
    'https://www.city.yachiyo.lg.jp/soshiki/53/99999.html',
    yachiyoCfg.pdf_link_keywords
  );
  assert.equal(noCountingPdf, null);
});

// 13. 複数ポータルURL（portal_urls）の優先順・重複排除・八千代パターン代替探索
test('resolvePortalUrls normalizes priority order and supports multi-portal fallback discovery', () => {
  assert.deepEqual(
    resolvePortalUrls({
      portal_urls: [
        'https://www.city.yachiyo.lg.jp/soshiki/53/',
        '',
        '   ',
        null,
        'https://www.city.yachiyo.lg.jp/soshiki/53/86694.html',
        'https://www.city.yachiyo.lg.jp/',
        'https://www.city.yachiyo.lg.jp/soshiki/53/',
      ],
      portal_url: 'https://www.city.yachiyo.lg.jp/soshiki/53/',
    }),
    [
      'https://www.city.yachiyo.lg.jp/soshiki/53/',
      'https://www.city.yachiyo.lg.jp/soshiki/53/86694.html',
      'https://www.city.yachiyo.lg.jp/',
    ]
  );

  // portal_urls 未指定でも portal_url のみで動作（後方互換）
  assert.deepEqual(resolvePortalUrls({ portal_url: 'https://example.jp/senkyo/' }), [
    'https://example.jp/senkyo/',
  ]);

  // portal_urls の末尾に未重複の portal_url を追加
  assert.deepEqual(
    resolvePortalUrls({
      portal_urls: ['https://example.jp/special/'],
      portal_url: 'https://example.jp/senkyo/',
    }),
    ['https://example.jp/special/', 'https://example.jp/senkyo/']
  );

  // 八千代パターン: 1つ目(soshiki/53/)はリンクなし -> 2つ目(86694.html)で 90028.html を検出
  const portals = [
    {
      url: 'https://www.city.yachiyo.lg.jp/soshiki/53/',
      html: `
        <html><body>
          <a href="/soshiki/53/86694.html">12月20日（日曜日）は八千代市議会議員選挙の投票日</a>
          <a href="/soshiki/53/75237.html">令和8年2月8日執行 衆議院議員総選挙 投・開票結果</a>
        </body></html>
      `,
    },
    {
      url: 'https://www.city.yachiyo.lg.jp/soshiki/53/86694.html',
      html: `
        <html><body>
          <a href="/soshiki/53/90028.html">令和8年12月20日執行 八千代市議会議員選挙 投・開票結果</a>
        </body></html>
      `,
    },
    {
      url: 'https://www.city.yachiyo.lg.jp/',
      html: `<html><body><a href="/soshiki/53/90028.html">開票結果</a></body></html>`,
    },
  ];
  const orderedUrls = resolvePortalUrls({
    portal_urls: portals.map((p) => p.url),
  });
  let discovered = null;
  let hitPortalUrl = null;
  for (const url of orderedUrls) {
    const page = portals.find((p) => p.url === url);
    const hit = discoverResultLink(
      page.html,
      page.url,
      yachiyoCfg.discover_link_keywords,
      yachiyoCfg.exclude_link_keywords
    );
    if (hit) {
      discovered = hit;
      hitPortalUrl = url;
      break;
    }
  }
  assert.equal(hitPortalUrl, 'https://www.city.yachiyo.lg.jp/soshiki/53/86694.html');
  assert.equal(discovered?.url, 'https://www.city.yachiyo.lg.jp/soshiki/53/90028.html');
});

// 14. isPdfUrl 判定
test('isPdfUrl distinguishes PDF links with or without query strings from HTML pages', () => {
  assert.equal(isPdfUrl('https://example.jp/result.pdf'), true);
  assert.equal(isPdfUrl('https://example.jp/result.PDF?v=2'), true);
  assert.equal(isPdfUrl('https://example.jp/result.html'), false);
  assert.equal(isPdfUrl('https://example.jp/pdf-info/index.html'), false);
  assert.equal(isPdfUrl(''), false);
});

// 15. 大網白里市「投開票状況」の検出＋ゴミリンク除外（評価結果・プロポーザル結果・開票案内のみ）
test('discoverResultLink matches 投開票状況 and filters unrelated result/info noise', () => {
  const oamiHtml = `
    <html><body>
      <a href="/0000015854.html">大網白里市長選挙（令和8年12月20日執行）投開票状況</a>
      <a href="/0000015837.html">令和8年大網白里市長選挙 期日前投票者数</a>
    </body></html>
  `;
  const oamiHit = discoverResultLink(oamiHtml, 'https://www.city.oamishirasato.lg.jp/');
  assert.equal(oamiHit?.url, 'https://www.city.oamishirasato.lg.jp/0000015854.html');

  const noiseHtml = `
    <html><body>
      <a href="/list03298.html">評価結果</a>
      <a href="/proposal.html">焼山浄化センター等維持管理業務委託公募型プロポーザルの審査結果について</a>
      <a href="/page020462.html">神立駅西口市有地の民間活用に向けた公募型プロポーザル結果について</a>
      <a href="/news/detail.php?news=751">丸森町長選挙の開票について</a>
    </body></html>
  `;
  const noiseHit = discoverResultLink(noiseHtml, 'https://example.jp/');
  assert.equal(noiseHit, null);
});

// 16. 三芳町: 横持ち複数時刻テーブルで左端の途中値ではなく右端の「確定 22時10分」を抽出
test('Miyoshi horizontal multi-time table picks final column and 100% progress', () => {
  const miyoshiHtml = `
    <html><body>
      <table>
        <tr><th>届出番号</th><th>候補者名</th><th>得票数 22時00分 現在</th><th>得票数 --時--分 現在</th><th>得票数 --時--分 現在</th><th>確定 22時10分</th></tr>
        <tr><td>1</td><td>本名 ひろし</td><td>2,099</td><td></td><td></td><td>2,106</td></tr>
        <tr><td>2</td><td>山田 まさひろ</td><td>3,782</td><td></td><td></td><td>3,786</td></tr>
        <tr><td>3</td><td>林 いさお</td><td>5,649</td><td></td><td></td><td>5,681</td></tr>
        <tr><td>開票率</td><td>99.04%</td><td>-%</td><td>-%</td><td>100%</td></tr>
      </table>
    </body></html>
  `;
  const tables = extractTables(miyoshiHtml);
  const candidates = parseCandidatesFromTables(tables);
  const meta = parseMetadataFromHtml(miyoshiHtml);
  assert.equal(candidates.length, 3);
  assert.equal(candidates.find((c) => c.name.includes('林'))?.votes, 5681);
  assert.equal(meta.progressPct, 100);
  assert.equal(meta.officialUpdatedAt, '22時10分');
  assert.equal(meta.isFinal, true);
});

// 17. 阿久根市: 非標準見出し「最終 (午後9時5分確定)」のHTML表を直接抽出
test('Akune non-standard final column header extracts all 3 candidates directly', () => {
  const akuneHtml = `
    <html><body>
      <table>
        <tr><th>当日有権者数</th><th>投票者数</th><th>投票率</th></tr>
        <tr><td>14,985人</td><td>9,374人</td><td>62.56%</td></tr>
      </table>
      <table>
        <tr><th>届出番号</th><th>候補者氏名</th><th>最終 (午後9時5分確定)</th></tr>
        <tr><td>1</td><td>渡辺 ひさはる</td><td>769票</td></tr>
        <tr><td>2</td><td>白石 じゅんいち</td><td>2,909票</td></tr>
        <tr><td>3</td><td>松崎 ゆうすけ</td><td>5,651票</td></tr>
      </table>
    </body></html>
  `;
  const tables = extractTables(akuneHtml);
  const candidates = parseCandidatesFromTables(tables);
  const meta = parseMetadataFromHtml(akuneHtml);
  assert.equal(candidates.length, 3);
  assert.equal(candidates.find((c) => c.name.includes('松崎'))?.votes, 5651);
  assert.equal(meta.officialUpdatedAt, '午後9時5分');
  assert.equal(meta.isFinal, true);
});

// 19. 八街市: 「開票結果」見出しを「開票状況 22時30分現在」より優先し、市長選/市議補選を正確に分離
test('Yachimata prefers 開票結果 heading over 22:30 status and separates mayor vs by-election PDFs', () => {
  const yachimataHtml = `
    <html><body>
      <h2>令和8年八街市長選挙及び八街市議会議員補欠選挙投開票結果</h2>
      <h2>開票状況</h2>
      <ul>
        <li>22時現在 <a href="/uploaded/attachment/28754.pdf">市長選挙 [PDFファイル／22KB]</a></li>
        <li><a href="/uploaded/attachment/28755.pdf">市議会議員補欠選挙 [PDFファイル／25KB]</a></li>
        <li>22時30分現在 <a href="/uploaded/attachment/28756.pdf">市議会議員補欠選挙 [PDFファイル／25KB]</a></li>
      </ul>
      <h2>開票結果</h2>
      <ul>
        <li><a href="/uploaded/attachment/28757.pdf">市長選挙 [PDFファイル／26KB]</a></li>
        <li><a href="/uploaded/attachment/28758.pdf">市議会議員補欠選挙 [PDFファイル／29KB]</a></li>
      </ul>
    </body></html>
  `;
  const mayorPdf = discoverLatestPdfLink(
    yachimataHtml,
    'https://www.city.yachimata.lg.jp/site/senkan/66049.html',
    undefined,
    '八街市長選挙'
  );
  assert.equal(mayorPdf?.url, 'https://www.city.yachimata.lg.jp/uploaded/attachment/28757.pdf');

  const byElectionPdf = discoverLatestPdfLink(
    yachimataHtml,
    'https://www.city.yachimata.lg.jp/site/senkan/66049.html',
    undefined,
    '八街市議会議員補欠選挙'
  );
  assert.equal(byElectionPdf?.url, 'https://www.city.yachimata.lg.jp/uploaded/attachment/28758.pdf');
});

// 20. 松山市: 同ページの愛媛県知事選PDFと松山市長選PDFを正確に分離
test('Matsuyama separates governor and mayor PDFs on the same result page', () => {
  const matsuyamaHtml = `
    <html><body>
      <ul>
        <li><a href="/20261115kekka.files/20261115result_chiji.pdf">愛媛県知事選挙 投・開票結果（PDF：201KB）</a></li>
        <li><a href="/20261115kekka.files/20261115result_shicho.pdf">松山市長選挙 投・開票結果（PDF：203KB）</a></li>
      </ul>
    </body></html>
  `;
  const govPdf = discoverLatestPdfLink(
    matsuyamaHtml,
    'https://www.city.matsuyama.ehime.jp/shisei/senkyo/senkyodata/senkyokekka/20261115kekka.html',
    undefined,
    '愛媛県知事選挙'
  );
  assert.equal(
    govPdf?.url,
    'https://www.city.matsuyama.ehime.jp/20261115kekka.files/20261115result_chiji.pdf'
  );

  const mayorPdf = discoverLatestPdfLink(
    matsuyamaHtml,
    'https://www.city.matsuyama.ehime.jp/shisei/senkyo/senkyodata/senkyokekka/20261115kekka.html',
    undefined,
    '松山市長選挙'
  );
  assert.equal(
    mayorPdf?.url,
    'https://www.city.matsuyama.ehime.jp/20261115kekka.files/20261115result_shicho.pdf'
  );
});

// 21. 小竹町: 拡張子なし .ashx PDFリンク（&amp; デコード含む）を検出・選挙種別分離
test('Kotake discovers extensionless .ashx PDF links with decoded query strings', () => {
  const kotakeHtml = `
    <html><body>
      <a href="/common/UploadFileOutput.ashx?c_id=3&amp;id=4271&amp;sub_id=3&amp;flid=12770">小竹町長選挙開票結果（PDF：25.6キロバイト）</a>
      <a href="/common/UploadFileOutput.ashx?c_id=3&amp;id=4271&amp;sub_id=2&amp;flid=12769">小竹町議会議員一般選挙開票結果（PDF：36.8キロバイト）</a>
    </body></html>
  `;
  const councilPdf = discoverLatestPdfLink(
    kotakeHtml,
    'https://town.kotake.lg.jp/hpkiji/pub/detail.aspx?c_id=3&type=top&id=4271',
    undefined,
    '小竹町議会議員一般選挙'
  );
  assert.equal(
    councilPdf?.url,
    'https://town.kotake.lg.jp/common/UploadFileOutput.ashx?c_id=3&id=4271&sub_id=2&flid=12769'
  );
});

// 22. 確定表記バリエーション（結了（21時48分） / 時刻なし 開票結果（確定）＋後続立候補者一覧）
test('parseMetadataFromHtml recognizes 結了 and timeless 開票結果（確定） as final', () => {
  const kotakeMeta = parseMetadataFromHtml('<p>小竹町長選挙 結了（21時48分）</p>');
  assert.equal(kotakeMeta.officialUpdatedAt, '21時48分');
  assert.equal(kotakeMeta.isFinal, true);

  const tsubetsuMeta = parseMetadataFromHtml(
    '<h2>開票結果（確定）</h2><p>立候補者一覧 8時30分現在</p>'
  );
  assert.equal(tsubetsuMeta.officialUpdatedAt, '確定');
  assert.equal(tsubetsuMeta.isFinal, true);
});

// 18. 丸森町: 「期日前投票者数 2,086」を誤マッチせず「投票総数 6,147」で誤報ガード通過
test('Marumori metadata prefers 投票総数 over 期日前投票者数 and passes sanity guard', () => {
  const marumoriHtml = `
    <html><body>
      <p>投票者数（速報） 期日前投票者数 2,086</p>
      <table>
        <tr><th>候補者名</th><th>得票数</th><th></th></tr>
        <tr><td>大槻 まさよし</td><td>2,545</td><td>当選人</td></tr>
        <tr><td>きくち 修一</td><td>2,276</td><td></td></tr>
        <tr><td>鈴木 美智子</td><td>1,238</td><td></td></tr>
      </table>
      <table>
        <tr><th>投票総数</th><td>6,147</td></tr>
        <tr><th>有効投票</th><td>6,059</td></tr>
        <tr><th>無効投票</th><td>88</td></tr>
      </table>
    </body></html>
  `;
  const tables = extractTables(marumoriHtml);
  const candidates = parseCandidatesFromTables(tables);
  const meta = parseMetadataFromHtml(marumoriHtml);
  const sanity = validateExtractionSanity(candidates, meta, {
    seats: 1,
    total_candidates: 3,
    watch_candidates: [{ name: '大槻 まさよし', aliases: ['大槻'] }],
  });
  assert.equal(meta.totalVotesCast, 6147);
  assert.equal(candidates.length, 3);
  assert.equal(candidates.find((c) => c.name.includes('大槻'))?.votes, 2545);
  assert.equal(sanity.ok, true, sanity.reasons.join(' / '));
});

// 23. 西東京市（2026-12-27）: 「100パーセント」＋「※最終確定値」を確定・100%・23時50分として認識
test('Nishitokyo 2026-12-27 katakana percent and 最終確定値 metadata are recognized as final', () => {
  const nishitokyoHtml = `
    <html><body>
      <h2>開票結果（届出順）</h2>
      <p>更新 23時28分現在</p>
      <table>
        <tr>
          <th>当選</th><th>候補者名</th><th>党派名</th>
          <th>22時30分<br>開票率<br>（67.64パーセント）</th>
          <th>23時00分<br>開票率<br>（95.12パーセント）</th>
          <th>23時30分<br>開票率<br>※当日速報値<br>（100パーセント）</th>
          <th>23時50分<br>開票率<br>※最終確定値<br>（100パーセント）</th>
        </tr>
        <tr>
          <td>○</td><td>鈴木 ゆうま</td><td>国民民主党</td>
          <td>2,300</td><td>2,500</td><td>2,519.000</td><td>2,519.000</td>
        </tr>
      </table>
    </body></html>
  `;
  const meta = parseMetadataFromHtml(nishitokyoHtml);
  assert.equal(meta.progressPct, 100);
  assert.equal(meta.isFinal, true);
  assert.equal(meta.officialUpdatedAt, '23時50分');
});

// 24. 宮崎県知事選: Excel (.xls) と投票内訳/見え消しを除外し、候補者別PDFを優先選択
test('Miyazaki Excel+PDF page skips .xls and breakdown links and picks candidate PDF', () => {
  const html = `
    <html><body>
      <ul>
        <li><a href="/documents/113304/113304_20261228003201-1.xls">確定開票結果（候補者別）（エクセル：39KB）</a></li>
        <li><a href="/documents/113304/113304_20261228003234-1.pdf">確定開票結果（候補者別）（PDF：87KB）</a></li>
        <li><a href="/documents/113304/113304_20261228171313-1.pdf">【12月28日訂正】確定開票結果（投票内訳）（PDF：173KB）</a></li>
        <li><a href="/documents/113304/113304_20261228171245-1.pdf">【12月28日訂正：見え消し】確定開票結果（投票内訳）（PDF：173KB）</a></li>
      </ul>
    </body></html>
  `;
  const hit = discoverResultLink(
    html,
    'https://www.pref.miyazaki.lg.jp/senkyo/kense/senkyo/20261016090038.html',
    ['開票結果', '開票速報', '開票状況', '開票'],
    [],
    { electionName: '宮崎県知事選挙', electionDate: '2026-12-27' }
  );
  assert.ok(hit);
  assert.equal(hit.url, 'https://www.pref.miyazaki.lg.jp/documents/113304/113304_20261228003234-1.pdf');
  assert.equal(isUnsupportedDocUrl('https://example.lg.jp/a.xlsx?dl=1'), true);
  assert.equal(isUnsupportedDocUrl('https://example.lg.jp/a.pdf'), false);
});

// 25. 東庄町長選: 無日付の過去町議補選リンクではなく、日付・種別一致の最新町長選リンクを選択
test('Tohnosho portal prefers dated 2026-12-27 mayor link over undated council by-election link', () => {
  const html = `
    <html><body>
      <ul>
        <li><a href="/gyoseijoho/senkyo/senkyokekka/3892.html">東庄町議会議員補欠選挙 開票結果</a></li>
        <li><a href="/gyoseijoho/senkyo/senkyokekka/5733.html">令和5年11月19日執行 東庄町議会議員一般選挙 開票結果</a></li>
        <li><a href="/gyoseijoho/senkyo/senkyokekka/9075.html">令和8年12月27日執行 東庄町長選挙および東庄町議会議員補欠選挙 開票結果</a></li>
      </ul>
    </body></html>
  `;
  const hit = discoverResultLink(
    html,
    'https://www.town.tohnosho.chiba.jp/gyoseijoho/senkyo/index.html',
    ['開票結果', '開票速報', '開票状況', '開票'],
    [],
    { electionName: '東庄町長選挙', electionDate: '2026-12-27' }
  );
  assert.ok(hit);
  assert.equal(hit.url, 'https://www.town.tohnosho.chiba.jp/gyoseijoho/senkyo/senkyokekka/9075.html');
  assert.equal(scoreElectionDateMatch('令和8年12月27日執行 東庄町長選挙', '/9075.html', '2026-12-27'), 8);
  assert.equal(scoreElectionDateMatch('令和5年11月19日執行 東庄町議会議員一般選挙', '/5733.html', '2026-12-27'), -6);
});

// 26. AIリンク抽出は .xls/.xlsx/.docx/.zip を除外し、.pdf/.html のみ残す
test('extractElectionLinksForAi excludes Excel, Word, and ZIP files while keeping HTML and PDF', () => {
  const html = `
    <html><body>
      <a href="/a.xls">開票結果（Excel）</a>
      <a href="/b.xlsx">開票結果（xlsx）</a>
      <a href="/c.docx">開票結果（Word）</a>
      <a href="/d.zip">開票結果（ZIP）</a>
      <a href="/e.pdf">開票結果（PDF）</a>
      <a href="/f.html">開票結果（HTML）</a>
    </body></html>
  `;
  const links = extractElectionLinksForAi(html, 'https://example.lg.jp/senkyo/index.html');
  assert.deepEqual(
    links.map((l) => l.url),
    ['https://example.lg.jp/e.pdf', 'https://example.lg.jp/f.html']
  );
});

// 27. fetchWithRetry は一時エラー・HTTP 503を1回リトライし、HTTP 404は即失敗する
let asyncTestPassed = false;
async function runAsyncTests() {
  // 27a: 一時的ネットワークエラー -> 2回目で成功
  let calls = 0;
  const res1 = await fetchWithRetry('https://example.lg.jp/ok1', {
    maxRetries: 1,
    backoffMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return { ok: true, status: 200, statusText: 'OK' };
    },
  });
  assert.equal(res1.status, 200);
  assert.equal(calls, 2);

  // 27b: HTTP 503 -> 2回目で成功
  calls = 0;
  const res2 = await fetchWithRetry('https://example.lg.jp/ok2', {
    maxRetries: 1,
    backoffMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503, statusText: 'Service Unavailable' };
      return { ok: true, status: 200, statusText: 'OK' };
    },
  });
  assert.equal(res2.status, 200);
  assert.equal(calls, 2);

  // 27c: HTTP 404 -> リトライせず即失敗
  calls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry('https://example.lg.jp/missing', {
        maxRetries: 1,
        backoffMs: 1,
        fetchImpl: async () => {
          calls += 1;
          return { ok: false, status: 404, statusText: 'Not Found' };
        },
      }),
    /HTTP 404/
  );
  assert.equal(calls, 1);

  asyncTestPassed = true;
  passed += 1;
  console.log('PASS: fetchWithRetry retries transient network error and 503 once, fails immediately on 404');
}

await runAsyncTests();
assert.equal(asyncTestPassed, true);

console.log(`\n全 ${passed} 件のオフライン検証テストに合格しました。`);
