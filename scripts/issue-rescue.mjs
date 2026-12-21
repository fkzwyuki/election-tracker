#!/usr/bin/env node
/**
 * GitHub Issue 起点のスマホ向けレスキュー診断＆PR作成支援スクリプト
 *
 * 環境変数:
 *   ISSUE_NUMBER          Issue番号
 *   ISSUE_TITLE           Issueタイトル
 *   ISSUE_BODY            Issue本文
 *   COMMENT_BODY          新規コメント本文（issue_comment 時）
 *   EVENT_NAME            "issues" | "issue_comment"
 *   OUT_DIR               出力先ディレクトリ（既定: /tmp/issue-rescue）
 *   ISSUE_RESCUE_DRY_RUN  "true" で config/elections.json を書き換えない
 *   GEMINI_API_KEY        (任意) 意図抽出に使用。未設定・失敗時はヒューリスティックにフォールバック
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectSingleElection,
  extractTables,
  discoverLatestPdfLink,
  extractElectionLinksForAi,
} from './collect.mjs';
import {
  validatePublicHttpUrl,
  findTargetElection,
  applyElectionPatch,
} from './rescue-url.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'elections.json');
const OUTPUT_PATH = path.join(ROOT_DIR, 'docs', 'data', 'latest.json');
const USER_AGENT = 'LocalElectionTracker/1.0 (+https://github.com/; issue-rescue-diagnostic)';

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
 * 日本語文章中から HTTP(S) URL を抽出し、末尾の句読点・閉じ括弧を除去する
 */
export function extractUrlsFromText(text) {
  const src = String(text || '');
  const matches =
    src.match(/https?:\/\/[^\s<>"'`\u3000。、．，「」『』（）【】〈〉《》]+/g) || [];
  const seen = new Set();
  const out = [];
  for (let url of matches) {
    // 末尾の日本語句読点・閉じ括弧・英語句読点を除去
    url = url.replace(/[。、．，）」』】〉》\]}>.,;:!?"']+$/g, '');
    // 開き括弧と数が合わない閉じ丸括弧だけ除去
    while (url.endsWith(')')) {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
      } else {
        break;
      }
    }
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * Gemini API を使わない（または失敗時の）決定的ヒューリスティック抽出
 */
export function parseIssueHeuristics(text, config) {
  const raw = String(text || '');
  const norm = normalizeKey(raw);
  const elections = Array.isArray(config?.elections) ? config.elections : [];

  // 対象選挙の特定（active: true を優先）
  const activePool = elections.filter((e) => e.active === true);
  const pickFromPool = (pool) => {
    const scored = [];
    for (const e of pool) {
      let score = 0;
      const id = normalizeKey(e.id);
      const muni = normalizeKey(e.municipality);
      const muniStem = stripAdminSuffix(e.municipality);
      const name = normalizeKey(e.name);
      if (id && norm.includes(id)) score += 100;
      if (name && norm.includes(name)) score += 50;
      if (muni && norm.includes(muni)) score += 30;
      else if (muniStem && muniStem.length >= 2 && norm.includes(muniStem)) score += 20;
      if (score > 0) scored.push({ election: e, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored[0]?.election || null;
  };

  const matched = pickFromPool(activePool) || pickFromPool(elections);
  const urls = extractUrlsFromText(raw);
  const clearRequested = /(?:クリア|リセット|自動探索に戻|url.?消)/i.test(raw);
  const isPortalUrl =
    urls.length > 0 && /(?:ポータル|入口|一覧ページ|特設ページ|portal)/i.test(raw);

  // 別名・通称名の抽出（例: 別名「ひちわ真理子」 / 表記ゆれ: 桜井 けんいち）
  const aliases = [];
  const aliasRegex = /(?:別名|通称|表記ゆれ|表記|alias)[は：:\s]*[「『"']([^」』"'\n]+)[」』"']/gi;
  let am;
  while ((am = aliasRegex.exec(raw)) !== null) {
    const val = am[1].trim();
    if (val) aliases.push(val);
  }
  if (aliases.length === 0) {
    const bareRegex = /(?:別名|通称|表記ゆれ|alias)[：:]\s*([^\n。、,]+)/gi;
    while ((am = bareRegex.exec(raw)) !== null) {
      const val = am[1].trim();
      if (val && !/^https?:\/\//i.test(val)) aliases.push(val);
    }
  }

  let action = 'diagnose';
  if (clearRequested) {
    action = 'clear_results_url';
  } else if (urls.length > 0 && isPortalUrl) {
    action = 'add_portal_url';
  } else if (urls.length > 0) {
    action = 'set_results_url';
  } else if (aliases.length > 0) {
    action = 'add_alias';
  }

  const summaryParts = [];
  if (matched) summaryParts.push(`対象: ${matched.municipality}`);
  if (clearRequested) summaryParts.push('results_url をクリア');
  else if (urls.length > 0) summaryParts.push(`${isPortalUrl ? 'portal_urls' : 'results_url'} を指定`);
  if (aliases.length > 0) summaryParts.push(`aliases 追加候補: ${aliases.join('、')}`);

  return {
    target_election_id: matched ? matched.id : null,
    action,
    results_url: !clearRequested && !isPortalUrl && urls[0] ? urls[0] : '',
    add_portal_url: isPortalUrl && urls[0] ? urls[0] : '',
    add_aliases: aliases,
    add_exclude_keywords: [],
    clear_results_url: clearRequested,
    summary: summaryParts.length > 0 ? summaryParts.join(' / ') : '診断のみ（URL・変更指定なし）',
  };
}

/**
 * Gemini API (gemini-3.5-flash-lite) による意図抽出
 */
async function extractIntentWithGemini(combinedText, config, apiKey) {
  const catalog = (config.elections || []).map((e) => ({
    id: e.id,
    active: Boolean(e.active),
    prefecture: e.prefecture,
    municipality: e.municipality,
    name: e.name,
    election_date: e.election_date,
    results_url: e.results_url || '',
    watch_candidates: (e.watch_candidates || []).map((w) => w.name),
  }));

  const prompt = [
    'あなたは地方選開票速報トラッカーのGitHub Issue解析アシスタントです。',
    '以下のIssue/コメント本文からユーザーの意図を抽出し、必ずJSONオブジェクトのみを返してください。',
    '',
    '候補となる選挙一覧（active: true を最優先）:',
    JSON.stringify(catalog, null, 2),
    '',
    '出力JSONスキーマ:',
    '{',
    '  "target_election_id": "一致する選挙のid、特定できない場合はnull",',
    '  "action": "set_results_url | add_portal_url | add_alias | add_exclude_keyword | clear_results_url | diagnose",',
    '  "results_url": "開票速報ページの直接URL（HTML/PDF）。なければ空文字",',
    '  "add_portal_url": "探索入口ポータルURLとして追加する場合のみURL。なければ空文字",',
    '  "add_aliases": ["注目候補に追加する別表記・通称名"],',
    '  "add_exclude_keywords": ["誤認防止のため除外するリンクキーワード"],',
    '  "clear_results_url": false,',
    '  "summary": "解釈した内容を日本語で簡潔に1行"',
    '}',
    '',
    '注意事項:',
    '- URL末尾の日本語句読点（。、）」）は絶対にURLに含めないでください。',
    '- URLが「速報ページ」「結果ページ」「PDF」なら results_url に入れ、一覧/特設ページなら add_portal_url に入れてください。',
    '- テキストに書かれていないURLは絶対に創作しないでください。',
    '',
    '--- Issue/コメント本文 ---',
    combinedText,
  ].join('\n');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0,
      },
    }),
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) {
    throw new Error(`Gemini HTTP ${res.status}`);
  }
  const data = await res.json();
  const rawText =
    data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  const jsonText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(jsonText);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Gemini JSON invalid');
  }
  return {
    target_election_id: typeof parsed.target_election_id === 'string' ? parsed.target_election_id : null,
    action: typeof parsed.action === 'string' ? parsed.action : 'diagnose',
    results_url: typeof parsed.results_url === 'string' ? parsed.results_url.trim() : '',
    add_portal_url: typeof parsed.add_portal_url === 'string' ? parsed.add_portal_url.trim() : '',
    add_aliases: Array.isArray(parsed.add_aliases) ? parsed.add_aliases.map(String) : [],
    add_exclude_keywords: Array.isArray(parsed.add_exclude_keywords)
      ? parsed.add_exclude_keywords.map(String)
      : [],
    clear_results_url: parsed.clear_results_url === true,
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
  };
}

/**
 * error / pre_count 時の軽量HTML診断
 */
async function runHtmlDiagnostic(targetUrl, electionCfg) {
  if (!targetUrl) {
    return { checkedUrl: null, note: '診断対象URLが設定されていません' };
  }
  let safeUrl;
  try {
    safeUrl = validatePublicHttpUrl(targetUrl);
  } catch (err) {
    return { checkedUrl: targetUrl, error: err.message };
  }
  try {
    const res = await fetch(safeUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(15000),
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok) {
      return { checkedUrl: safeUrl, httpStatus: res.status, contentType };
    }
    if (/pdf/i.test(contentType) || /\.pdf(?:$|\?)/i.test(safeUrl)) {
      return {
        checkedUrl: safeUrl,
        httpStatus: res.status,
        contentType,
        note: 'PDF直リンク応答を確認',
      };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const html = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    const tables = extractTables(html);
    const tableHeaders = tables
      .slice(0, 3)
      .map((t) => (t[0] || []).slice(0, 6).join(' / '))
      .filter(Boolean);
    const pdfMatch = discoverLatestPdfLink(
      html,
      res.url,
      electionCfg.pdf_link_keywords,
      electionCfg.name
    );
    const links = extractElectionLinksForAi(html, res.url).slice(0, 5);
    return {
      checkedUrl: res.url,
      httpStatus: res.status,
      contentType,
      tableCount: tables.length,
      tableHeaders,
      pdfCandidate: pdfMatch ? `${pdfMatch.text} (${pdfMatch.url})` : null,
      sampleLinks: links.map((l) => `${l.text || '(無題)'}: ${l.url}`),
    };
  } catch (err) {
    return { checkedUrl: safeUrl, error: err.message };
  }
}

/**
 * スマホで見やすい Markdown 診断レポートコメントを組み立てる
 */
export function formatDiagnosisComment(payload) {
  const {
    targetCfg,
    intent,
    intentSource,
    changes = [],
    report,
    diagnostic = null,
    prNote = null,
    errorNote = null,
  } = payload;

  const lines = [];
  if (errorNote) {
    lines.push('### ⚠️ レスキュー診断メモ', '', errorNote, '');
    return lines.join('\n');
  }

  const statusLabel = {
    final: '✅ 確定 (`final`)',
    counting: '🟡 開票中 (`counting`)',
    pre_count: '⏳ 開票前・待機 (`pre_count`)',
    error: '❌ 取得エラー (`error`)',
  };

  lines.push(
    `### 🤖 レスキュー診断結果: ${targetCfg.name}`,
    '',
    `- **解釈**（${intentSource}）: ${intent.summary || intent.action}`,
    `- **判定ステータス**: ${statusLabel[report.status] || report.status}`
  );

  if (report.progress_pct !== null && report.progress_pct !== undefined) {
    lines.push(`- **開票率**: ${report.progress_pct}%`);
  }
  if (report.official_updated_at) {
    lines.push(`- **公表時刻**: ${report.official_updated_at}`);
  }
  lines.push(`- **取得元URL**: ${report.source_url || '(なし)'}`);
  const countLabel =
    report.status === 'counting' || report.status === 'final'
      ? `${report.total_candidates ?? 0}名`
      : report.total_candidates
        ? `未取得（登録: ${report.total_candidates}名）`
        : '0名';
  lines.push(`- **候補者数**: ${countLabel}`);
  if (typeof report.counted_votes === 'number' && (report.status === 'counting' || report.status === 'final')) {
    lines.push(`- **開票済票数**: ${report.counted_votes.toLocaleString('en-US')}票`);
  }
  if (report.error_message) {
    lines.push(`- **エラー詳細**: ${report.error_message}`);
  }

  lines.push('', '#### 注目候補のテスト取得結果');
  const watched = report.watched_summaries || [];
  if (watched.length === 0) {
    lines.push('- 注目候補の登録なし');
  } else {
    for (const w of watched) {
      if (!w.found) {
        lines.push(`- **${w.name}**: 未検出`);
      } else {
        const votesStr =
          typeof w.votes === 'number' ? `${w.votes.toLocaleString('en-US')}票` : '不明';
        const official = w.official_name && w.official_name !== w.name ? `（表記: ${w.official_name}）` : '';
        const diff =
          typeof w.diff_from_cutoff === 'number' && w.cutoff_label
            ? ` / ${w.cutoff_label}: ${w.diff_from_cutoff >= 0 ? '+' : ''}${w.diff_from_cutoff.toLocaleString('en-US')}`
            : '';
        lines.push(`- **${w.name}**${official}: ${w.rank ?? '-'}位 / **${votesStr}**${diff}`);
      }
    }
  }

  if (changes.length > 0) {
    lines.push('', '#### 提案する設定変更 (`config/elections.json`)');
    for (const c of changes) {
      lines.push(`- ${c}`);
    }
  }

  if (diagnostic) {
    lines.push('', '#### 追加HTML診断');
    if (diagnostic.checkedUrl) lines.push(`- **確認URL**: ${diagnostic.checkedUrl}`);
    if (diagnostic.httpStatus !== undefined) lines.push(`- **HTTP**: ${diagnostic.httpStatus} (${diagnostic.contentType || 'unknown'})`);
    if (diagnostic.error) lines.push(`- **診断エラー**: ${diagnostic.error}`);
    if (diagnostic.note) lines.push(`- **メモ**: ${diagnostic.note}`);
    if (typeof diagnostic.tableCount === 'number') {
      lines.push(`- **HTML表の数**: ${diagnostic.tableCount}`);
      if (diagnostic.tableHeaders?.length) {
        lines.push(`  - 見出し例: ${diagnostic.tableHeaders.map((h) => `\`${h}\``).join(' / ')}`);
      }
    }
    if (diagnostic.pdfCandidate) {
      lines.push(`- **PDF候補**: ${diagnostic.pdfCandidate}`);
    }
    if (diagnostic.sampleLinks?.length) {
      lines.push('- **ページ内リンク候補**:');
      for (const sl of diagnostic.sampleLinks) lines.push(`  - ${sl}`);
    }
  }

  if (prNote) {
    lines.push('', prNote);
  } else if (changes.length === 0) {
    if (report.status === 'final' || report.status === 'counting') {
      lines.push(
        '',
        '> 現在の `config/elections.json` と同じ設定のまま正常に取得できています（PR作成は不要です）。別URLや別表記を追加したい場合は、このIssueにコメントで返信してください。'
      );
    } else {
      lines.push(
        '',
        '> 設定変更案は見つかりませんでした。速報URLが判明している場合は、このIssueにURLをコメントして返信してください。'
      );
    }
  } else if (report.status === 'error') {
    lines.push(
      '',
      '> テスト取得でエラーになったため、PRは作成していません。URLや別表記を確認のうえ、このIssueにコメントで修正内容を教えてください。'
    );
  }

  return `${lines.join('\n')}\n`;
}

async function writeResultFiles(outDir, result, commentMd, prBodyMd = null) {
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf-8');
  await fs.writeFile(path.join(outDir, 'comment.md'), commentMd, 'utf-8');
  if (prBodyMd !== null) {
    await fs.writeFile(path.join(outDir, 'pr-body.md'), prBodyMd, 'utf-8');
  }
}

async function main() {
  const issueNumber = (process.env.ISSUE_NUMBER || '').trim();
  const issueTitle = (process.env.ISSUE_TITLE || '').trim();
  const issueBody = (process.env.ISSUE_BODY || '').trim();
  const commentBody = (process.env.COMMENT_BODY || '').trim();
  const eventName = (process.env.EVENT_NAME || 'issues').trim();
  const outDir = (process.env.OUT_DIR || '/tmp/issue-rescue').trim();
  const dryRunOnly = String(process.env.ISSUE_RESCUE_DRY_RUN || '').toLowerCase() === 'true';

  const combinedText =
    eventName === 'issue_comment' && commentBody
      ? `[最新コメント]\n${commentBody}\n\n[元のIssueタイトル]\n${issueTitle}\n\n[元のIssue本文]\n${issueBody}`
      : `[Issueタイトル]\n${issueTitle}\n\n[Issue本文]\n${issueBody}`;

  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8'));
  let latest = { elections: [] };
  try {
    latest = JSON.parse(await fs.readFile(OUTPUT_PATH, 'utf-8'));
  } catch {
    // ignore missing latest.json
  }

  let intent;
  let intentSource = 'ルール抽出';
  if (process.env.GEMINI_API_KEY) {
    try {
      intent = await extractIntentWithGemini(combinedText, config, process.env.GEMINI_API_KEY);
      intentSource = 'Gemini意図抽出';
    } catch (err) {
      console.warn(`[issue-rescue] Gemini意図抽出に失敗したためフォールバック: ${err.message}`);
      intent = parseIssueHeuristics(combinedText, config);
    }
  } else {
    intent = parseIssueHeuristics(combinedText, config);
  }

  let targetCfg = null;
  if (intent.target_election_id) {
    targetCfg = (config.elections || []).find((e) => e.id === intent.target_election_id) || null;
  }
  if (!targetCfg) {
    const fallback = parseIssueHeuristics(combinedText, config);
    if (fallback.target_election_id) {
      targetCfg = (config.elections || []).find((e) => e.id === fallback.target_election_id) || null;
    } else {
      try {
        targetCfg = findTargetElection(config, issueTitle || commentBody);
      } catch {
        targetCfg = null;
      }
    }
  }

  if (!targetCfg) {
    const activeList = (config.elections || [])
      .filter((e) => e.active === true)
      .map((e) => `- \`${e.id}\`: ${e.municipality}（${e.name}）`);
    const commentMd = formatDiagnosisComment({
      errorNote: [
        '対象となる選挙を特定できませんでした。自治体名や選挙名を含めて、このIssueにコメントで返信してください。',
        '',
        '**現在 `active: true` の選挙**:',
        ...(activeList.length > 0 ? activeList : ['- （なし）']),
        '',
        '**コメント例**:',
        '`八千代市の速報URLは https://www.city.yachiyo.lg.jp/soshiki/53/90028.html です`',
      ].join('\n'),
    });
    await writeResultFiles(outDir, { shouldCreatePr: false, reason: 'target_not_found' }, commentMd);
    console.log('[issue-rescue] 対象選挙が特定できませんでした');
    return;
  }

  let patched;
  let changes;
  try {
    const applied = applyElectionPatch(targetCfg, {
      results_url: intent.results_url,
      add_portal_url: intent.add_portal_url,
      add_aliases: intent.add_aliases,
      add_exclude_keywords: intent.add_exclude_keywords,
      clear_results_url: intent.clear_results_url,
    });
    patched = applied.patched;
    changes = applied.changes;
  } catch (err) {
    const commentMd = formatDiagnosisComment({
      errorNote: `指定されたURLの検証に失敗しました: ${err.message}\n\n正しい公開 ` + '`http://` または `https://`' + ' のURLを指定してください。',
    });
    await writeResultFiles(outDir, { shouldCreatePr: false, reason: 'invalid_url' }, commentMd);
    console.warn(`[issue-rescue] URL検証エラー: ${err.message}`);
    return;
  }

  const prevReport = (latest.elections || []).find((e) => e.id === targetCfg.id) || null;
  console.log(`[issue-rescue] ライブテスト実行: ${targetCfg.name} (${targetCfg.id})`);
  const report = await collectSingleElection(patched, prevReport, { force: true });

  let diagnostic = null;
  if (report.status === 'error' || report.status === 'pre_count') {
    diagnostic = await runHtmlDiagnostic(
      patched.results_url || report.source_url || patched.portal_url,
      patched
    );
  }

  const shouldCreatePr = changes.length > 0 && report.status !== 'error';
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const safeIssueNo = issueNumber || 'manual';
  const branchName = `rescue/issue-${safeIssueNo}-${ts}`;
  const prTitle = `fix: ${targetCfg.municipality} 開票速報設定の補正 (Issue #${safeIssueNo})`;

  const commentMd = formatDiagnosisComment({
    targetCfg,
    intent,
    intentSource,
    changes,
    report,
    diagnostic,
  });

  if (shouldCreatePr) {
    const prBodyMd = [
      `Issue #${safeIssueNo} からのスマホレスキュー自動診断で、ライブテストが正常に通過しました。`,
      '',
      commentMd,
      '---',
      '問題なければこの PR を **Merge pull request** してください。マージすると `Update Election Results` が自動実行され、公開サイトに反映されます。',
    ].join('\n');

    if (!dryRunOnly) {
      const idx = config.elections.findIndex((e) => e.id === targetCfg.id);
      config.elections[idx] = patched;
      await fs.writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
      console.log('[issue-rescue] config/elections.json を更新しました（PR用）');
    } else {
      console.log('[issue-rescue] DRY RUN のため config/elections.json は変更していません');
    }

    await writeResultFiles(
      outDir,
      {
        shouldCreatePr: true,
        branchName,
        prTitle,
        electionId: targetCfg.id,
        status: report.status,
        changes,
      },
      commentMd,
      prBodyMd
    );
  } else {
    await writeResultFiles(
      outDir,
      {
        shouldCreatePr: false,
        electionId: targetCfg.id,
        status: report.status,
        changes,
      },
      commentMd
    );
  }

  console.log(`[issue-rescue] 完了: shouldCreatePr=${shouldCreatePr} status=${report.status}`);
}

const normalizeExecPath = (p) =>
  process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const isMainModule =
  Boolean(process.argv[1]) &&
  normalizeExecPath(process.argv[1]) === normalizeExecPath(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error(`[issue-rescue] 致命的エラー: ${err.message}`);
    process.exit(1);
  });
}
