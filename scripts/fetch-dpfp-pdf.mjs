#!/usr/bin/env node
/**
 * 国民民主党の地方自治体議員選挙ページ (https://new-kokumin.jp/election-local) から
 * 最新の公認・推薦予定候補者一覧PDFのURLを検出し、必要に応じてダウンロードするスクリプト
 *
 * 使い方:
 *   node scripts/fetch-dpfp-pdf.mjs --url-only
 *   node scripts/fetch-dpfp-pdf.mjs --out path/to/dpfp_latest.pdf
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const SOURCE_PAGE_URL = 'https://new-kokumin.jp/election-local';
const USER_AGENT =
  'LocalElectionTracker/1.0 (+https://github.com/; polite weekly check)';

function stripTags(html) {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function findBestCandidatePdfUrl(html, baseUrl) {
  const linkRegex = /<a\s+[^>]*href=["']([^"']+\.pdf(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const candidates = [];
  let m;
  let order = 0;

  while ((m = linkRegex.exec(html)) !== null) {
    order += 1;
    const href = m[1].trim();
    const text = stripTags(m[2]);

    let score = 0;
    if (/公認|推薦/.test(text)) score += 4;
    if (/予定候補|候補者|一覧/.test(text)) score += 3;
    if (/地方自治体|議員選挙/.test(text)) score += 2;
    if (/wp-content\/uploads\//i.test(href)) score += 2;
    // 規約や公募案内など別用途のPDFを下げる
    if (/公募|ガイドライン|規約|申込/.test(text)) score -= 5;

    try {
      const resolved = new URL(href, baseUrl).toString();
      candidates.push({ url: resolved, text, score, order });
    } catch {
      // ignore invalid URL
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || a.order - b.order);
  return candidates[0];
}

function parseArgs(argv) {
  const opts = { urlOnly: false, outPath: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url-only') {
      opts.urlOnly = true;
    } else if (argv[i] === '--out' && i + 1 < argv.length) {
      opts.outPath = argv[++i];
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const pageRes = await fetch(SOURCE_PAGE_URL, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(20000),
  });
  if (!pageRes.ok) {
    throw new Error(`一覧ページ取得失敗: HTTP ${pageRes.status} (${SOURCE_PAGE_URL})`);
  }

  const html = await pageRes.text();
  const best = findBestCandidatePdfUrl(html, pageRes.url);
  if (!best) {
    throw new Error(`PDFリンクが見つかりませんでした (${pageRes.url})`);
  }

  if (opts.urlOnly || !opts.outPath) {
    console.log(best.url);
    return;
  }

  const pdfRes = await fetch(best.url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(30000),
  });
  if (!pdfRes.ok) {
    throw new Error(`PDFダウンロード失敗: HTTP ${pdfRes.status} (${best.url})`);
  }

  const buf = Buffer.from(await pdfRes.arrayBuffer());
  const outAbs = path.resolve(opts.outPath);
  await fs.mkdir(path.dirname(outAbs), { recursive: true });
  await fs.writeFile(outAbs, buf);

  console.log(`PDF URL: ${best.url}`);
  console.log(`Link Text: ${best.text || '(none)'}`);
  console.log(`Saved: ${outAbs} (${buf.length} bytes)`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
