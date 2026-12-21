#!/usr/bin/env node
/**
 * スマホレスキュー機能（rescue-url.mjs / issue-rescue.mjs）のオフライン単体テスト
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validatePublicHttpUrl,
  findTargetElection,
  applyElectionPatch,
} from './rescue-url.mjs';
import {
  extractUrlsFromText,
  parseIssueHeuristics,
  formatDiagnosisComment,
} from './issue-rescue.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'config', 'elections.json'), 'utf-8'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

// 1. validatePublicHttpUrl - valid URLs
test('validatePublicHttpUrl accepts public http/https URLs', () => {
  assert.equal(
    validatePublicHttpUrl('https://www.city.yachiyo.lg.jp/soshiki/53/90028.html'),
    'https://www.city.yachiyo.lg.jp/soshiki/53/90028.html'
  );
  assert.equal(
    validatePublicHttpUrl('  http://example.lg.jp/result.pdf  '),
    'http://example.lg.jp/result.pdf'
  );
});

// 2. validatePublicHttpUrl - rejects non-http(s), localhost, private IPs
test('validatePublicHttpUrl blocks SSRF / non-public URLs', () => {
  const badUrls = [
    '',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://example.com/a.pdf',
    'http://localhost/admin',
    'http://sub.localhost:8080/a',
    'http://printer.local/status',
    'http://127.0.0.1/test',
    'http://10.0.0.1/internal',
    'http://192.168.1.1/router',
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1/x',
    'http://172.31.255.255/x',
    'http://0.0.0.0/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fe80::1]/',
    'http://[fd00::1]/',
  ];
  for (const url of badUrls) {
    assert.throws(() => validatePublicHttpUrl(url), `Should reject: ${url}`);
  }
  // 172.32.x.x はパブリックなので許可
  assert.equal(validatePublicHttpUrl('http://172.32.0.1/'), 'http://172.32.0.1/');
});

// 3. findTargetElection - active priority, suffix tolerance, fallback to inactive
test('findTargetElection prioritizes active elections and strips admin suffixes', () => {
  const yachiyo = findTargetElection(config, '八千代');
  assert.equal(yachiyo.id, '2026-12-20-chiba-yachiyo-city');

  const kasumi = findTargetElection(config, 'かすみがうら市');
  assert.equal(kasumi.id, '2026-12-20-ibaraki-kasumigaura-city');

  // inactive な過去選挙もID/自治体名でフォールバック可能
  const tottori = findTargetElection(config, '鳥取');
  assert.equal(tottori.id, '2026-11-22-tottori-city');

  // 存在しない自治体
  assert.throws(() => findTargetElection(config, 'アトランティス市'), /見つかりません/);
});

// 4. applyElectionPatch - results_url, portal_urls prepend, aliases dedupe, exclude keywords
test('applyElectionPatch updates fields cleanly without mutating original', () => {
  const orig = config.elections.find((e) => e.id === '2026-12-20-chiba-yachiyo-city');
  const origSnapshot = JSON.stringify(orig);

  const { patched, changes } = applyElectionPatch(orig, {
    results_url: 'https://www.city.yachiyo.lg.jp/soshiki/53/99999.html',
    add_portal_url: 'https://www.city.yachiyo.lg.jp/soshiki/53/special.html',
    add_aliases: ['飛知和まりこ', 'ひちわ真理子'], // 後者は既存重複
    add_exclude_keywords: ['期日前', '投票日'], // 後者は既存重複
  });

  // 元オブジェクトは変更されていないこと
  assert.equal(JSON.stringify(orig), origSnapshot);
  assert.equal(patched.results_url, 'https://www.city.yachiyo.lg.jp/soshiki/53/99999.html');
  assert.equal(patched.portal_urls[0], 'https://www.city.yachiyo.lg.jp/soshiki/53/special.html');
  assert.equal(patched.portal_urls[1], orig.portal_url);
  assert.ok(patched.watch_candidates[0].aliases.includes('飛知和まりこ'));
  assert.equal(
    patched.watch_candidates[0].aliases.filter((a) => a === 'ひちわ真理子').length,
    1
  );
  assert.ok(patched.exclude_link_keywords.includes('期日前'));
  assert.equal(
    patched.exclude_link_keywords.filter((k) => k === '投票日').length,
    1
  );
  assert.equal(changes.length, 4);
});

// 5. applyElectionPatch - clear_results_url
test('applyElectionPatch clears results_url when requested', () => {
  const orig = config.elections.find((e) => e.id === '2026-12-20-chiba-yachiyo-city');
  const { patched, changes } = applyElectionPatch(orig, { clear_results_url: true });
  assert.equal(patched.results_url, '');
  assert.equal(changes.length, 1);
  assert.match(changes[0], /クリア/);

  // 既に空なら変更なし
  const second = applyElectionPatch(patched, { clear_results_url: true });
  assert.equal(second.changes.length, 0);
});

// 6. applyElectionPatch - rejects unsafe URL
test('applyElectionPatch rejects unsafe results_url', () => {
  const orig = config.elections.find((e) => e.id === '2026-12-20-chiba-yachiyo-city');
  assert.throws(
    () => applyElectionPatch(orig, { results_url: 'http://127.0.0.1/secret' }),
    /プライベートIP|ループバック/
  );
});

// 7. extractUrlsFromText - trims Japanese punctuation and unmatched parens
test('extractUrlsFromText trims trailing Japanese punctuation cleanly', () => {
  const text = [
    '八千代市の速報URLは https://www.city.yachiyo.lg.jp/soshiki/53/90028.html。',
    '参考（https://example.lg.jp/index.html）、これも「https://example.lg.jp/a.pdf」です。',
    '重複チェック: https://www.city.yachiyo.lg.jp/soshiki/53/90028.html',
  ].join('\n');
  const urls = extractUrlsFromText(text);
  assert.deepEqual(urls, [
    'https://www.city.yachiyo.lg.jp/soshiki/53/90028.html',
    'https://example.lg.jp/index.html',
    'https://example.lg.jp/a.pdf',
  ]);
});

// 8. parseIssueHeuristics - extracts election, URL, portal, alias, clear intent
test('parseIssueHeuristics parses common Japanese rescue requests', () => {
  const h1 = parseIssueHeuristics(
    '八千代が取れない\n八千代市の速報URLは https://www.city.yachiyo.lg.jp/soshiki/53/90028.html です。',
    config
  );
  assert.equal(h1.target_election_id, '2026-12-20-chiba-yachiyo-city');
  assert.equal(h1.action, 'set_results_url');
  assert.equal(h1.results_url, 'https://www.city.yachiyo.lg.jp/soshiki/53/90028.html');

  const h2 = parseIssueHeuristics(
    'かすみがうら市のポータルURLを追加: https://www.city.kasumigaura.lg.jp/new.html',
    config
  );
  assert.equal(h2.target_election_id, '2026-12-20-ibaraki-kasumigaura-city');
  assert.equal(h2.action, 'add_portal_url');
  assert.equal(h2.add_portal_url, 'https://www.city.kasumigaura.lg.jp/new.html');

  const h3 = parseIssueHeuristics('八千代の別名は「ひちわ まりこ」です', config);
  assert.equal(h3.target_election_id, '2026-12-20-chiba-yachiyo-city');
  assert.equal(h3.action, 'add_alias');
  assert.deepEqual(h3.add_aliases, ['ひちわ まりこ']);

  const h4 = parseIssueHeuristics('八千代のresults_urlをクリアして自動探索に戻して', config);
  assert.equal(h4.target_election_id, '2026-12-20-chiba-yachiyo-city');
  assert.equal(h4.action, 'clear_results_url');
  assert.equal(h4.clear_results_url, true);
});

// 9. formatDiagnosisComment - renders key fields and HTML diagnostic block
test('formatDiagnosisComment formats success and diagnostic reports', () => {
  const targetCfg = config.elections.find((e) => e.id === '2026-12-20-chiba-yachiyo-city');
  const okMd = formatDiagnosisComment({
    targetCfg,
    intent: { action: 'set_results_url', summary: '八千代市の速報URLを設定' },
    intentSource: 'Gemini意図抽出',
    changes: ['results_url を更新'],
    report: {
      status: 'final',
      progress_pct: 100,
      official_updated_at: '22時15分',
      source_url: 'https://www.city.yachiyo.lg.jp/soshiki/53/90028.html',
      total_candidates: 41,
      counted_votes: 49123,
      watched_summaries: [
        {
          name: '飛知和 真理子',
          official_name: 'ひちわ 真理子',
          found: true,
          rank: 15,
          votes: 2131,
          diff_from_cutoff: 450,
          cutoff_label: '次点(29位)との差',
        },
      ],
    },
  });
  assert.match(okMd, /八千代市議会議員一般選挙/);
  assert.match(okMd, /2,131票/);
  assert.match(okMd, /15位/);
  assert.match(okMd, /41名/);

  const errMd = formatDiagnosisComment({
    targetCfg,
    intent: { action: 'diagnose', summary: '診断のみ' },
    intentSource: 'ルール抽出',
    changes: [],
    report: {
      status: 'error',
      error_message: 'HTTP 404',
      source_url: 'https://example.lg.jp/missing.html',
      candidates: [],
      watched_summaries: [],
    },
    diagnostic: {
      checkedUrl: 'https://example.lg.jp/missing.html',
      httpStatus: 404,
      contentType: 'text/html',
      tableCount: 2,
      tableHeaders: ['氏名 / 得票'],
      pdfCandidate: '開票結果PDF (https://example.lg.jp/r.pdf)',
    },
  });
  assert.match(errMd, /取得エラー/);
  assert.match(errMd, /追加HTML診断/);
  assert.match(errMd, /HTTP\*\*: 404/);
  assert.match(errMd, /開票結果PDF/);
});

console.log(`\n全 ${passed} 件のレスキュー単体テストが成功しました`);
