#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractTables,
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

assert.ok(hitachinakaCfg && kasamaCfg && takahagiCfg && hodatsuCfg && tottoriCfg, '設定ファイルに対象選挙が存在すること');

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

console.log(`\n全 ${passed} 件のオフライン検証テストに合格しました。`);
