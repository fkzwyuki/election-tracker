/**
 * Google Apps Script (GAS) から GitHub Actions (workflow_dispatch) を定期実行するトリガー
 *
 * 【特徴：GAS側の書き換え不要！】
 * - 公開サイト上の latest.json から「投開票日 (election_date)」と「開票ステータス (status)」を自動取得します。
 * - 「投開票日の 20:00〜翌2:59」かつ「まだ確定(final)していない選挙があるとき」だけ GitHub Actions を起動します。
 * - 選挙のない日（平日・週末問わず）や、全選挙区が確定した後は自動でスキップするため、
 *   トリガーを5分おきで付けっぱなしにしても無駄な実行が起きません（離島の平日投票日なども自動対応）。
 * - 選管速報が更新されやすい正時・15分刻み（:00/:15/:30/:45）の直前〜1分後（:59/:00/:01 等）に
 *   起動された場合は自動で :02/:17/:32/:47 付近まで待機してから実行する「ズレ補正」を搭載しています。
 * - 気が向いたときに `setupAlignedTrigger()` をGASエディタから1回実行すると、
 *   時計を見ずに「毎時 :02 / :07 / :12 ...」起点の5分おきトリガーへ自動で揃え直せます。
 * - 週次PR作成時にスマホのGmailへ即時通知を送る Webhook（doPost）も同梱しています。
 *
 * 【スクリプト プロパティ（プロジェクトの設定）】
 * - GITHUB_TOKEN  : Fine-grained PAT (対象リポジトリの Actions: Read and write 権限)
 * - GITHUB_OWNER  : GitHubユーザー名 (例: fkzwyuki)
 * - GITHUB_REPO   : リポジトリ名 (例: election-tracker)
 * - DATA_URL      : (任意) 公開サイトの latest.json URL
 *                   未設定時は https://election-tracker-dpfp.pages.dev/data/latest.json を使用
 * - NOTIFY_SECRET : PR通知Webhookの認証用シークレット（任意の英数字文字列）
 * - NOTIFY_EMAIL  : (任意) PR通知先のメールアドレス（未設定時は自分のGmailに送信）
 */

const DEFAULT_DATA_URL = 'https://election-tracker-dpfp.pages.dev/data/latest.json';

function triggerElectionUpdate() {
  const now = new Date();
  const jstHour = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'H'));
  const jstMin = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'm'));

  // 1. 開票時間帯（20:00〜翌2:59）以外は通信すらせず即スキップ
  const isCountingHours = jstHour >= 20 || jstHour <= 2;
  if (!isCountingHours) {
    Logger.log('開票時間帯外のためスキップしました (JST ' + jstHour + '時)');
    return;
  }

  // 2. ピーク時間帯（21:00〜23:59）は5分おき毎回実行、それ以外（20時台・0〜2時台）は15分おきに間引き
  const isPeakHours = jstHour >= 21 && jstHour <= 23;
  if (!isPeakHours && (jstMin % 15) >= 5) {
    Logger.log('非ピーク帯（15分間隔）のためスキップしました (JST ' + jstHour + ':' + jstMin + ')');
    return;
  }

  // 3. 判定対象の投開票日（0:00〜2:59は前日の選挙が継続中とみなす）
  const baseDate = new Date(now.getTime());
  if (jstHour <= 2) {
    baseDate.setDate(baseDate.getDate() - 1);
  }
  const targetDate = Utilities.formatDate(baseDate, 'Asia/Tokyo', 'yyyy-MM-dd');

  // 4. 公開サイトの latest.json を確認し、本日分の未確定選挙があるかチェック
  if (!hasPendingElectionOnDate(targetDate)) {
    Logger.log(targetDate + ' の未確定選挙がないためスキップしました');
    return;
  }

  // 5. ズレ保険: 情報が出やすい15分刻み（:00/:15/:30/:45）の直前〜1分後（:59/:00/:01等）に
  //    起動された場合は、:02/:17/:32/:47 まで待機してから GitHub Actions を起動する
  const jstSec = Number(Utilities.formatDate(now, 'Asia/Tokyo', 's'));
  const rem15 = jstMin % 15;
  const minToTarget = (17 - rem15) % 15; // rem15が 14->3分, 0->2分, 1->1分
  const waitSec = minToTarget >= 1 && minToTarget <= 3 ? minToTarget * 60 - jstSec : 0;
  if (waitSec > 0) {
    Logger.log(
      '15分刻み更新待ちのため ' + waitSec + '秒待機して :02/:17/:32/:47 付近に起動します (現在 ' +
        jstHour + ':' + jstMin + ':' + jstSec + ')'
    );
    Utilities.sleep(waitSec * 1000);
  }

  Logger.log(targetDate + ' の開票対象を検知 → GitHub Actions を起動します');
  dispatchWorkflow(false);
}

/**
 * 5分おきトリガーの起点を「毎時 :02 / :07 / :12 / :17 ...」へ自動で揃え直すセットアップ関数
 * （GASエディタ上で関数選択から選んで1回「実行」すると、次の :02/:07 まで最大5分待機して登録します）
 */
function setupAlignedTrigger() {
  const now = new Date();
  const jstMin = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'm'));
  const jstSec = Number(Utilities.formatDate(now, 'Asia/Tokyo', 's'));

  const secInto5Min = (jstMin % 5) * 60 + jstSec;
  let waitSec = 125 - secInto5Min; // 5分周期の 2分05秒（:02:05, :07:05, ...）
  if (waitSec < 0) {
    waitSec += 300;
  }
  if (waitSec > 0) {
    Logger.log('次の :02 / :07 タイミングまで ' + waitSec + '秒待機してからトリガーを登録します...');
    Utilities.sleep(Math.min(waitSec, 299) * 1000);
  }

  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'triggerElectionUpdate') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  ScriptApp.newTrigger('triggerElectionUpdate').timeBased().everyMinutes(5).create();
  const registeredTime = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'HH:mm:ss');
  Logger.log('triggerElectionUpdate の5分おきトリガーを再登録しました (JST ' + registeredTime + ')');
}

/**
 * 公開サイトの latest.json から、指定日に未確定（final以外）の選挙があるか判定
 */
function hasPendingElectionOnDate(targetDate) {
  const props = PropertiesService.getScriptProperties();
  const dataUrl = props.getProperty('DATA_URL') || DEFAULT_DATA_URL;

  try {
    const res = UrlFetchApp.fetch(dataUrl + '?t=' + Date.now(), {
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) {
      Logger.log('latest.json 取得失敗 (' + res.getResponseCode() + ') -> 念のためスキップ');
      return false;
    }
    const json = JSON.parse(res.getContentText());
    const elections = json.elections || [];

    return elections.some(function (e) {
      return e.election_date === targetDate && e.status !== 'final';
    });
  } catch (err) {
    Logger.log('latest.json 解析エラー: ' + err.message);
    return false;
  }
}

/**
 * 日付・時間帯に関係なく手動で1回実行したいとき用（テスト・緊急時）
 */
function manualTriggerNow() {
  dispatchWorkflow(false);
}

function dispatchWorkflow(includeAll) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('GITHUB_TOKEN');
  const owner = props.getProperty('GITHUB_OWNER');
  const repo = props.getProperty('GITHUB_REPO');
  const workflowFile = 'update.yml';
  const ref = 'main';

  if (!token || !owner || !repo) {
    throw new Error('スクリプトプロパティ (GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO) を設定してください。');
  }

  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowFile}/dispatches`;
  const payload = {
    ref: ref,
    inputs: {
      include_all: includeAll ? 'true' : 'false',
    },
  };

  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  Logger.log('Status: ' + res.getResponseCode() + ' ' + res.getContentText());
}

/**
 * PR作成時のスマホGmail即時通知用 Webhook（ウェブアプリとしてデプロイ）
 */
function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) || '{}';
    const data = JSON.parse(raw);
    const props = PropertiesService.getScriptProperties();
    const expectedSecret = props.getProperty('NOTIFY_SECRET');

    if (!expectedSecret || data.secret !== expectedSecret) {
      return ContentService.createTextOutput(
        JSON.stringify({ ok: false, error: 'unauthorized' })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    const to = props.getProperty('NOTIFY_EMAIL') || Session.getEffectiveUser().getEmail();
    const subject = data.subject || '【選挙トラッカー】PR目検依頼';
    const prUrl = data.prUrl ? String(data.prUrl).trim() : '';
    let body = data.body ? String(data.body) : '';

    if (prUrl && body.indexOf(prUrl) === -1) {
      body = 'PR URL: ' + prUrl + '\n\n' + body;
    }
    if (!body) {
      body = '新しい選挙マスタのPull Requestが作成されました。内容を確認して問題なければMergeしてください。';
    }

    GmailApp.sendEmail(to, subject, body);
    return ContentService.createTextOutput(
      JSON.stringify({ ok: true })
    ).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: err.message })
    ).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Gmail送信権限の承認およびスマホ受信テスト用（初回にGASエディタから1回実行）
 */
function testNotifyEmail() {
  const props = PropertiesService.getScriptProperties();
  const to = props.getProperty('NOTIFY_EMAIL') || Session.getEffectiveUser().getEmail();
  GmailApp.sendEmail(
    to,
    '【テスト】地方選トラッカー PR通知テスト',
    'このメールが届けば、GASからのPR目検通知は正常に設定されています。'
  );
  Logger.log('テストメールを送信しました: ' + to);
}
