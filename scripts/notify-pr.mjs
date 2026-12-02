#!/usr/bin/env node
/**
 * 週次PR作成時に GAS Webhook 経由でスマホ（Gmail）へ即時通知を送るスクリプト
 *
 * 使い方:
 *   node scripts/notify-pr.mjs --subject "【選挙トラッカー目検依頼】..." --pr-url "https://..." --body-file summary.txt
 *   node scripts/notify-pr.mjs --subject "テスト" --body "本文" --strict
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_LOCAL_PATH = path.join(ROOT_DIR, '.env.local');

async function loadEnvLocal() {
  try {
    const content = await fs.readFile(ENV_LOCAL_PATH, 'utf-8');
    const env = {};
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) env[key] = val;
    }
    return env;
  } catch {
    return {};
  }
}

function parseArgs(argv) {
  const opts = {
    subject: '【選挙トラッカー】PR目検依頼',
    prUrl: '',
    body: '',
    bodyFile: '',
    strict: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--subject' && i + 1 < argv.length) {
      opts.subject = argv[++i];
    } else if (arg === '--pr-url' && i + 1 < argv.length) {
      opts.prUrl = argv[++i];
    } else if (arg === '--body' && i + 1 < argv.length) {
      opts.body = argv[++i];
    } else if (arg === '--body-file' && i + 1 < argv.length) {
      opts.bodyFile = argv[++i];
    } else if (arg === '--strict') {
      opts.strict = true;
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const localEnv = await loadEnvLocal();

  const url = process.env.GAS_NOTIFY_URL || localEnv.GAS_NOTIFY_URL || '';
  const secret = process.env.GAS_NOTIFY_SECRET || localEnv.GAS_NOTIFY_SECRET || '';

  if (!url || !secret) {
    const msg = 'GAS_NOTIFY_URL / GAS_NOTIFY_SECRET が未設定のためメール通知をスキップしました';
    if (opts.strict) {
      throw new Error(msg);
    }
    console.log(msg);
    return;
  }

  let body = opts.body;
  if (opts.bodyFile) {
    body = await fs.readFile(path.resolve(opts.bodyFile), 'utf-8');
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret,
      subject: opts.subject,
      prUrl: opts.prUrl,
      body,
    }),
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GAS通知HTTPエラー ${res.status}: ${text.slice(0, 200)}`);
  }

  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`GASからJSON以外の応答が返りました（ウェブアプリ設定「アクセスできるユーザー: 全員」等を確認してください）: ${text.slice(0, 200)}`);
  }

  if (json && json.ok === false) {
    throw new Error(`GAS通知が拒否されました: ${json.error || 'unknown error'}`);
  }

  console.log(`Gmail通知を送信しました: ${opts.subject}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
