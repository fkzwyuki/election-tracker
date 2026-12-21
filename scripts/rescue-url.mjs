#!/usr/bin/env node
/**
 * スマホからの緊急URL補正・即時反映スクリプト（GitHub Actions workflow_dispatch 用）
 *
 * 環境変数:
 *   INPUT_MUNICIPALITY      (必須) 対象自治体名または選挙ID（例: 八千代）
 *   INPUT_RESULTS_URL       (任意) 直接指定する開票速報URL（HTML/PDF）
 *   INPUT_ADD_ALIAS         (任意) 注目候補に追加する表記ゆれ（カンマ区切り可）
 *   INPUT_CLEAR_RESULTS_URL (任意) "true" で results_url をクリアし自動探索に戻す
 *   GITHUB_STEP_SUMMARY     (任意) Actions サマリー出力先ファイルパス
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectSingleElection } from './collect.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'elections.json');
const OUTPUT_PATH = path.join(ROOT_DIR, 'docs', 'data', 'latest.json');

function normalizeKey(str) {
  return String(str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .trim();
}

function stripAdminSuffix(str) {
  return normalizeKey(str).replace(/(?:都|道|府|県|市|町|村|区)$/g, '');
}

/**
 * 外部アクセス先のURL安全検証（SSRF対策）
 * HTTP/HTTPS かつ localhost・プライベートIP・リンクローカルを拒否する
 */
export function validatePublicHttpUrl(urlStr) {
  const raw = String(urlStr || '').trim();
  if (!raw) {
    throw new Error('URLが空です');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`不正なURL形式です: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`HTTP/HTTPS以外のURLは許可されていません: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname === '::'
  ) {
    throw new Error(`ローカルホスト・内部ドメインは許可されていません: ${hostname}`);
  }

  // IPv4-mapped IPv6 (::ffff:127.0.0.1 や Nodeの正規化形 ::ffff:7f00:1 等) をドット10進へ復元
  let ipv4Candidate = hostname;
  if (hostname.startsWith('::ffff:')) {
    const tail = hostname.slice(7);
    const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      ipv4Candidate = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    } else {
      ipv4Candidate = tail;
    }
  }
  const ipv4Match = ipv4Candidate.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) {
      throw new Error(`不正なIPアドレスです: ${hostname}`);
    }
    const [a, b] = octets;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      throw new Error(`プライベートIP・ループバックIPは許可されていません: ${hostname}`);
    }
  } else if (hostname.includes(':')) {
    // IPv6 ULA (fc00::/7) / link-local (fe80::/10)
    if (/^(?:fc|fd|fe[89ab])/i.test(hostname)) {
      throw new Error(`内部IPv6アドレスは許可されていません: ${hostname}`);
    }
  }

  return parsed.toString();
}

/**
 * 自治体名・選挙名・IDから対象選挙を特定する（active: true を優先）
 */
export function findTargetElection(config, query) {
  const elections = Array.isArray(config?.elections) ? config.elections : [];
  const qNorm = normalizeKey(query);
  const qStem = stripAdminSuffix(query);
  if (!qNorm) {
    throw new Error('対象自治体・選挙の指定が空です');
  }

  const matchPool = (pool) => {
    const exact = pool.filter((e) => {
      const id = normalizeKey(e.id);
      const muni = normalizeKey(e.municipality);
      const muniStem = stripAdminSuffix(e.municipality);
      const name = normalizeKey(e.name);
      return (
        id === qNorm ||
        muni === qNorm ||
        (qStem && muniStem === qStem) ||
        name === qNorm
      );
    });
    if (exact.length === 1) return exact;
    if (exact.length > 1) return exact;

    return pool.filter((e) => {
      const haystacks = [
        normalizeKey(e.id),
        normalizeKey(e.municipality),
        normalizeKey(e.name),
        normalizeKey(e.prefecture),
        `${normalizeKey(e.prefecture)}${normalizeKey(e.municipality)}`,
      ];
      return haystacks.some(
        (h) => h && (h.includes(qNorm) || (qStem && qStem.length >= 2 && h.includes(qStem)))
      );
    });
  };

  const activePool = elections.filter((e) => e.active === true);
  let hits = matchPool(activePool);
  if (hits.length === 0) {
    hits = matchPool(elections);
  }

  if (hits.length === 0) {
    const activeList = activePool.map((e) => `${e.municipality}（${e.name} / ${e.id}）`).join('、');
    throw new Error(
      `「${query}」に一致する選挙が見つかりません。現在activeな選挙: ${activeList || 'なし'}`
    );
  }
  if (hits.length > 1) {
    const list = hits.map((e) => `${e.municipality}（${e.name} / ${e.id}）`).join('、');
    throw new Error(
      `「${query}」に複数の選挙が一致しました。選挙IDまたは正式名で指定してください: ${list}`
    );
  }

  return hits[0];
}

function splitKeywords(input) {
  if (!input) return [];
  const rawList = Array.isArray(input) ? input : String(input).split(/[,、\n]+/);
  return rawList.map((s) => String(s || '').trim()).filter(Boolean);
}

/**
 * 選挙設定オブジェクトへパッチを適用したコピーと変更履歴を返す
 */
export function applyElectionPatch(electionCfg, patch = {}) {
  const patched = structuredClone(electionCfg);
  const changes = [];

  if (patch.clear_results_url === true) {
    if (patched.results_url) {
      changes.push(`results_url をクリア（旧: ${patched.results_url}）→ 自動探索モードに戻す`);
      patched.results_url = '';
    }
  } else if (patch.results_url && String(patch.results_url).trim()) {
    const safeUrl = validatePublicHttpUrl(patch.results_url);
    if (patched.results_url !== safeUrl) {
      changes.push(
        `results_url を更新: ${patched.results_url || '(未設定)'} → ${safeUrl}`
      );
      patched.results_url = safeUrl;
    }
  }

  if (patch.add_portal_url && String(patch.add_portal_url).trim()) {
    const safePortal = validatePublicHttpUrl(patch.add_portal_url);
    const existing = Array.isArray(patched.portal_urls)
      ? patched.portal_urls.filter(Boolean)
      : patched.portal_url
        ? [patched.portal_url]
        : [];
    const deduped = [safePortal, ...existing.filter((u) => u !== safePortal)];
    const prevSerialized = JSON.stringify(patched.portal_urls || []);
    if (JSON.stringify(deduped) !== prevSerialized) {
      patched.portal_urls = deduped;
      changes.push(`portal_urls の先頭に追加: ${safePortal}`);
    }
  }

  const aliasesToAdd = splitKeywords(patch.add_aliases);
  if (aliasesToAdd.length > 0 && Array.isArray(patched.watch_candidates) && patched.watch_candidates.length > 0) {
    let targetCandidate = patched.watch_candidates[0];
    if (patched.watch_candidates.length > 1 && patch.target_candidate_name) {
      const want = normalizeKey(patch.target_candidate_name);
      const found = patched.watch_candidates.find(
        (w) =>
          normalizeKey(w.name).includes(want) ||
          want.includes(normalizeKey(w.name)) ||
          (w.aliases || []).some((a) => normalizeKey(a).includes(want))
      );
      if (found) targetCandidate = found;
    }
    const existingAliases = Array.isArray(targetCandidate.aliases) ? targetCandidate.aliases : [];
    const existingSet = new Set([targetCandidate.name, ...existingAliases].map(normalizeKey));
    const added = [];
    for (const alias of aliasesToAdd) {
      const norm = normalizeKey(alias);
      if (!norm || existingSet.has(norm)) continue;
      existingAliases.push(alias);
      existingSet.add(norm);
      added.push(alias);
    }
    if (added.length > 0) {
      targetCandidate.aliases = existingAliases;
      changes.push(`注目候補「${targetCandidate.name}」の aliases に追加: ${added.join('、')}`);
    }
  }

  const excludeToAdd = splitKeywords(patch.add_exclude_keywords);
  if (excludeToAdd.length > 0) {
    const existing = Array.isArray(patched.exclude_link_keywords)
      ? patched.exclude_link_keywords
      : [];
    const existingSet = new Set(existing.map(normalizeKey));
    const added = [];
    for (const kw of excludeToAdd) {
      const norm = normalizeKey(kw);
      if (!norm || existingSet.has(norm)) continue;
      existing.push(kw);
      existingSet.add(norm);
      added.push(kw);
    }
    if (added.length > 0) {
      patched.exclude_link_keywords = existing;
      changes.push(`exclude_link_keywords に追加: ${added.join('、')}`);
    }
  }

  return { patched, changes };
}

function buildStepSummaryMarkdown(targetCfg, changes, report, saved) {
  const statusMap = {
    final: '確定 (final)',
    counting: '開票中 (counting)',
    pre_count: '開票前/待機 (pre_count)',
    error: 'エラー (error)',
  };
  const watchedLines = (report.watched_summaries || []).map((w) => {
    if (!w.found) return `- ${w.name}: 未検出`;
    return `- ${w.name}（表記: ${w.official_name || w.name}）: ${w.rank}位 / ${w.votes?.toLocaleString('en-US')}票`;
  });

  const lines = [
    `## 緊急URL補正結果: ${targetCfg.name} (\`${targetCfg.id}\`)`,
    '',
    `| 項目 | 内容 |`,
    `| :--- | :--- |`,
    `| 反映状態 | ${saved ? '✅ config/elections.json と latest.json を更新' : '❌ エラーのためファイル更新なし'} |`,
    `| ステータス | ${statusMap[report.status] || report.status} |`,
    `| 開票率 | ${report.progress_pct !== null && report.progress_pct !== undefined ? `${report.progress_pct}%` : '不明'} |`,
    `| 公表時刻 | ${report.official_updated_at || '不明'} |`,
    `| 取得元URL | ${report.source_url || '(なし)'} |`,
    `| 候補者数 | ${report.status === 'counting' || report.status === 'final' ? `${report.total_candidates ?? 0}名` : report.total_candidates ? `未取得（登録: ${report.total_candidates}名）` : '0名'} |`,
    `| 開票済票数 | ${typeof report.counted_votes === 'number' ? `${report.counted_votes.toLocaleString('en-US')}票` : '不明'} |`,
    '',
  ];
  if (report.error_message) {
    lines.push(`**エラー詳細**: ${report.error_message}`, '');
  }
  if (changes.length > 0) {
    lines.push('### 設定変更内容', ...changes.map((c) => `- ${c}`), '');
  } else {
    lines.push('### 設定変更内容', '- 設定変更なし（再取得のみ実施）', '');
  }
  if (watchedLines.length > 0) {
    lines.push('### 注目候補', ...watchedLines, '');
  }
  return lines.join('\n');
}

async function appendStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  await fs.appendFile(summaryPath, `${markdown}\n`, 'utf-8');
}

async function main() {
  const municipality = (process.env.INPUT_MUNICIPALITY || '').trim();
  const resultsUrl = (process.env.INPUT_RESULTS_URL || '').trim();
  const addAlias = (process.env.INPUT_ADD_ALIAS || '').trim();
  const clearResultsUrl = String(process.env.INPUT_CLEAR_RESULTS_URL || '').toLowerCase() === 'true';

  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8'));
  let latest = {
    generated_at: new Date().toISOString(),
    mode: 'live',
    party: config.party,
    events: config.events,
    elections: [],
  };
  try {
    latest = JSON.parse(await fs.readFile(OUTPUT_PATH, 'utf-8'));
  } catch {
    // 初回は未存在
  }

  const targetCfg = findTargetElection(config, municipality);
  const prevReport = (latest.elections || []).find((e) => e.id === targetCfg.id) || null;

  const { patched, changes } = applyElectionPatch(targetCfg, {
    results_url: resultsUrl,
    add_aliases: addAlias,
    clear_results_url: clearResultsUrl,
  });

  console.log(`[rescue] 対象選挙: ${targetCfg.name} (${targetCfg.id})`);
  if (changes.length > 0) {
    for (const c of changes) console.log(`[rescue] 変更予定: ${c}`);
  } else {
    console.log('[rescue] 設定変更なし（強制再取得を実行）');
  }

  const report = await collectSingleElection(patched, prevReport, { force: true });

  if (report.status === 'error') {
    const md = buildStepSummaryMarkdown(targetCfg, changes, report, false);
    console.error(`[rescue] 取得テスト失敗のためファイルを更新しません: ${report.error_message || 'unknown error'}`);
    await appendStepSummary(md);
    process.exit(1);
  }

  if (changes.length > 0) {
    const idx = config.elections.findIndex((e) => e.id === targetCfg.id);
    config.elections[idx] = patched;
    await fs.writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
    console.log(`[rescue] config/elections.json を更新しました`);
  }

  const outList = Array.isArray(latest.elections) ? [...latest.elections] : [];
  const outIdx = outList.findIndex((e) => e.id === targetCfg.id);
  if (outIdx >= 0) {
    outList[outIdx] = report;
  } else {
    outList.push(report);
  }
  latest.generated_at = new Date().toISOString();
  latest.elections = outList;
  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, `${JSON.stringify(latest, null, 2)}\n`, 'utf-8');
  console.log(`[rescue] docs/data/latest.json を更新しました (status=${report.status})`);

  const md = buildStepSummaryMarkdown(targetCfg, changes, report, true);
  await appendStepSummary(md);
}

const normalizeExecPath = (p) =>
  process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const isMainModule =
  Boolean(process.argv[1]) &&
  normalizeExecPath(process.argv[1]) === normalizeExecPath(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error(`[rescue] エラー: ${err.message}`);
    process.exit(1);
  });
}
