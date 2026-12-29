#!/usr/bin/env node
/**
 * 地方選 開票速報 収集・解析スクリプト（Node.js 20+ 標準モジュールのみ・LLMコスト0円）
 *
 * 使い方:
 *   node scripts/collect.mjs              # config/elections.json の active な選挙を取得して docs/data/latest.json を更新
 *   node scripts/collect.mjs --all        # active=false の選挙も含めて取得を試行
 *   node scripts/collect.mjs --demo       # オフライン動作確認用のデモデータ（松戸11/15・鳥取11/22）を生成
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'elections.json');
const OUTPUT_PATH = path.join(ROOT_DIR, 'docs', 'data', 'latest.json');

const USER_AGENT =
  'LocalElectionTracker/1.0 (+https://github.com/; polite polling)';

// ---------------------------------------------------------------------------
// テキスト正規化・数値パースユーティリティ
// ---------------------------------------------------------------------------

function normalizeText(str) {
  if (!str) return '';
  return str
    .replace(/\u3000/g, ' ')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/％/g, '%')
    .replace(/．/g, '.')
    .replace(/，/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactName(str) {
  return normalizeText(str).replace(/\s+/g, '').toLowerCase();
}

function parseNumber(str) {
  if (typeof str === 'number') return str;
  if (!str) return null;
  const cleaned = normalizeText(String(str)).replace(/,/g, '');
  // 小数票（按分票）にも対応: 例 1234.567
  const match = cleaned.match(/([0-9]+(?:\.[0-9]+)?)/);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) ? val : null;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripTags(html) {
  return normalizeText(
    decodeHtmlEntities(
      html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
    )
  );
}

// ---------------------------------------------------------------------------
// HTTP取得（Shift_JIS / EUC-JP / UTF-8 自動判定）
// ---------------------------------------------------------------------------

async function fetchWithRetry(
  url,
  { headers = {}, timeoutMs = 20000, maxRetries = 1, backoffMs = 1500, fetchImpl = fetch } = {}
) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return res;
      if (attempt < maxRetries && (res.status >= 500 || res.status === 429)) {
        await sleep(backoffMs);
        continue;
      }
      throw new Error(`HTTP ${res.status} ${res.statusText} (${url})`);
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && !/^HTTP [1-4]\d\d\b/.test(err?.message || '')) {
        await sleep(backoffMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error(`Fetch failed (${url})`);
}

async function fetchHtml(url, encodingHint = 'auto') {
  const res = await fetchWithRetry(url, {
    headers: { 'User-Agent': USER_AGENT },
    timeoutMs: 20000,
    maxRetries: 1,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const hash = crypto.createHash('sha256').update(buf).digest('hex');

  let encoding = encodingHint;
  if (!encoding || encoding === 'auto') {
    const contentType = res.headers.get('content-type') || '';
    const ctMatch = contentType.match(/charset=([^\s;]+)/i);
    if (ctMatch) {
      encoding = ctMatch[1].toLowerCase();
    } else {
      const headAscii = buf.subarray(0, 2048).toString('latin1');
      const metaMatch = headAscii.match(/charset=["']?([a-zA-Z0-9_-]+)/i);
      encoding = metaMatch ? metaMatch[1].toLowerCase() : 'utf-8';
    }
  }

  if (encoding.includes('shift') || encoding.includes('sjis') || encoding === 'ms932') {
    encoding = 'shift_jis';
  } else if (encoding.includes('euc')) {
    encoding = 'euc-jp';
  } else {
    encoding = 'utf-8';
  }

  const html = new TextDecoder(encoding, { fatal: false }).decode(buf);
  return { html, hash, finalUrl: res.url };
}

// ---------------------------------------------------------------------------
// 入口ページから最新の速報URLを自動探索
// ---------------------------------------------------------------------------

function isPdfUrl(url) {
  return /\.pdf(?:$|\?)/i.test(String(url || '').trim());
}

function isUnsupportedDocUrl(url) {
  return /\.(?:xlsx?|xlsm|docx?|pptx?|csv|zip|lzh)(?:$|\?)/i.test(String(url || '').trim());
}

function scoreElectionDateMatch(text, href, electionDate) {
  if (!electionDate) return 0;
  const dm = String(electionDate).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!dm) return 0;
  const year = Number(dm[1]);
  const month = Number(dm[2]);
  const day = Number(dm[3]);
  const reiwa = year - 2018;
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');

  const normText = normalizeText(text);
  const hrefStr = String(href || '');
  const exactRe = new RegExp(
    `令和${reiwa}年${month}月${day}日|R${reiwa}[./-]0?${month}[./-]0?${day}|${year}年0?${month}月0?${day}日|${year}[/-]0?${month}[/-]0?${day}`,
    'i'
  );
  if (exactRe.test(normText) || hrefStr.includes(`${year}${mm}${dd}`)) {
    return 8;
  }

  const hasTargetYear =
    normText.includes(`令和${reiwa}年`) ||
    normText.includes(`${year}年`) ||
    new RegExp(`\\bR${reiwa}(?:年|[^0-9]|$)`).test(normText) ||
    hrefStr.includes(String(year));
  const hasTargetMonthDay = new RegExp(`(?<!\\d)0?${month}月0?${day}日`).test(normText);
  if (hasTargetYear && hasTargetMonthDay) return 8;
  if (hasTargetMonthDay) return 4;
  if (hasTargetYear) return 3;

  const reiwaMatches = [...normText.matchAll(/令和(\d+)年/g)];
  if (reiwaMatches.some((m) => Number(m[1]) !== reiwa)) return -6;
  const yearMatches = [...normText.matchAll(/(20\d{2})年/g)];
  if (yearMatches.some((m) => Number(m[1]) !== year)) return -6;

  return 0;
}

function discoverResultLink(
  html,
  baseUrl,
  keywords = ['開票', '速報', '結果'],
  excludeKeywords = [],
  options = {}
) {
  const { electionName = '', electionDate = '' } = options || {};
  const linkRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const candidates = [];
  let m;
  while ((m = linkRegex.exec(html)) !== null) {
    const href = m[1].trim();
    const text = stripTags(m[2]);
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    if (isUnsupportedDocUrl(href)) continue;
    if (/(?:エクセル|excel|ワード|word|csv)/i.test(text) && !/pdf/i.test(text)) continue;
    if (text.includes('過去')) continue;
    if (excludeKeywords.some((kw) => kw && text.includes(kw))) continue;
    if (
      /評価結果|プロポーザル|審査結果|入札結果|選定結果|採用試験|検定結果|調査結果/.test(text) &&
      !/選挙|開票/.test(text)
    ) {
      continue;
    }
    if (/有効[・･]?無効|党派別|投票者数|投票内訳|見え消し/.test(text) && !/候補者別/.test(text)) {
      continue;
    }
    if (/開票について/.test(text) && !/速報|結果|状況/.test(text)) {
      continue;
    }
    if (/投票速報|投票結果|投票状況|投票日|期日前|選挙公報|立候補|説明会|結果の推移|関係する書類/.test(text) && !/開票/.test(text)) {
      continue;
    }

    let score = 0;
    for (const kw of keywords) {
      if (text.includes(kw)) score += 3;
      if (href.toLowerCase().includes(kw.toLowerCase())) score += 1;
    }
    if (text.includes('開票速報') || text.includes('開票結果')) score += 5;
    else if (text.includes('開票状況')) score += 2;
    if (text.includes('候補者別')) score += 3;

    const timeKey = extractTimeSortKey(text);
    if (text.includes('開票') && timeKey > 0) score += 6;
    if (/(?:投票[・･]?開票|投開票)/.test(text) && timeKey === 0) score -= 1;
    if (href.toLowerCase().endsWith('.pdf')) score -= 1; // HTML表を優先

    score += scoreElectionDateMatch(text, href, electionDate);
    if (electionName) {
      const kindScore = scoreElectionKindMatch(electionName, text);
      if (kindScore !== 0) score += kindScore * 3;
    }

    if (score > 0) {
      try {
        const resolved = new URL(href, baseUrl).toString();
        candidates.push({ url: resolved, text, score, timeKey });
      } catch {
        // ignore invalid URL
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score || b.timeKey - a.timeKey);
  return candidates[0] || null;
}

// ---------------------------------------------------------------------------
// ページ内の最新「開票速報」PDFリンクを探索（時刻・最終を優先判定）
// ---------------------------------------------------------------------------

function extractTimeSortKey(text) {
  const norm = normalizeText(text);
  if (/最終|確定/.test(norm)) return 99999;
  const m = norm.match(/([0-9]{1,2})\s*(?:時|:)\s*([0-9]{1,2})?/);
  if (!m) return 0;
  let hour = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  // 深夜 0:00〜5:59 は 24:00〜29:59 として扱い 23:45 より後に並べる
  if (hour < 6) hour += 24;
  return hour * 60 + min;
}

const DEFAULT_PDF_KEYWORDS = ['開票速報', '開票結果', '開票状況', '確定速報'];

function isPdfLinkAnchor(rawHref, text) {
  const decodedHref = decodeHtmlEntities(String(rawHref || '')).trim();
  if (isPdfUrl(decodedHref)) return true;
  if (
    /(?:pdf|ＰＤＦ)/i.test(String(text || '')) &&
    /(?:UploadFileOutput|download|file|attach|getfile|\.ashx|\.php|\.aspx|\?)/i.test(decodedHref)
  ) {
    return true;
  }
  return false;
}

function detectElectionKinds(str) {
  const text = String(str || '');
  const kinds = new Set();
  if (/補欠/.test(text)) kinds.add('byelection');
  if (/知事/.test(text)) kinds.add('governor');
  if (/(?:都|道|府|県)議/.test(text)) kinds.add('pref_assembly');
  if (/(?:市長|町長|村長|区長)/.test(text)) kinds.add('mayor');
  if (/(?:市議|町議|村議|区議)/.test(text) && !/補欠/.test(text)) kinds.add('council');
  return kinds;
}

function scoreElectionKindMatch(electionName, anchorText, fallbackContext = '') {
  if (!electionName) return 0;
  const targetKinds = detectElectionKinds(electionName);
  if (targetKinds.size === 0) return 0;

  let linkKinds = detectElectionKinds(anchorText);
  if (linkKinds.size === 0 && fallbackContext) {
    linkKinds = detectElectionKinds(fallbackContext);
  }
  if (linkKinds.size === 0) return 0;

  for (const k of targetKinds) {
    if (linkKinds.has(k)) return 2;
  }
  return -2;
}

function discoverLatestPdfLink(html, baseUrl, keywords = DEFAULT_PDF_KEYWORDS, electionName = '') {
  const headings = [...html.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)].map((hm) => ({
    index: hm.index,
    text: stripTags(hm[1]),
  }));
  const genericTimeKws = new Set(['現在', '確定', '最終']);

  const linkRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const hits = [];
  let m;
  let order = 0;
  while ((m = linkRegex.exec(html)) !== null) {
    order += 1;
    const rawHref = m[1].trim();
    const text = stripTags(m[2]);
    if (!isPdfLinkAnchor(rawHref, text)) continue;
    const href = decodeHtmlEntities(rawHref).trim();

    let nearestHeading = '';
    for (let i = headings.length - 1; i >= 0; i--) {
      if (headings[i].index < m.index) {
        nearestHeading = headings[i].text;
        break;
      }
    }
    if (/投票者数|投票状況|投票速報|期日前|立候補|公報/.test(nearestHeading) && !/開票/.test(nearestHeading) && !/開票/.test(text)) {
      continue;
    }

    // 投票速報のみ・公報・立候補届出一覧などは除外
    if (/投票速報|選挙公報|立候補|宣誓書|閉鎖時刻|事務所/.test(text) && !/開票/.test(text)) {
      continue;
    }
    if (/有効[・･]?無効|党派別|投票者数|投票内訳/.test(text) && !/候補者別/.test(text)) {
      continue;
    }

    const headingIsKaihyo = /開票/.test(nearestHeading);
    const matchTarget = headingIsKaihyo ? `${nearestHeading} ${text}` : text;
    const matched = keywords.some(
      (kw) =>
        (!genericTimeKws.has(kw) || headingIsKaihyo || /開票/.test(text)) &&
        (matchTarget.includes(kw) || href.toLowerCase().includes(kw.toLowerCase()))
    );
    if (!matched) continue;

    // 同一ブロック直前のテキスト（例: 茨城県選管の <p><a ...xlsx>22時00分現在...</a>、<a ...pdf>候補者別得票数...</a></p>）から時刻・確定を補完
    const rawSlice = html.slice(Math.max(0, m.index - 240), m.index);
    const blockStartMatches = [...rawSlice.matchAll(/<(?:p|li|tr|div|h[1-6]|br)\b[^>]*>/gi)];
    const lastBlock = blockStartMatches.length > 0 ? blockStartMatches[blockStartMatches.length - 1] : null;
    const blockSlice = lastBlock ? rawSlice.slice(lastBlock.index) : rawSlice;
    const contextText = stripTags(blockSlice);
    const timeKey = extractTimeSortKey(`${contextText} ${text}`);
    const contextTimeMatch = normalizeText(contextText).match(
      /(最終|確定|結了|[0-9]{1,2}\s*(?:時|:)\s*[0-9]{1,2}分?(?:\s*(?:現在|確定|結了))?)/
    );
    const displayText =
      extractTimeSortKey(text) === 0 && contextTimeMatch ? `${contextTimeMatch[1]} ${text}` : text;

    const headingIsFinal =
      /(?:開票結果|確定|最終|結了)/.test(nearestHeading) && !/開票状況|中間/.test(nearestHeading);
    const linkIsFinal = /(?:確定|最終|結了|開票結果)/.test(`${contextText} ${text}`);
    const finalRank = headingIsFinal || linkIsFinal ? 1 : 0;
    const electionMatch = scoreElectionKindMatch(electionName, text, `${nearestHeading} ${contextText}`);

    try {
      const resolved = new URL(href, baseUrl).toString();
      hits.push({
        url: resolved,
        text: displayText,
        timeKey,
        finalRank,
        electionMatch,
        order,
      });
    } catch {
      // ignore invalid URL
    }
  }
  if (hits.length === 0) return null;
  const nonMismatched = hits.filter((h) => h.electionMatch >= 0);
  const pool = nonMismatched.length > 0 ? nonMismatched : hits;
  pool.sort(
    (a, b) =>
      b.electionMatch - a.electionMatch ||
      b.finalRank - a.finalRank ||
      b.timeKey - a.timeKey ||
      b.order - a.order
  );
  return pool[0];
}

// ---------------------------------------------------------------------------
// PDF取得 ＋ Gemini API（無料枠）による構造化JSON抽出（ハッシュ変更時のみ呼出）
// ---------------------------------------------------------------------------

async function fetchBinary(url) {
  const res = await fetchWithRetry(url, {
    headers: { 'User-Agent': USER_AGENT },
    timeoutMs: 30000,
    maxRetries: 1,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  return { buf, hash, finalUrl: res.url, contentType: res.headers.get('content-type') || '' };
}

async function discoverAvailableFlashModels(apiKey) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
    { signal: AbortSignal.timeout(15000) }
  );
  if (!res.ok) return [];
  const data = await res.json();
  const candidates = (data.models || [])
    .filter(
      (m) =>
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes('generateContent') &&
        /gemini.*flash/i.test(m.name || '') &&
        !/image|tts|audio|live|thinking-exp/i.test(m.name || '')
    )
    .map((m) => m.name.replace(/^models\//, ''));

  // バージョン番号が大きい最新Flashを優先（liteより通常版を優先）
  candidates.sort((a, b) => {
    const aLite = /lite/i.test(a) ? 1 : 0;
    const bLite = /lite/i.test(b) ? 1 : 0;
    if (aLite !== bLite) return aLite - bLite;
    return b.localeCompare(a, undefined, { numeric: true });
  });
  return candidates;
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildExtractionPrompt(sourceKindLabel, electionCfg, extraNotes = []) {
  const promptLines = [
    `これは日本の地方選挙（${electionCfg.name}）の開票速報${sourceKindLabel}です。`,
    '以下のJSON形式のみを厳密に出力してください（マークダウンや説明文は不要）。',
    '{',
    '  "official_updated_at": "記載の時刻や確定表記（例: 22時15分現在、22時36分確定、最終など。不明ならnull）",',
    '  "progress_pct": 開票率の数値（%記号なし、例: 25.77。最終/確定なら100。不明ならnull）,',
    '  "total_votes_cast": 投票者総数または投票総数の整数（不明ならnull）,',
    '  "remaining_votes": 残票数の整数（記載があれば。なければnull）,',
    '  "is_final": 最終確定報であれば true、途中速報であれば false,',
    '  "candidates": [',
    '    { "name": "候補者氏名", "votes": 得票数(数値) }',
    '  ]',
    '}',
    '注意点:',
    '- 取り消し線が引かれている行、または「辞退」「死亡」「立候補取消」「失格」等の注記がある候補者は candidates に含めないでください。',
    '- 合計・無効票・按分切捨票・得票順・届出番号・得票率(%)などの列や集計行を誤って得票数にしないでください。',
    '- 得票数はカンマなしの数値（按分小数がある場合は小数）にしてください。',
  ];
  if (electionCfg.district_hint) {
    promptLines.push(
      `- 複数の選挙区や市町村別内訳が含まれている場合は、必ず「${electionCfg.district_hint}」選挙区の「選挙区計」行の候補者・得票数・開票率のみを抽出してください（他選挙区の候補者や、市町村別の内訳行は含めないでください）。`
    );
    promptLines.push(
      `- 「${electionCfg.district_hint}」選挙区の開票率が100%または「*」「確定」表記となっている場合は、他選挙区が途中でも progress_pct を 100、is_final を true にしてください。`
    );
  }
  for (const note of extraNotes) {
    if (note) promptLines.push(note);
  }
  return promptLines.join('\n');
}

async function callGeminiJson(parts, electionCfg = {}, tier = 'fast') {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY が未設定です（GitHub Secretsに設定してください）');
  }

  const isStrong = tier === 'strong';
  const timeoutMs = isStrong ? 45000 : 30000;

  function buildBody(withThinkingBudgetZero) {
    const generationConfig = {
      temperature: 0,
      responseMimeType: 'application/json',
    };
    if (withThinkingBudgetZero) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    return {
      contents: [{ parts }],
      generationConfig,
    };
  }

  async function callModel(targetModel, withThinkingBudgetZero = true) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildBody(withThinkingBudgetZero)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  const initialModels = isStrong
    ? ['gemini-3.8-flash', 'gemini-4-helium', 'gemini-pro-latest']
    : [
        process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
        'gemini-3.5-flash',
        'gemini-flash-latest',
      ];
  const tried = new Set();
  const queue = [...new Set(initialModels)];
  let discoveredLoaded = false;
  let lastError = '';
  let res = null;
  let usedModel = '';

  while (queue.length > 0 && tried.size < 4) {
    const model = queue.shift();
    if (!model || tried.has(model)) continue;
    tried.add(model);

    // flash-lite 系は thinkingConfig 非対応のモデルが多いため最初から外して高速化
    const useThinkingZero = !/lite/i.test(model);

    try {
      let attempt = await callModel(model, useThinkingZero);

      if (attempt.status === 400 && useThinkingZero) {
        const errBody = await attempt.text();
        if (/thinking/i.test(errBody)) {
          console.log(`[${electionCfg.id}] ${model} は thinkingBudget 非対応のため通常モードで再試行`);
          attempt = await callModel(model, false);
        } else {
          lastError = `Gemini API HTTP 400 (${model}): ${errBody.slice(0, 200)}`;
          continue;
        }
      }

      if (attempt.ok) {
        res = attempt;
        usedModel = model;
        break;
      }

      const errText = await attempt.text();
      lastError = `Gemini API HTTP ${attempt.status} (${model}): ${errText.slice(0, 200)}`;
      console.log(`[${electionCfg.id}] ${model} 失敗 (HTTP ${attempt.status}) -> 別モデルへフォールバック`);

      if ((attempt.status === 404 || attempt.status === 503 || attempt.status === 429) && !discoveredLoaded) {
        discoveredLoaded = true;
        const discovered = await discoverAvailableFlashModels(apiKey);
        for (const d of discovered) {
          if (!tried.has(d) && !queue.includes(d)) queue.push(d);
        }
      }
      await sleep(1500);
    } catch (e) {
      lastError = `Gemini API error (${model}): ${e.message}`;
      console.log(`[${electionCfg.id}] ${model} 通信エラー (${e.message}) -> 別モデルへフォールバック`);
      await sleep(1000);
    }
  }

  if (!res) {
    throw new Error(lastError || `Gemini API (${tier}) のすべてのフォールバックモデルで失敗しました`);
  }
  console.log(`[${electionCfg.id}] Gemini モデル使用 (${tier}): ${usedModel}`);

  const json = await res.json();
  const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!rawText) {
    throw new Error('Gemini API から空のレスポンスが返りました');
  }

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  return { parsed: JSON.parse(cleaned), model: usedModel };
}

async function callGeminiStructuredExtraction(parts, electionCfg, tier = 'fast') {
  const { parsed } = await callGeminiJson(parts, electionCfg, tier);
  const candidates = (parsed.candidates || [])
    .map((c) => ({
      name: normalizeText(c.name),
      votes: parseNumber(c.votes),
    }))
    .filter((c) => c.name && c.votes !== null);

  return {
    candidates,
    progressPct: parsed.progress_pct !== undefined && parsed.progress_pct !== null ? Number(parsed.progress_pct) : null,
    totalVotesCast: parsed.total_votes_cast !== undefined && parsed.total_votes_cast !== null ? parseNumber(parsed.total_votes_cast) : null,
    officialRemainingVotes: parsed.remaining_votes !== undefined && parsed.remaining_votes !== null ? parseNumber(parsed.remaining_votes) : null,
    officialUpdatedAt: parsed.official_updated_at || null,
    isFinal: Boolean(parsed.is_final),
  };
}

async function parsePdfWithGemini(pdfBuf, electionCfg, tier = 'fast') {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('画像PDFを検出しましたが GEMINI_API_KEY が未設定です（GitHub Secretsに設定してください）');
  }
  const prompt = buildExtractionPrompt('PDF', electionCfg);
  const parts = [
    {
      inline_data: {
        mime_type: 'application/pdf',
        data: pdfBuf.toString('base64'),
      },
    },
    { text: prompt },
  ];
  return callGeminiStructuredExtraction(parts, electionCfg, tier);
}

// ---------------------------------------------------------------------------
// 方向性A: AIリンク選択（同一ドメイン・実リンク一致検証・最大2ホップ用）
// ---------------------------------------------------------------------------

function extractElectionLinksForAi(html, baseUrl, options = {}) {
  const { pdfOnly = false, maxLinks = 80 } = options;
  let baseHost = '';
  try {
    baseHost = new URL(baseUrl).host;
  } catch {
    return [];
  }

  const linkRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = linkRegex.exec(html)) !== null) {
    const rawHref = m[1].trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) continue;
    const href = decodeHtmlEntities(rawHref).trim();
    if (isUnsupportedDocUrl(href)) continue;
    const text = stripTags(m[2]);
    if (!text) continue;
    let abs = '';
    try {
      const u = new URL(href, baseUrl);
      if (u.host !== baseHost) continue;
      abs = u.toString();
    } catch {
      continue;
    }
    if (pdfOnly) {
      if (!isPdfLinkAnchor(rawHref, text)) continue;
    } else if (!/開票|速報|結果|選挙|知事|市長|町長|村長|市議|町議|村議|確定|現在|pdf/i.test(`${text} ${href}`)) {
      continue;
    }
    const key = `${abs}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text: text.slice(0, 120), url: abs });
    if (out.length >= maxLinks) break;
  }
  return out;
}

async function discoverResultLinkWithAi(html, baseUrl, electionCfg) {
  if (!process.env.GEMINI_API_KEY) return null;
  const links = extractElectionLinksForAi(html, baseUrl, { pdfOnly: false, maxLinks: 80 });
  if (links.length === 0) return null;

  const prompt = [
    `対象選挙: ${electionCfg.election_date} 執行「${electionCfg.name}」（${electionCfg.prefecture || ''}${electionCfg.municipality || ''}）`,
    `以下は自治体公式HP（${baseUrl}）内の選挙関連リンク一覧です。`,
    '今回の開票速報・開票結果・投開票状況ページ、開票結果PDF、または今回選挙の特設ハブページへ進むための最優先リンクを1件だけ選んでください。',
    'ルール:',
    '- 期日前投票・投票状況のみ・選挙公報・立候補者一覧・過去の選挙・「開票について（日時と会場の案内のみ）」・選挙以外の結果（評価結果・プロポーザル・入札結果等）は除外してください。',
    '- 該当リンクがなければ selected_url を null、link_type を "none" にしてください。',
    '- selected_url は必ず下記一覧のURLをそのまま完全一致で返してください。',
    'JSON形式のみ: {"selected_url": string|null, "link_type": "result_page"|"result_pdf"|"hub_page"|"none", "reason": string}',
    '',
    ...links.map((l, i) => `${i + 1}. ${l.text} -> ${l.url}`),
  ].join('\n');

  try {
    const { parsed } = await callGeminiJson([{ text: prompt }], electionCfg, 'fast');
    const selectedUrl = typeof parsed?.selected_url === 'string' ? parsed.selected_url.trim() : null;
    const reason = String(parsed?.reason || '').trim();
    const linkType = String(parsed?.link_type || 'none');
    if (!selectedUrl) {
      console.log(`[${electionCfg.id}] AIリンク選択 (${baseUrl}): 該当なし (${reason})`);
      return null;
    }
    const matched = links.find((l) => l.url === selectedUrl);
    if (!matched) {
      console.warn(`[${electionCfg.id}] AIリンク選択を破棄（実リンクリスト不一致）: ${selectedUrl}`);
      return null;
    }
    console.log(`[${electionCfg.id}] AIリンク選択 (${linkType}): ${matched.text} -> ${matched.url} [理由: ${reason}]`);
    return { url: matched.url, text: matched.text, linkType, reason };
  } catch (e) {
    console.warn(`[${electionCfg.id}] AIリンク選択失敗 (${baseUrl}): ${e.message}`);
    return null;
  }
}

async function discoverPdfLinkWithAi(html, baseUrl, electionCfg) {
  if (!process.env.GEMINI_API_KEY) return null;
  const links = extractElectionLinksForAi(html, baseUrl, { pdfOnly: true, maxLinks: 60 });
  if (links.length === 0) return null;

  const prompt = [
    `対象選挙: ${electionCfg.election_date} 執行「${electionCfg.name}」（${electionCfg.prefecture || ''}${electionCfg.municipality || ''}）`,
    `以下は公式ページ（${baseUrl}）内のPDFリンク一覧です。`,
    '候補者別の最新「開票速報・開票結果PDF」（確定版・最新時刻・得票順を優先）を1件だけ選んでください。',
    '選挙公報・立候補届出一覧・投票所一覧・投票状況のみ（開票前のもの）・過去選挙のPDFは除外し、無ければ selected_url を null にしてください。',
    'selected_url は必ず下記一覧のURLをそのまま完全一致で返してください。',
    'JSON形式のみ: {"selected_url": string|null, "reason": string}',
    '',
    ...links.map((l, i) => `${i + 1}. ${l.text} -> ${l.url}`),
  ].join('\n');

  try {
    const { parsed } = await callGeminiJson([{ text: prompt }], electionCfg, 'fast');
    const selectedUrl = typeof parsed?.selected_url === 'string' ? parsed.selected_url.trim() : null;
    const reason = String(parsed?.reason || '').trim();
    if (!selectedUrl) {
      console.log(`[${electionCfg.id}] AI PDF選択 (${baseUrl}): 該当なし (${reason})`);
      return null;
    }
    const matched = links.find((l) => l.url === selectedUrl);
    if (!matched) {
      console.warn(`[${electionCfg.id}] AI PDF選択を破棄（実リンクリスト不一致）: ${selectedUrl}`);
      return null;
    }
    console.log(`[${electionCfg.id}] AI PDF選択: ${matched.text} -> ${matched.url} [理由: ${reason}]`);
    return { url: matched.url, text: matched.text, reason };
  } catch (e) {
    console.warn(`[${electionCfg.id}] AI PDF選択失敗 (${baseUrl}): ${e.message}`);
    return null;
  }
}

function extractCompactHtmlForLlm(html, electionCfg = {}, maxChars = 35000) {
  if (!html) return '';
  const bodyOnly = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|header|footer|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/t[hd]>/gi, ' | ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  // normalizeText は \s+ を半角スペース1つに潰すため、改行保持用に独自整形
  const linePreserved = decodeHtmlEntities(bodyOnly)
    .replace(/\u3000/g, ' ')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/％/g, '%')
    .replace(/．/g, '.')
    .replace(/，/g, ',')
    .replace(/[ \t\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();

  if (linePreserved.length <= maxChars) return linePreserved;

  const anchorKeywords = [];
  for (const w of electionCfg.watch_candidates || []) {
    if (w.name) anchorKeywords.push(w.name.replace(/\s+/g, ''), w.name.split(/\s+/)[0]);
    for (const a of w.aliases || []) {
      if (a && a.length >= 2) anchorKeywords.push(a);
    }
  }
  anchorKeywords.push('開票速報', '開票結果', '開票');

  let anchorIdx = -1;
  for (const kw of anchorKeywords) {
    if (!kw || kw.length < 2) continue;
    const idx = linePreserved.indexOf(kw);
    if (idx !== -1) {
      anchorIdx = idx;
      break;
    }
  }
  if (anchorIdx === -1) return linePreserved.slice(0, maxChars);

  const half = Math.floor(maxChars * 0.4);
  const start = Math.max(0, anchorIdx - half);
  return linePreserved.slice(start, start + maxChars);
}

function hasHtmlCountingSignals(html, electionCfg = {}) {
  const plainText = stripTags(html);
  if (!plainText) return false;
  if (/開票開始前|開票準備中/.test(plainText) && !/開票率[：:\s]*[1-9]/.test(plainText)) {
    return false;
  }
  if (/(?:投票結果|投票状況|投票速報)/.test(plainText) && !/得票/.test(plainText) && !/開票率/.test(plainText)) {
    return false;
  }
  if (!plainText.includes('開票') || !/(?:開票率|得票|確定|票)/.test(plainText)) {
    return false;
  }

  const compactBody = compactName(plainText);
  const watchList = electionCfg.watch_candidates || [];
  if (watchList.length === 0) return false;

  return watchList.some((w) => {
    const keys = [w.name, ...(w.aliases || [])].map(compactName).filter((k) => k.length >= 2);
    return keys.some((k) => compactBody.includes(k));
  });
}

async function parseHtmlWithGemini(html, electionCfg, reason = '', tier = 'fast') {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY が未設定です（GitHub Secretsに設定してください）');
  }
  const watchNames = (electionCfg.watch_candidates || []).map((w) => w.name).filter(Boolean);
  const extraNotes = [];
  if (watchNames.length > 0) {
    extraNotes.push(`- 注目候補（参考）: ${watchNames.join('、')}`);
  }
  if (reason) {
    extraNotes.push(`- 通常テーブル解析で異常（${reason}）が検知されたため、正しい得票数列を読み取ってください。`);
  }
  const compactHtml = extractCompactHtmlForLlm(html, electionCfg);
  const prompt = [
    buildExtractionPrompt('HTMLテキスト', electionCfg, extraNotes),
    '',
    '--- 対象ページ本文 ---',
    compactHtml,
  ].join('\n');

  return callGeminiStructuredExtraction([{ text: prompt }], electionCfg, tier);
}

// ---------------------------------------------------------------------------
// HTMLテーブルからの汎用抽出（候補者名・得票数）
// ---------------------------------------------------------------------------

function extractTables(html) {
  const tables = [];
  const tableRegex = /<table[\s\S]*?<\/table>/gi;
  let tm;
  while ((tm = tableRegex.exec(html)) !== null) {
    const rows = [];
    const rowRegex = /<tr[\s\S]*?<\/tr>/gi;
    let rm;
    while ((rm = rowRegex.exec(tm[0])) !== null) {
      const cells = [];
      const cellRegex = /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let cm;
      while ((cm = cellRegex.exec(rm[0])) !== null) {
        cells.push(stripTags(cm[1]));
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length > 0) tables.push(rows);
  }
  return tables;
}

function findCandidateHeader(rows, parserCfg = {}) {
  const nameHints = parserCfg.name_column_hint || ['候補者', '氏名', '立候補者'];
  const voteHints = parserCfg.votes_column_hint || ['得票', '票数', '計'];
  const nonVoteColRe = /順位|得票順|得票率|割合|比率|番号/;
  const explicitVoteRe = /得票数|票数/;
  const timeOrFinalColRe = /(?:最終|確定|現在|[0-9]{1,2}時[0-9]{1,2}分)/;
  const skipRowRe = /^(合計|計|有効|無効|総計|小計|開票率)/;

  for (let i = 0; i < Math.min(3, rows.length); i++) {
    const row = rows[i];
    const nIdx = row.findIndex((c) => nameHints.some((h) => c.includes(h)));
    if (nIdx === -1) continue;

    const voteCandidates = [];
    for (let idx = 0; idx < row.length; idx++) {
      if (idx === nIdx) continue;
      const cell = row[idx];
      if (!cell || nonVoteColRe.test(cell)) continue;
      const isExplicit = explicitVoteRe.test(cell);
      const isHint = voteHints.some((h) => cell.includes(h));
      const isTimeOrFinal = timeOrFinalColRe.test(cell);
      if (!isExplicit && !isHint && !isTimeOrFinal) continue;

      let populatedCount = 0;
      for (let r = i + 1; r < rows.length; r++) {
        const dataRow = rows[r];
        if (!dataRow || dataRow.length <= Math.max(nIdx, idx)) continue;
        const rawName = dataRow[nIdx];
        if (!rawName || skipRowRe.test(rawName)) continue;
        if (parseNumber(dataRow[idx]) !== null) populatedCount += 1;
      }

      voteCandidates.push({
        colIdx: idx,
        isExplicit,
        isHint,
        timeKey: extractTimeSortKey(cell),
        populatedCount,
      });
    }

    if (voteCandidates.length === 0) continue;

    const populated = voteCandidates.filter((c) => c.populatedCount > 0);
    if (populated.length > 0) {
      populated.sort(
        (a, b) =>
          b.timeKey - a.timeKey ||
          Number(b.isExplicit) - Number(a.isExplicit) ||
          Number(b.isHint) - Number(a.isHint) ||
          b.colIdx - a.colIdx
      );
      return { headerIdx: i, nameCol: nIdx, voteCol: populated[0].colIdx };
    }

    // 全候補列が未入力（開票前待機テーブル）の場合は明示的な得票列を返す
    const fallbackExplicit = voteCandidates.find((c) => c.isExplicit) || voteCandidates.find((c) => c.isHint);
    if (fallbackExplicit) {
      return { headerIdx: i, nameCol: nIdx, voteCol: fallbackExplicit.colIdx };
    }
  }
  return null;
}

function hasCandidateTableHeader(tables, parserCfg = {}) {
  return tables.some((rows) => rows.length >= 2 && findCandidateHeader(rows, parserCfg) !== null);
}

function parseCandidatesFromTables(tables, parserCfg = {}) {
  let bestCandidates = [];
  let bestTotalVotes = -1;

  for (const rows of tables) {
    if (rows.length < 3) continue;

    const header = findCandidateHeader(rows, parserCfg);
    if (!header) continue;
    const { headerIdx, nameCol, voteCol } = header;

    const extracted = [];
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const row = rows[i];
      if (row.length <= Math.max(nameCol, voteCol)) continue;
      const rawName = row[nameCol];
      const rawVotes = row[voteCol];

      if (!rawName || /^(合計|計|有効|無効|総計|小計|開票率)/.test(rawName)) continue;
      if (/(辞退|死亡|立候補取消|失格)/.test(row.join(' '))) continue;
      const votes = parseNumber(rawVotes);
      if (votes === null) continue;

      extracted.push({ name: rawName, votes });
    }

    const tableTotalVotes = extracted.reduce((sum, c) => sum + c.votes, 0);
    if (
      extracted.length > bestCandidates.length ||
      (extracted.length > 0 && extracted.length === bestCandidates.length && tableTotalVotes >= bestTotalVotes)
    ) {
      bestCandidates = extracted;
      bestTotalVotes = tableTotalVotes;
    }
  }

  return bestCandidates;
}

function parseMetadataFromHtml(html, parserCfg = {}) {
  const plainText = stripTags(html);

  const progressValues = [];
  const collectProgress = (re) => {
    const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let pm;
    while ((pm = globalRe.exec(plainText)) !== null) {
      const v = Number(pm[1]);
      if (Number.isFinite(v) && v >= 0 && v <= 100) progressValues.push(v);
    }
  };
  const defaultProgressRe =
    /開票率(?:[：:\s]|※[^\s（(0-9]{1,12})*[（(]?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:[%％]|パーセント)/;
  if (parserCfg.progress_regex) collectProgress(new RegExp(parserCfg.progress_regex));
  collectProgress(defaultProgressRe);
  // 横持ち複数時刻列の「開票率 99.04% -% -% 100%」行から最新(最大)の開票率を抽出
  const progressRowRe = /開票率(?:\s+(?:[0-9]+(?:\.[0-9]+)?|-)\s*(?:[%％]|パーセント)){2,}/g;
  let prm;
  while ((prm = progressRowRe.exec(plainText)) !== null) {
    for (const nm of prm[0].matchAll(/([0-9]+(?:\.[0-9]+)?)\s*(?:[%％]|パーセント)/g)) {
      const v = Number(nm[1]);
      if (Number.isFinite(v) && v >= 0 && v <= 100) progressValues.push(v);
    }
  }
  const progressPct = progressValues.length > 0 ? Math.max(...progressValues) : null;

  const matchNonPrefixVotes = (re) => {
    const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let vm;
    while ((vm = globalRe.exec(plainText)) !== null) {
      const before = plainText.slice(Math.max(0, vm.index - 6), vm.index);
      if (/(?:期日前|不在者|当日)$/.test(before)) continue;
      return parseNumber(vm[1]);
    }
    return null;
  };
  const priorityTotalVotesRe = /(?:投票者総数|投票総数)[：:\s]*([0-9,]+)/;
  const secondaryTotalVotesRe = /(?<!期日前|不在者|当日)(?:投票者数|有効投票)[：:\s]*([0-9,]+)/;
  const totalVotesCast =
    matchNonPrefixVotes(priorityTotalVotesRe) ??
    (parserCfg.total_votes_cast_regex ? matchNonPrefixVotes(new RegExp(parserCfg.total_votes_cast_regex)) : null) ??
    matchNonPrefixVotes(secondaryTotalVotesRe);

  const finalTimeMatch = plainText.match(
    /(?:確定時刻|最終確定値|最終確定|確定|結了)[：:\s（(]*((?:午前|午後)?[0-9]{1,2}時[0-9]{1,2}分)|((?:午前|午後)?[0-9]{1,2}時[0-9]{1,2}分)(?:\s*開票率)?\s*※?(?:最終確定値|最終確定|確定|結了)/
  );
  const hasFinalHeading =
    /(?:開票結果|開票速報)\s*[（(【\[]\s*(?:確定|最終|結了)\s*[）)】\]]|※\s*最終確定値/.test(
      plainText
    );
  const kaihyoIdx = plainText.indexOf('開票状況') !== -1 ? plainText.indexOf('開票状況') : plainText.indexOf('開票');
  let kaihyoSlice = kaihyoIdx !== -1 ? plainText.slice(kaihyoIdx) : plainText;
  const candidateListIdx = kaihyoSlice.search(/立候補(?:届出|者一覧)/);
  if (candidateListIdx > 0) {
    kaihyoSlice = kaihyoSlice.slice(0, candidateListIdx);
  }
  const defaultUpdatedAtRe = /((?:午前|午後)?(?:[0-9]{1,2}時[0-9]{1,2}分)|(?:[0-9]{1,2}:[0-9]{2}))\s*(?:現在|確定|結了)/;
  const cfgUpdatedAtRe = parserCfg.updated_at_regex
    ? new RegExp(parserCfg.updated_at_regex)
    : defaultUpdatedAtRe;
  const updatedAtMatch =
    finalTimeMatch ||
    kaihyoSlice.match(cfgUpdatedAtRe) ||
    kaihyoSlice.match(defaultUpdatedAtRe) ||
    (hasFinalHeading ? null : plainText.match(cfgUpdatedAtRe) || plainText.match(defaultUpdatedAtRe));
  const officialUpdatedAt = updatedAtMatch
    ? updatedAtMatch[1] || updatedAtMatch[2] || null
    : hasFinalHeading
      ? '確定'
      : null;
  const isFinal =
    Boolean(finalTimeMatch) ||
    Boolean(updatedAtMatch && /(?:確定|結了)/.test(updatedAtMatch[0])) ||
    hasFinalHeading;

  return { progressPct, totalVotesCast, officialUpdatedAt, isFinal };
}

// ---------------------------------------------------------------------------
// 誤報ガード（異常値ブレーキ）
// ---------------------------------------------------------------------------

function validateExtractionSanity(candidates, meta = {}, electionCfg = {}, prevReport = null) {
  const reasons = [];
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ok: false, reasons: ['候補者データが0件です'] };
  }

  const countedVotes = candidates.reduce((sum, c) => sum + c.votes, 0);
  const progressPct = meta.progressPct ?? null;
  const totalVotesCast = meta.totalVotesCast ?? null;

  if (countedVotes === 0 && progressPct !== null && progressPct > 0) {
    reasons.push(`開票率${progressPct}%ですが全候補の得票が0です`);
  }

  if (candidates.length >= 3) {
    const sortedAsc = candidates.map((c) => c.votes).sort((a, b) => a - b);
    if (sortedAsc.every((v, i) => v === i + 1)) {
      reasons.push(`得票数が連番(1〜${candidates.length})のため、順位列・届出番号列の誤読の可能性`);
    }
  }

  const watchList = electionCfg.watch_candidates || [];
  if (watchList.length > 0) {
    const anyWatched = watchList.some((w) => candidates.some((c) => matchWatchCandidate(c.name, w)));
    if (!anyWatched) {
      reasons.push('注目候補が1名も見つかりません（別選挙や無関係な表を誤読した可能性）');
    }
  }

  if (electionCfg.seats && candidates.length < electionCfg.seats) {
    reasons.push(`抽出候補者数(${candidates.length}名)が定数(${electionCfg.seats}名)を下回っています`);
  } else if (electionCfg.total_candidates >= 4 && candidates.length < Math.floor(electionCfg.total_candidates * 0.5)) {
    reasons.push(
      `抽出候補者数(${candidates.length}名)が登録立候補者数(${electionCfg.total_candidates}名)の半分未満です`
    );
  }

  if (totalVotesCast && totalVotesCast >= 200 && progressPct !== null && progressPct >= 50) {
    if (countedVotes < totalVotesCast * (progressPct / 100) * 0.4) {
      reasons.push(
        `開票率${progressPct}%・投票総数${totalVotesCast.toLocaleString('en-US')}票に対して得票合計(${countedVotes.toLocaleString('en-US')}票)が極端に少ないです`
      );
    }
  }
  if (totalVotesCast && totalVotesCast >= 200 && countedVotes > totalVotesCast * 1.15) {
    reasons.push(
      `得票合計(${countedVotes.toLocaleString('en-US')}票)が投票総数(${totalVotesCast.toLocaleString('en-US')}票)を大きく超過しています`
    );
  }

  if (candidates.length >= 3 && Math.abs(countedVotes - 100) <= 5 && candidates.some((c) => !Number.isInteger(c.votes))) {
    reasons.push('得票合計が約100（小数あり）のため、得票率(%)列を誤読した可能性が高いです');
  }
  if (
    progressPct !== null &&
    progressPct >= 50 &&
    countedVotes > 0 &&
    countedVotes < candidates.length * 10 &&
    (!totalVotesCast || totalVotesCast >= 300)
  ) {
    reasons.push(`開票率${progressPct}%に対して得票合計(${countedVotes})が極端に少ないため、番号列等を誤読した可能性が高いです`);
  }

  if (
    prevReport &&
    (prevReport.status === 'counting' || prevReport.status === 'final') &&
    prevReport.counted_votes >= 100 &&
    prevReport.election_date === electionCfg.election_date &&
    countedVotes > 0 &&
    countedVotes < prevReport.counted_votes * 0.5
  ) {
    reasons.push(
      `前回得票合計(${prevReport.counted_votes.toLocaleString('en-US')}票)から大幅に減少(${countedVotes.toLocaleString('en-US')}票)しました`
    );
  }

  return { ok: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// 順位・当落ライン・前後3名・残り見込み票数の計算
// ---------------------------------------------------------------------------

function matchWatchCandidate(candidateName, watchConfig) {
  const target = compactName(candidateName);
  const keys = [watchConfig.name, ...(watchConfig.aliases || [])].map(compactName);
  return keys.some((k) => k && (target === k || target.includes(k) || k.includes(target)));
}

function buildElectionReport(electionCfg, rawData) {
  const {
    candidates = [],
    progressPct = null,
    totalVotesCast = null,
    officialRemainingVotes = null,
    officialUpdatedAt = null,
    sourceUrl = electionCfg.results_url || electionCfg.portal_url,
    sourceHash = null,
    discoveredResultUrl = null,
    portalHashes = null,
    status = 'pre_count', // 'pre_count' | 'counting' | 'final' | 'error'
    errorMessage = null,
  } = rawData;

  const seats = electionCfg.seats;
  // 開票データ取得後は、辞退・逝去等で除外された実際の有効立候補者数(candidates.length)を優先
  const totalCandidates = candidates.length > 0 ? candidates.length : electionCfg.total_candidates;

  // 得票数降順ソート（同票は元の順序維持）
  const sorted = [...candidates].sort((a, b) => b.votes - a.votes);

  // 同率順位（1, 2, 2, 4 ...）を付与
  const ranked = sorted.map((c, idx) => {
    let rank = idx + 1;
    if (idx > 0 && sorted[idx - 1].votes === c.votes) {
      rank = null; // 下で埋める
    }
    const matchedWatch = (electionCfg.watch_candidates || []).find((w) =>
      matchWatchCandidate(c.name, w)
    );
    return {
      rank,
      name: c.name,
      votes: c.votes,
      is_watched: Boolean(matchedWatch),
      status_tag: matchedWatch?.status_tag || null,
      watch_display_name: matchedWatch?.name || null,
    };
  });
  for (let i = 1; i < ranked.length; i++) {
    if (ranked[i].rank === null) {
      ranked[i].rank = ranked[i - 1].rank;
    }
  }

  // 当落ラインの得票数（定数位 と 次点=定数+1位）
  const seatCutoffVotes = ranked.length >= seats ? ranked[seats - 1].votes : null;
  const runnerUpVotes = ranked.length > seats ? ranked[seats].votes : null;

  // 開票済総票数 & 残り見込み票数
  const countedVotes = ranked.reduce((sum, c) => sum + c.votes, 0);
  let remainingVotesEstimate = null;
  let remainingBasis = null;

  if (status === 'final' || progressPct === 100) {
    remainingVotesEstimate = 0;
    remainingBasis = '開票終了';
  } else if (officialRemainingVotes !== null && officialRemainingVotes >= 0) {
    remainingVotesEstimate = Math.round(officialRemainingVotes);
    remainingBasis = '選管公表の残票';
  } else if (totalVotesCast !== null && totalVotesCast >= countedVotes && countedVotes > 0) {
    remainingVotesEstimate = Math.max(0, Math.round(totalVotesCast - countedVotes));
    remainingBasis = '投票総数ベース（無効票含む概算）';
  } else if (progressPct !== null && progressPct > 0 && progressPct < 100 && countedVotes > 0) {
    remainingVotesEstimate = Math.round((countedVotes * (100 - progressPct)) / progressPct);
    remainingBasis = '開票率からの比例概算';
  }

  // 注目候補ごとのサマリー＆前後3名
  const watchedSummaries = (electionCfg.watch_candidates || []).map((w) => {
    const idx = ranked.findIndex((r) => matchWatchCandidate(r.name, w));
    if (idx === -1) {
      return {
        name: w.name,
        status_tag: w.status_tag || '',
        found: false,
        rank: null,
        votes: null,
        zone: 'unknown', // 'safe' | 'borderline' | 'outside' | 'unknown'
        diff_from_cutoff: null,
        votes_needed_to_lose: null,
        cutoff_label: null,
        surrounding: [],
      };
    }

    const me = ranked[idx];
    const inSeats = me.rank <= seats;
    let diffFromCutoff = null;
    let votesNeededToLose = null;
    let cutoffLabel = null;
    let zone = 'unknown';

    if (inSeats) {
      if (runnerUpVotes !== null) {
        diffFromCutoff = Math.round((me.votes - runnerUpVotes) * 1000) / 1000;
        cutoffLabel = `次点(${seats + 1}位)との差`;
        zone = diffFromCutoff > 0 ? 'safe' : 'borderline';
        // 鳩の巣原理: 自分が定数外へ落ちるために必要な「下位(seats - idx)人全員が自分に追いつく票数合計」
        let sumNeeded = 0;
        for (let j = idx + 1; j <= seats && j < ranked.length; j++) {
          sumNeeded += Math.max(0, me.votes - ranked[j].votes);
        }
        votesNeededToLose = Math.round(sumNeeded);
      } else {
        zone = 'safe';
      }
    } else if (seatCutoffVotes !== null) {
      diffFromCutoff = Math.round((me.votes - seatCutoffVotes) * 1000) / 1000;
      cutoffLabel = `当選ライン(${seats}位)まで`;
      zone = 'outside';
    }

    const start = Math.max(0, idx - 3);
    const end = Math.min(ranked.length - 1, idx + 3);
    const surrounding = [];
    for (let i = start; i <= end; i++) {
      const item = ranked[i];
      surrounding.push({
        index: i + 1,
        rank: item.rank,
        name: item.name,
        votes: item.votes,
        diff_from_me: Math.round((item.votes - me.votes) * 1000) / 1000,
        is_self: i === idx,
        is_watched: item.is_watched,
        in_seats: item.rank <= seats,
        is_cutoff_border_after: i + 1 === seats, // この行の直後に当落線を引く
      });
    }

    return {
      name: w.name,
      official_name: me.name,
      status_tag: w.status_tag || '',
      found: true,
      rank: me.rank,
      votes: me.votes,
      zone,
      diff_from_cutoff: diffFromCutoff,
      votes_needed_to_lose: votesNeededToLose,
      cutoff_label: cutoffLabel,
      surrounding,
    };
  });

  return {
    id: electionCfg.id,
    event_id: electionCfg.event_id,
    prefecture: electionCfg.prefecture,
    municipality: electionCfg.municipality,
    name: electionCfg.name,
    election_date: electionCfg.election_date,
    seats,
    total_candidates: totalCandidates,
    portal_url: electionCfg.portal_url,
    source_url: sourceUrl,
    source_hash: sourceHash,
    ...(discoveredResultUrl ? { discovered_result_url: discoveredResultUrl } : {}),
    ...(portalHashes && Object.keys(portalHashes).length > 0 ? { portal_hashes: portalHashes } : {}),
    status,
    error_message: errorMessage,
    official_updated_at: officialUpdatedAt,
    fetched_at: new Date().toISOString(),
    progress_pct: progressPct,
    counted_votes: countedVotes,
    total_votes_cast: totalVotesCast,
    remaining_votes_estimate: remainingVotesEstimate,
    remaining_basis: remainingBasis,
    seat_cutoff_votes: seatCutoffVotes,
    runner_up_votes: runnerUpVotes,
    watched_summaries: watchedSummaries,
    notes: electionCfg.notes || '',
  };
}

// ---------------------------------------------------------------------------
// デモデータ生成（オフライン検証＆プロトタイプ確認用）
// ---------------------------------------------------------------------------

function generateDemoData(config) {
  const matsudoCfg = config.elections.find((e) => e.id === '2026-11-15-matsudo-city');
  const tottoriCfg = config.elections.find((e) => e.id === '2026-11-22-tottori-city');

  // 松戸市議選（2026/11/15確定）の注目3候補の実得票をベースにしたリアルなサンプル配列（62名）
  const matsudoCandidates = [
    { name: '候補者A（トップ）', votes: 6120 },
    { name: '候補者B', votes: 5410 },
    { name: '候補者C', votes: 4890 },
    { name: '候補者D', votes: 4320 },
    { name: '候補者E', votes: 3980 },
    { name: '候補者F', votes: 3750 },
    { name: '候補者G', votes: 3540 },
    { name: '候補者H', votes: 3320 },
    { name: '候補者I', votes: 3180 },
    { name: '候補者J', votes: 3050 },
    { name: '候補者K', votes: 2940 },
    { name: '候補者L', votes: 2810 },
    { name: '候補者M', votes: 2740 },
    { name: '候補者N', votes: 2665 },
    { name: 'おさかべ 智弘', votes: 2602 },
    { name: '候補者O', votes: 2560 },
    { name: '候補者P', votes: 2495 },
    { name: '候補者Q', votes: 2430 },
    { name: '候補者R', votes: 2380 },
    { name: '候補者S', votes: 2310 },
    { name: '候補者T', votes: 2260 },
    { name: '候補者U', votes: 2205 },
    { name: '候補者V', votes: 2150 },
    { name: '候補者W', votes: 2110 },
    { name: '候補者X', votes: 2070 },
    { name: '候補者Y', votes: 2025 },
    { name: '候補者Z', votes: 1990 },
    { name: '候補者AA', votes: 1955 },
    { name: '候補者AB', votes: 1920 },
    { name: '候補者AC', votes: 1890 },
    { name: '候補者AD', votes: 1872 },
    { name: '成島 りょうた', votes: 1850 },
    { name: '候補者AE', votes: 1834 },
    { name: '候補者AF', votes: 1810 },
    { name: '候補者AG', votes: 1790 },
    { name: '候補者AH', votes: 1765 },
    { name: '候補者AI', votes: 1742 },
    { name: '候補者AJ', votes: 1720 },
    { name: '候補者AK', votes: 1705 },
    { name: '川井 きよまさ', votes: 1688 },
    { name: '候補者AL', votes: 1660 },
    { name: '候補者AM', votes: 1635 },
    { name: '候補者AN', votes: 1612 },
    { name: '候補者AO（44位・当選ライン）', votes: 1595 },
    { name: '候補者AP（45位・次点）', votes: 1572 },
    { name: '候補者AQ', votes: 1520 },
    { name: '候補者AR', votes: 1475 },
    { name: '候補者AS', votes: 1410 },
    { name: '候補者AT', votes: 1350 },
    { name: '候補者AU', votes: 1290 },
    { name: '候補者AV', votes: 1210 },
    { name: '候補者AW', votes: 1140 },
    { name: '候補者AX', votes: 1060 },
    { name: '候補者AY', votes: 980 },
    { name: '候補者AZ', votes: 910 },
    { name: '候補者BA', votes: 840 },
    { name: '候補者BB', votes: 760 },
    { name: '候補者BC', votes: 690 },
    { name: '候補者BD', votes: 610 },
    { name: '候補者BE', votes: 520 },
    { name: '候補者BF', votes: 430 },
    { name: '候補者BG', votes: 310 },
  ];

  // 鳥取市議選（明日 11/22）: 開票前待機状態
  const reports = [];
  if (tottoriCfg) {
    reports.push(
      buildElectionReport(tottoriCfg, {
        candidates: [],
        progressPct: 0,
        totalVotesCast: null,
        officialUpdatedAt: '開票開始前（11/22 21:00頃〜予定）',
        status: 'pre_count',
      })
    );
  }
  if (matsudoCfg) {
    reports.push(
      buildElectionReport(matsudoCfg, {
        candidates: matsudoCandidates,
        progressPct: 100,
        totalVotesCast: 143800,
        officialUpdatedAt: '確定（デモ表示：注目3候補は実得票・他候補はサンプル）',
        status: 'final',
      })
    );
  }

  return {
    generated_at: new Date().toISOString(),
    mode: 'demo',
    party: config.party,
    events: config.events,
    elections: reports,
  };
}

// ---------------------------------------------------------------------------
// メイン処理
// ---------------------------------------------------------------------------

function finalizeGeminiReport(electionCfg, gemData, fallback, prevReport, label) {
  const progressPct = gemData.progressPct ?? fallback.progressPct ?? null;
  const totalVotesCast = gemData.totalVotesCast ?? fallback.totalVotesCast ?? null;
  const sanity = validateExtractionSanity(
    gemData.candidates,
    { progressPct, totalVotesCast },
    electionCfg,
    prevReport
  );
  if (!sanity.ok) {
    throw new Error(`異常値検知により誤報をブロックしました（${label}）: ${sanity.reasons.join(' / ')}`);
  }
  const status = gemData.isFinal || progressPct === 100 ? 'final' : 'counting';
  console.log(
    `[${electionCfg.id}] ${label}成功: ${gemData.candidates.length}名 / 開票率=${progressPct ?? '不明'}%`
  );
  return buildElectionReport(electionCfg, {
    candidates: gemData.candidates,
    progressPct,
    totalVotesCast,
    officialRemainingVotes: gemData.officialRemainingVotes,
    officialUpdatedAt: gemData.officialUpdatedAt || fallback.officialUpdatedAt,
    sourceUrl: fallback.sourceUrl,
    sourceHash: fallback.sourceHash,
    discoveredResultUrl: fallback.discoveredResultUrl || null,
    portalHashes: fallback.portalHashes || null,
    status,
  });
}

async function runGeminiWithEscalation(runnerFn, electionCfg, fallbackMeta, prevReport, label, options = {}) {
  const { allowEscalation = true } = options;
  let fastErr = null;
  try {
    const fastData = await runnerFn('fast');
    if (fastData.candidates.length > 0) {
      const progressPct = fastData.progressPct ?? fallbackMeta.progressPct ?? null;
      const totalVotesCast = fastData.totalVotesCast ?? fallbackMeta.totalVotesCast ?? null;
      const sanity = validateExtractionSanity(
        fastData.candidates,
        { progressPct, totalVotesCast },
        electionCfg,
        prevReport
      );
      if (sanity.ok) {
        return finalizeGeminiReport(electionCfg, fastData, fallbackMeta, prevReport, label);
      }
      fastErr = `異常値 (${sanity.reasons.join(' / ')})`;
      if (!allowEscalation && sanity.reasons.some((r) => r.includes('注目候補'))) {
        throw new Error(`別選挙の可能性（再選択優先）: ${fastErr}`);
      }
    } else {
      fastErr = '候補抽出0名';
    }
  } catch (e) {
    if (!allowEscalation && e.message.includes('別選挙の可能性（再選択優先）')) {
      throw e;
    }
    fastErr = e.message;
  }

  console.warn(`[${electionCfg.id}] ${label} (fast) が不完全のため上位モデルへエスカレーション: ${fastErr}`);
  const strongData = await runnerFn('strong');
  if (strongData.candidates.length === 0) {
    throw new Error(`${label}失敗（上位モデルでも候補抽出0名）: ${fastErr}`);
  }
  return finalizeGeminiReport(electionCfg, strongData, fallbackMeta, prevReport, `${label}(上位モデル)`);
}

async function collectFromPdfUrl(pdfUrl, pdfLabel, electionCfg, prevReport, ctx = {}) {
  const { force = false, portalHashes = null, discoveredResultUrl = null, allowEscalation = true } = ctx;
  const pdf = await fetchBinary(pdfUrl);
  if (pdf.buf.subarray(0, 5).toString('latin1') !== '%PDF-' && !/pdf/i.test(pdf.contentType || '')) {
    throw new Error(`PDF形式ではない応答を受信しました (${pdf.contentType || 'unknown'}: ${pdf.finalUrl})`);
  }

  if (!force && prevReport && prevReport.source_hash === pdf.hash && prevReport.status !== 'error') {
    console.log(`[${electionCfg.id}] PDF変更なし（Gemini呼出スキップ）`);
    return {
      ...prevReport,
      ...(portalHashes && Object.keys(portalHashes).length > 0 ? { portal_hashes: portalHashes } : {}),
      ...(discoveredResultUrl ? { discovered_result_url: discoveredResultUrl } : {}),
      fetched_at: new Date().toISOString(),
    };
  }

  return runGeminiWithEscalation(
    (tier) => parsePdfWithGemini(pdf.buf, electionCfg, tier),
    electionCfg,
    {
      officialUpdatedAt: pdfLabel,
      sourceUrl: pdf.finalUrl,
      sourceHash: pdf.hash,
      discoveredResultUrl,
      portalHashes,
    },
    prevReport,
    'PDF解析',
    { allowEscalation }
  );
}

function resolvePortalUrls(electionCfg = {}) {
  const raw = [
    ...(Array.isArray(electionCfg.portal_urls) ? electionCfg.portal_urls : []),
    ...(electionCfg.portal_url ? [electionCfg.portal_url] : []),
  ];
  return raw.filter((u, idx, arr) => typeof u === 'string' && u.trim() && arr.indexOf(u) === idx);
}

async function collectSingleElection(electionCfg, prevReport, options = {}) {
  const { force = false } = options;
  let targetUrl = electionCfg.results_url || '';
  let discoveredResultUrl = null;
  let discoveredPdfLabel = null;
  const portalHashes = { ...(prevReport?.portal_hashes || {}) };
  let usedStickyUrl = false;

  try {
    const todayJst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
    if (
      !force &&
      prevReport &&
      prevReport.status === 'final' &&
      prevReport.progress_pct === 100 &&
      prevReport.election_date &&
      prevReport.election_date < todayJst
    ) {
      console.log(`[${electionCfg.id}] 過去の確定済み選挙のため再取得をスキップ`);
      return prevReport;
    }

    // ガード1: すでに開票中/確定で有効URLが判明済みなら再探索せず固定再利用
    if (
      !force &&
      !targetUrl &&
      prevReport &&
      (prevReport.status === 'counting' || prevReport.status === 'final') &&
      prevReport.election_date === electionCfg.election_date &&
      prevReport.discovered_result_url
    ) {
      targetUrl = prevReport.discovered_result_url;
      discoveredResultUrl = targetUrl;
      usedStickyUrl = true;
      console.log(`[${electionCfg.id}] 確定済み発見URLを再利用: ${targetUrl}`);
    }

    const discoverFromPortals = async () => {
      const portalUrls = resolvePortalUrls(electionCfg);
      if (portalUrls.length === 0) return null;

      let fallbackDirectPdf = null;
      let fetchedAny = false;
      let lastPortalErr = null;
      const pdfKeywords = electionCfg.pdf_link_keywords || DEFAULT_PDF_KEYWORDS;
      const aiHubCandidates = [];
      const aiPortalsToInspect = [];

      // 第1パス: 全ポータルをルールベース探索（高速・LLM 0回）
      for (const portalUrl of portalUrls) {
        try {
          const portal = await fetchHtml(portalUrl, electionCfg.parser?.encoding);
          fetchedAny = true;
          const prevHash = prevReport?.portal_hashes?.[portalUrl] || null;
          portalHashes[portalUrl] = portal.hash;

          const discovered = discoverResultLink(
            portal.html,
            portal.finalUrl,
            electionCfg.discover_link_keywords,
            electionCfg.exclude_link_keywords || [],
            { electionName: electionCfg.name, electionDate: electionCfg.election_date }
          );
          if (discovered) {
            console.log(`[${electionCfg.id}] 速報リンク検出 (${portalUrl}): ${discovered.text} -> ${discovered.url}`);
            return { url: discovered.url, pdfLabel: isPdfUrl(discovered.url) ? discovered.text : null };
          }
          if (!fallbackDirectPdf) {
            const directPdf = discoverLatestPdfLink(portal.html, portal.finalUrl, pdfKeywords, electionCfg.name);
            if (directPdf) {
              fallbackDirectPdf = { portalUrl: portal.finalUrl, pdf: directPdf };
            }
          }
          // ガード2: 開票前待機中でHTMLハッシュ未変更ならAIリンク選択をスキップ
          const unchangedPreCount =
            !force && prevReport?.status === 'pre_count' && prevHash && prevHash === portal.hash;
          if (!unchangedPreCount && process.env.GEMINI_API_KEY) {
            aiPortalsToInspect.push({ portalUrl: portal.finalUrl, html: portal.html });
          }
        } catch (portalErr) {
          lastPortalErr = portalErr;
          console.warn(`[${electionCfg.id}] ポータル取得失敗 (${portalUrl}): ${portalErr.message}`);
        }
      }

      if (fallbackDirectPdf) {
        console.log(
          `[${electionCfg.id}] ポータル直下のPDF検出: ${fallbackDirectPdf.pdf.text} -> ${fallbackDirectPdf.pdf.url}`
        );
        return { url: fallbackDirectPdf.portalUrl, pdfLabel: null };
      }

      // 第2パス: ルール未検出時のみ AIリンク選択（最大2ホップまで）
      for (const item of aiPortalsToInspect) {
        const aiHit = await discoverResultLinkWithAi(item.html, item.portalUrl, electionCfg);
        if (!aiHit) continue;
        if (aiHit.linkType === 'result_pdf' || isPdfUrl(aiHit.url)) {
          return { url: aiHit.url, pdfLabel: aiHit.text };
        }
        if (aiHit.linkType === 'result_page') {
          return { url: aiHit.url, pdfLabel: null };
        }
        if (aiHit.linkType === 'hub_page') {
          aiHubCandidates.push(aiHit);
        }
      }

      // 最大2ホップ: AIが選んだハブページを1段だけ辿る
      for (const hub of aiHubCandidates) {
        try {
          const hubPage = await fetchHtml(hub.url, electionCfg.parser?.encoding);
          const hubDisc = discoverResultLink(
            hubPage.html,
            hubPage.finalUrl,
            electionCfg.discover_link_keywords,
            electionCfg.exclude_link_keywords || [],
            { electionName: electionCfg.name, electionDate: electionCfg.election_date }
          );
          if (hubDisc) {
            console.log(`[${electionCfg.id}] 2ホップ先で速報リンク検出 (${hub.url}): ${hubDisc.text} -> ${hubDisc.url}`);
            return { url: hubDisc.url, pdfLabel: isPdfUrl(hubDisc.url) ? hubDisc.text : null };
          }
          const hubPdf = discoverLatestPdfLink(hubPage.html, hubPage.finalUrl, pdfKeywords, electionCfg.name);
          if (hubPdf) {
            console.log(`[${electionCfg.id}] 2ホップ先でPDF検出 (${hub.url}): ${hubPdf.text} -> ${hubPdf.url}`);
            return { url: hubPage.finalUrl, pdfLabel: null };
          }
          const hubAiHit = await discoverResultLinkWithAi(hubPage.html, hubPage.finalUrl, electionCfg);
          if (hubAiHit && (hubAiHit.linkType === 'result_pdf' || hubAiHit.linkType === 'result_page' || isPdfUrl(hubAiHit.url))) {
            return { url: hubAiHit.url, pdfLabel: isPdfUrl(hubAiHit.url) ? hubAiHit.text : null };
          }
        } catch (hubErr) {
          console.warn(`[${electionCfg.id}] 2ホップ先取得失敗 (${hub.url}): ${hubErr.message}`);
        }
      }

      if (fetchedAny) return { preCount: true, sourceUrl: electionCfg.portal_url || portalUrls[0] };
      throw lastPortalErr || new Error('ポータルページの取得に失敗しました');
    };

    // 1. results_url 未設定なら入口ページ群から最新速報リンクを自動探索
    if (!targetUrl) {
      const res = await discoverFromPortals();
      if (res?.preCount) {
        return buildElectionReport(electionCfg, {
          status: 'pre_count',
          progressPct: 0,
          officialUpdatedAt: '開票速報ページ未公開',
          sourceUrl: res.sourceUrl,
          portalHashes,
        });
      }
      if (res?.url) {
        targetUrl = res.url;
        discoveredResultUrl = res.url;
        discoveredPdfLabel = res.pdfLabel || null;
      }
    }

    // 1.5. PDF直リンクが返った場合は fetchHtml を通さず直接 PDF 解析へ進む
    if (isPdfUrl(targetUrl)) {
      console.log(`[${electionCfg.id}] PDF直リンクを直接解析: ${targetUrl}`);
      try {
        return await collectFromPdfUrl(
          targetUrl,
          discoveredPdfLabel || '開票結果PDF',
          electionCfg,
          prevReport,
          { force, portalHashes, discoveredResultUrl }
        );
      } catch (pdfErr) {
        if (!usedStickyUrl) throw pdfErr;
        console.warn(`[${electionCfg.id}] 固定URL(PDF)の取得失敗のため再探索: ${pdfErr.message}`);
        usedStickyUrl = false;
        const rediscovered = await discoverFromPortals();
        if (!rediscovered || rediscovered.preCount || !rediscovered.url) throw pdfErr;
        targetUrl = rediscovered.url;
        discoveredResultUrl = rediscovered.url;
        discoveredPdfLabel = rediscovered.pdfLabel || null;
        if (isPdfUrl(targetUrl)) {
          return await collectFromPdfUrl(
            targetUrl,
            discoveredPdfLabel || '開票結果PDF',
            electionCfg,
            prevReport,
            { force, portalHashes, discoveredResultUrl }
          );
        }
      }
    }

    // 2. 速報HTMLページを取得（固定URL取得失敗時は1回だけポータル再探索）
    let fetched;
    try {
      fetched = await fetchHtml(targetUrl, electionCfg.parser?.encoding);
    } catch (fetchErr) {
      if (!usedStickyUrl) throw fetchErr;
      console.warn(`[${electionCfg.id}] 固定URLの取得失敗のため再探索: ${fetchErr.message}`);
      usedStickyUrl = false;
      const rediscovered = await discoverFromPortals();
      if (!rediscovered || rediscovered.preCount || !rediscovered.url) throw fetchErr;
      targetUrl = rediscovered.url;
      discoveredResultUrl = rediscovered.url;
      if (isPdfUrl(targetUrl)) {
        return await collectFromPdfUrl(
          targetUrl,
          rediscovered.pdfLabel || '開票結果PDF',
          electionCfg,
          prevReport,
          { force, portalHashes, discoveredResultUrl }
        );
      }
      fetched = await fetchHtml(targetUrl, electionCfg.parser?.encoding);
    }

    if (
      !force &&
      prevReport &&
      prevReport.source_hash === fetched.hash &&
      (prevReport.status === 'counting' || prevReport.status === 'final')
    ) {
      console.log(`[${electionCfg.id}] 変更なし（スキップ）`);
      return {
        ...prevReport,
        ...(discoveredResultUrl ? { discovered_result_url: discoveredResultUrl } : {}),
        ...(Object.keys(portalHashes).length > 0 ? { portal_hashes: portalHashes } : {}),
        fetched_at: new Date().toISOString(),
      };
    }

    // 3. HTMLテーブル抽出＆メタデータ解析
    const tables = extractTables(fetched.html);
    const candidates = parseCandidatesFromTables(tables, electionCfg.parser);
    const meta = parseMetadataFromHtml(fetched.html, electionCfg.parser);

    // 4. HTMLテーブルが空なら、ページ内の最新「開票速報PDF」（ルール -> AI）または非テーブルHTMLをGemini解析
    if (candidates.length === 0) {
      const pdfKeywords = electionCfg.pdf_link_keywords || DEFAULT_PDF_KEYWORDS;
      let pdfLink = discoverLatestPdfLink(fetched.html, fetched.finalUrl, pdfKeywords, electionCfg.name);

      const unchangedPreCountPage =
        !force && prevReport && prevReport.source_hash === fetched.hash && prevReport.status === 'pre_count';

      if (!pdfLink && !unchangedPreCountPage && process.env.GEMINI_API_KEY) {
        pdfLink = await discoverPdfLinkWithAi(fetched.html, fetched.finalUrl, electionCfg);
      }

      if (pdfLink) {
        console.log(`[${electionCfg.id}] 開票速報PDF検出: ${pdfLink.text} -> ${pdfLink.url}`);
        const allPdfs = extractElectionLinksForAi(fetched.html, fetched.finalUrl, { pdfOnly: true, maxLinks: 60 });
        const canRepickPdf = Boolean(process.env.GEMINI_API_KEY && allPdfs.length >= 2);
        try {
          return await collectFromPdfUrl(
            pdfLink.url,
            pdfLink.text,
            electionCfg,
            prevReport,
            { force, portalHashes, discoveredResultUrl, allowEscalation: !canRepickPdf }
          );
        } catch (pdfErr) {
          if (canRepickPdf && pdfErr.message.includes('別選挙の可能性（再選択優先）')) {
            console.warn(`[${electionCfg.id}] ルール選択PDFが別選挙のためAIで再選択します`);
            const aiPdf = await discoverPdfLinkWithAi(fetched.html, fetched.finalUrl, electionCfg);
            if (aiPdf && aiPdf.url !== pdfLink.url) {
              return await collectFromPdfUrl(
                aiPdf.url,
                aiPdf.text,
                electionCfg,
                prevReport,
                { force, portalHashes, discoveredResultUrl, allowEscalation: true }
              );
            }
          }
          throw pdfErr;
        }
      }

      if (unchangedPreCountPage) {
        console.log(`[${electionCfg.id}] 変更なし・開票前（スキップ）`);
        return {
          ...prevReport,
          ...(Object.keys(portalHashes).length > 0 ? { portal_hashes: portalHashes } : {}),
          fetched_at: new Date().toISOString(),
        };
      }

      if (
        process.env.GEMINI_API_KEY &&
        !hasCandidateTableHeader(tables, electionCfg.parser) &&
        hasHtmlCountingSignals(fetched.html, electionCfg)
      ) {
        console.log(`[${electionCfg.id}] 非テーブルHTMLの開票速報を検知 -> Gemini HTML解析を実行`);
        return await runGeminiWithEscalation(
          (tier) => parseHtmlWithGemini(fetched.html, electionCfg, 'HTMLテーブル未検出', tier),
          electionCfg,
          {
            progressPct: meta.progressPct,
            totalVotesCast: meta.totalVotesCast,
            officialUpdatedAt: meta.officialUpdatedAt,
            sourceUrl: fetched.finalUrl,
            sourceHash: fetched.hash,
            discoveredResultUrl,
            portalHashes,
          },
          prevReport,
          'Gemini HTML解析'
        );
      }

      return buildElectionReport(electionCfg, {
        status: 'pre_count',
        progressPct: meta.progressPct ?? 0,
        totalVotesCast: meta.totalVotesCast,
        officialUpdatedAt: meta.officialUpdatedAt || '開票データ待機中',
        sourceUrl: fetched.finalUrl,
        sourceHash: fetched.hash,
        discoveredResultUrl,
        portalHashes,
      });
    }

    // 5. HTMLテーブルが取得できた場合：0票待機判定 ＋ 誤報ガード ＋ 異常時のGeminiフォールバック（2段階エスカレーション）
    const countedVotes = candidates.reduce((sum, c) => sum + c.votes, 0);
    if (countedVotes === 0 && (meta.progressPct === null || meta.progressPct === 0)) {
      return buildElectionReport(electionCfg, {
        status: 'pre_count',
        progressPct: 0,
        totalVotesCast: meta.totalVotesCast,
        officialUpdatedAt: meta.officialUpdatedAt || '開票開始前（0票表示）',
        sourceUrl: fetched.finalUrl,
        sourceHash: fetched.hash,
        discoveredResultUrl,
        portalHashes,
      });
    }

    const sanity = validateExtractionSanity(candidates, meta, electionCfg, prevReport);
    if (!sanity.ok) {
      console.warn(`[${electionCfg.id}] HTML表の異常値を検知 (${sanity.reasons.join(' / ')})`);
      // 複数選挙混在ページ（例: 町長HTML表＋町議PDF）対策: HTMLフォールバック前に別選挙向けPDFを先に探索
      const maybeOtherElection = sanity.reasons.some((r) => /注目候補|定数|半分未満/.test(r));
      if (maybeOtherElection) {
        const pdfKeywords = electionCfg.pdf_link_keywords || DEFAULT_PDF_KEYWORDS;
        let altPdf = discoverLatestPdfLink(fetched.html, fetched.finalUrl, pdfKeywords, electionCfg.name);
        if (!altPdf && process.env.GEMINI_API_KEY) {
          altPdf = await discoverPdfLinkWithAi(fetched.html, fetched.finalUrl, electionCfg);
        }
        if (altPdf) {
          console.log(`[${electionCfg.id}] 同一ページの別選挙向けPDFを検出して優先解析: ${altPdf.text} -> ${altPdf.url}`);
          return await collectFromPdfUrl(
            altPdf.url,
            altPdf.text,
            electionCfg,
            prevReport,
            { force, portalHashes, discoveredResultUrl }
          );
        }
      }
      if (process.env.GEMINI_API_KEY) {
        console.log(`[${electionCfg.id}] Gemini HTMLフォールバックを実行します`);
        return await runGeminiWithEscalation(
          (tier) => parseHtmlWithGemini(fetched.html, electionCfg, sanity.reasons.join('; '), tier),
          electionCfg,
          {
            progressPct: meta.progressPct,
            totalVotesCast: meta.totalVotesCast,
            officialUpdatedAt: meta.officialUpdatedAt,
            sourceUrl: fetched.finalUrl,
            sourceHash: fetched.hash,
            discoveredResultUrl,
            portalHashes,
          },
          prevReport,
          'Gemini HTMLフォールバック'
        );
      }
      throw new Error(`異常値検知により誤報をブロックしました: ${sanity.reasons.join(' / ')}`);
    }

    const effectiveProgressPct = meta.isFinal ? meta.progressPct ?? 100 : meta.progressPct;
    const status = meta.isFinal || effectiveProgressPct === 100 ? 'final' : 'counting';
    console.log(
      `[${electionCfg.id}] 取得成功: ${candidates.length}名 / 開票率=${effectiveProgressPct ?? '不明'}%`
    );

    return buildElectionReport(electionCfg, {
      candidates,
      progressPct: effectiveProgressPct,
      totalVotesCast: meta.totalVotesCast,
      officialUpdatedAt: meta.officialUpdatedAt,
      sourceUrl: fetched.finalUrl,
      sourceHash: fetched.hash,
      discoveredResultUrl,
      portalHashes,
      status,
    });
  } catch (err) {
    console.error(`[${electionCfg.id}] 取得エラー: ${err.message}`);
    if (prevReport && prevReport.watched_summaries?.some((w) => w.found)) {
      return {
        ...prevReport,
        status: 'error',
        error_message: `最新取得に失敗（前回値を表示中）: ${err.message}`,
        fetched_at: new Date().toISOString(),
      };
    }
    return buildElectionReport(electionCfg, {
      status: 'error',
      errorMessage: err.message,
      sourceUrl: targetUrl || electionCfg.portal_url,
      portalHashes,
    });
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const isDemo = args.has('--demo');
  const includeAll = args.has('--all');
  const force = args.has('--force');

  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8'));

  if (isDemo) {
    const demoPayload = generateDemoData(config);
    await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
    await fs.writeFile(OUTPUT_PATH, JSON.stringify(demoPayload, null, 2), 'utf-8');
    console.log(`デモデータを生成しました: ${OUTPUT_PATH}`);
    return;
  }

  let prevData = { elections: [] };
  try {
    prevData = JSON.parse(await fs.readFile(OUTPUT_PATH, 'utf-8'));
  } catch {
    // 初回実行時は存在しない
  }
  const prevById = new Map((prevData.elections || []).map((e) => [e.id, e]));

  const results = [];
  for (const electionCfg of config.elections) {
    const prev = prevById.get(electionCfg.id);
    if (!electionCfg.active && !includeAll) {
      if (prev) results.push(prev);
      continue;
    }
    const report = await collectSingleElection(electionCfg, prev, { force });
    results.push(report);
  }

  const payload = {
    generated_at: new Date().toISOString(),
    mode: 'live',
    party: config.party,
    events: config.events,
    elections: results,
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2), 'utf-8');
  console.log(`集計データを出力しました: ${OUTPUT_PATH}`);
}

export {
  resolvePortalUrls,
  isPdfUrl,
  isUnsupportedDocUrl,
  isPdfLinkAnchor,
  scoreElectionKindMatch,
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
  collectSingleElection,
};

const normalizeExecPath = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const isMainModule =
  Boolean(process.argv[1]) && normalizeExecPath(process.argv[1]) === normalizeExecPath(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
