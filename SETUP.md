# 本番公開セットアップ手順書（初心者向けステップバイステップガイド）

この資料は、作成した「地方選 開票速報トラッカー」を**無料・安全・スマホ閲覧可能**な状態でインターネット公開し、開票当日に自動更新されるようにするための手順書です。

上から順番に進めてください。途中でつまずいたら、その画面のスクリーンショットやエラー文をそのままチャットに貼って聞いてください！

---

## 全体の仕組み（使うサービスはすべて無料枠）

1. **GitHub（コードとデータの保管・自動更新の実行）**
   * あなたのコードを非公開（Private）で保管し、開票データを定期取得します。
2. **Cloudflare Pages（スマホで見るWebページの公開）**
   * GitHubの `docs/` フォルダをそのままWebサイトとして公開します。
   * **転送量（アクセス数）が無制限で無料**なので、URLが広く共有されても課金されません。
3. **Google Apps Script / GAS（10〜15分おきの目覚まし時計）**
   * 開票時間帯（20:00〜翌2:59）だけ、10〜15分おきにGitHubの更新処理を呼び出します。

---

## ステップ1：GitHubにリポジトリを作ってアップロード（push）する

### 1-1. GitHubで新しいリポジトリを作成
1. [GitHub](https://github.com/) にログインします。
2. 右上の **`+`** マーク → **`New repository`** をクリックします。
3. 以下のように入力します：
   * **Repository name**: `election-tracker`（好きな名前でOK）
   * **Visibility**: **`Private`**（非公開）を選択
   * ※ `Add a README file` などのチェックボックスは**すべてオフのまま**にします。
4. 緑色の **`Create repository`** ボタンを押します。
5. 作成された画面に表示される `https://github.com/あなたのID/election-tracker.git` をコピーしておきます。

### 1-2. パソコンからGitHubへアップロード（push）
PowerShell（またはターミナル）を開き、以下の3行を順番に実行します（2行目のURLは自分のものに置き換えてください）。

```powershell
cd C:\Users\onsok\.gemini\antigravity\scratch\election-tracker
git remote add origin https://github.com/あなたのID/election-tracker.git
git push -u origin main
```

GitHubのページを再読み込みして、ファイル一覧が表示されれば **ステップ1完了** です！

### 1-3. GitHub Actionsの書き込み権限を確認（重要）
GitHub Actionsが自動で `latest.json` を書き換えて保存できるように確認します。
1. GitHubリポジトリの上部タブ **`Settings`** をクリック。
2. 左メニューの **`Actions`** → **`General`** をクリック。
3. 下の方にある **Workflow permissions** で、**`Read and write permissions`** にチェックが入っていることを確認（入っていなければ変更して **`Save`**）。

---

## ステップ2：Cloudflare Pages でWebページを公開する

1. [Cloudflare Dashboard](https://dash.cloudflare.com/) にログインします（アカウントがない場合は無料で作成）。
2. 左メニューの **`Workers & Pages`** をクリックし、右上の青い **`Create application`** を押します。
3. 画面一番下にある **`Continue to Pages`** をクリックします（※ 上の Workers ではなく **Pages** を選ぶことで、アカウント名が入らない綺麗な `*.pages.dev` URL になります）。
4. **`Connect to Git`** でGitHubアカウントと連携し、ステップ1で作った **`election-tracker`** リポジトリを選択して **`Begin setup`** を押します。
5. ビルド設定の画面で、以下のように入力します：
   * **Project name**: 好きなURL用の名前（例: `election-tracker-dpfp` → `https://election-tracker-dpfp.pages.dev` になります）
   * **Production branch**: `main`
   * **Framework preset**: `None`（なし）
   * **Build command**: **空欄のまま**
   * **Build output directory**: **`docs`**（重要！半角小文字で `docs`）
6. **`Save and Deploy`** をクリックします。
7. 30秒〜1分ほど待つと完了し、発行された `https://〇〇.pages.dev` をスマホやPCで開いて表示されれば **ステップ2完了** です！

> **ポイント**: 今後、GitHubの `docs/data/latest.json` が更新されると、Cloudflare Pages が自動で検知して数十秒以内にWebページを最新化してくれます。

---

## ステップ3：GAS（Google Apps Script）から定期更新できるようにする

GitHub Actions標準のタイマーは遅延しやすいため、GASから10〜15分おきに呼び出します。

### 3-1. GitHubで専用パスワード（トークン）を発行する
GASがGitHub Actionsを起動するための鍵（Fine-grained PAT）を作ります。
1. GitHub右上の自分のアイコン → **`Settings`**（リポジトリではなくアカウント全体の設定）をクリック。
2. 左メニューの一番下 **`Developer settings`** → **`Personal access tokens`** → **`Fine-grained tokens`** をクリック。
3. **`Generate new token`** をクリックし、以下を設定します：
   * **Token name**: `election-tracker-gas`
   * **Expiration**: `90 days` など（2027年統一地方選のときは期限を確認）
   * **Repository access**: **`Only select repositories`** を選び、**`election-tracker`** を選択
   * **Permissions → Repository permissions**:
     * **`Actions`** を **`Read and write`** に変更
     * （他の項目はそのままでOK）
4. 一番下の **`Generate token`** を押します。
5. 表示された `github_pat_...` で始まる文字列を**必ずコピーして控えます**（画面を閉じると二度と見られません）。

### 3-2. GASプロジェクトを作成してコードを貼る
1. [Google Apps Script](https://script.google.com/) を開き、左上の **`新しいプロジェクト`** をクリック。
2. プロジェクト名（左上「無題のプロジェクト」）を `選挙開票トラッカー自動更新` などに変更。
3. エディタに最初から入っている `function myFunction() {}` をすべて消去し、このフォルダ内の **`gas/trigger.gs`** の中身をすべてコピー＆ペーストして保存（`Ctrl + S`）。

### 3-3. GASにトークン等の設定値（スクリプトプロパティ）を登録する
1. GAS画面の左メニューにある歯車アイコン **`プロジェクトの設定`** をクリック。
2. 一番下の **スクリプト プロパティ** で **`スクリプト プロパティを追加`** を押し、以下の3つを登録して **`スクリプト プロパティを保存`** を押します：

| プロパティ | 値（例） |
| :--- | :--- |
| `GITHUB_TOKEN` | 3-1でコピーした `github_pat_...` |
| `GITHUB_OWNER` | あなたのGitHubユーザー名（例: `fkzwyuki`） |
| `GITHUB_REPO` | `election-tracker` |

### 3-4. 手動テスト実行（ちゃんと動くか確認）
1. 左メニューの **`エディタ`**（`< >` アイコン）に戻ります。
2. 上部のツールバーで、実行する関数を **`manualTriggerNow`** に切り替えて **`実行`** を押します。
   * 初回のみ「Google hasn't verified this app」と出ます → 左下の **`Advanced`** → **`Go to 選挙開票トラッカー自動更新 (unsafe)`** → **`Allow`（許可）** をクリック。
3. 下部の実行ログに **`Status: 204`** と出れば成功です！
4. GitHubリポジトリの **`Actions`** タブを開き、`Update Election Results` が実行されて緑色のチェックが付けば **連携成功** です！

### 3-5. 10分〜15分おきの自動タイマー（トリガー）を設定する
1. GAS画面の左メニューにある時計アイコン **`トリガー`** をクリック。
2. 右下の **`トリガーを追加`** を押し、以下のように設定します：
   * **実行する関数を選択**: `triggerElectionUpdate`
   * **イベントのソースを選択**: `時間主導型`
   * **時間ベースのトリガーのタイプを選択**: `分ベースのタイマー`
   * **時間の間隔を選択（分）**: **`10分おき`** または **`15分おき`**
3. **`保存`** をクリックすれば **ステップ3完了** です！

> **安心ポイント（トリガーは付けっぱなしでOK！）**:
> `triggerElectionUpdate` は公開サイトの `latest.json` を自動参照し、**「投開票日の 20:00〜翌2:59」かつ「まだ確定（`final`）していない選挙があるとき」だけ** GitHub Actions を起動します。選挙のない日（平日・週末問わず）や全選挙区が確定した後は自動でスキップするため、トリガーを止め忘れても無駄な実行は起きません（離島の平日投票日なども自動対応します）。

---

## ステップ4：開票当日（2026/11/22 鳥取市議選）のチェック

1. **20:00〜21:00頃**、鳥取市選管のページ（`https://www.city.tottori.lg.jp/page/42131.html`）に「開票速報」へのリンクが公開されます。
2. 公開後10〜15分ほど待って（またはGASの `manualTriggerNow` を手動実行して）、スマホの公開ページを確認します。
3. **もし自動で拾えなかった場合（PDF形式・別サイトの速報だった場合など）**：
   * 公開された速報ページのURLをチャットに貼って「鳥取の速報URLがこれでした」と教えてください。
   * すぐに抽出ルールを調整して更新します！

---

## ステップ5：来週以降の運用（AI自動チェック ＋ スマホ通知 ＋ 1タップ承認）

* **GASの定期トリガー操作は不要です**（トリガーは付けっぱなしのままで自動休眠します）。
* 毎週 **水曜 20:00** にAIが国民民主党HP（`https://new-kokumin.jp/election-local`）の公式PDFを直接読み込んでチェックし、今週末〜直近の選挙があれば **GitHub の Pull Request（PR）** を自動作成します。

### 5-1. 初回だけの事前確認（PC：GitHub CLI）
AIが自動でPRを作れるよう、`gh`（GitHub CLI）にログイン済みか1回だけ確認します：
```powershell
gh auth status
```
未ログインの場合は `gh auth login` を実行してログインしてください（スマホには **GitHub公式アプリ** を入れておくとPRリンクを1タップで開けて便利です）。

### 5-2. スマホへ即時メール通知するためのGAS設定（初回のみ・2分）
GitHubの仕様上、自分のアカウントで作成したPRにはプッシュ／メール通知が届きません。そこで、GAS経由でGmailに数秒で目検依頼メールが届くように設定します。

1. 最新の **`gas/trigger.gs`** の中身をすべてコピーし、GASエディタに上書き貼り付けして保存（`Ctrl + S`）。
2. GAS画面の歯車アイコン **`プロジェクトの設定`** → **スクリプト プロパティ** に以下を追加して保存：
   * **`NOTIFY_SECRET`**: 任意の英数字パスワード（例：`senkyo-notify-2026` など自分で決めた文字列）
   * **`NOTIFY_EMAIL`**: （任意）通知先メールアドレス（空欄または未登録なら自分のGmail宛てに届きます）
3. GASエディタ上部の関数一覧から **`testNotifyEmail`** を選んで **`実行`** をクリック：
   * 初回のみ「権限を確認」ポップアップが出るので、Gmail送信権限を許可します。
   * スマホのGmailに「【テスト】地方選トラッカー PR通知テスト」が届けばOK！
4. GAS画面右上の青い **`デプロイ`** ボタン → **`新しいデプロイ`** をクリック：
   * 種類の選択（歯車アイコン）→ **`ウェブアプリ`** を選択
   * **次のユーザーとして実行**: **`自分`**
   * **アクセスできるユーザー**: **`全員`**（※ `NOTIFY_SECRET` が一致しないとメール送信されないため安全です）
   * **`デプロイ`** を押し、表示された **ウェブアプリ URL**（`https://script.google.com/macros/s/.../exec`）をコピーします。
5. パソコンの `election-tracker` フォルダで **`.env.local.example`** を **`.env.local`** という名前でコピー（または作成）し、2行に実値を貼り付けます：
   ```text
   GAS_NOTIFY_URL=コピーしたウェブアプリURL
   GAS_NOTIFY_SECRET=手順2で設定したNOTIFY_SECRET
   ```
   ※ `.env.local` は `.gitignore` に入っているため、Publicリポジトリへpushしても外部に公開されません。

### 5-3. 毎週のルーチン（スマホだけで完結！）
1. 水曜 20:00 以降、該当選挙がある週だけ **スマホのGmailに数秒でPR通知メール** が届きます（該当選挙がない週はPRもメールも飛びません）。
2. メール内のPRリンクをタップしてGitHub（アプリまたはブラウザ）を開き、**「登録内容」と「エビデンスURL（政党HP・選管HP等）」** を目検します。
3. 問題なければスマホ画面下の緑ボタン **`Merge pull request`** を1タップ！
4. マージと同時に GitHub Actions が自動実行され、公開サイトと GAS の監視対象日が自動で最新化されます。

### （補足）手動で `config/elections.json` を編集して反映する場合
PCから直接マスタを書き換えたときは、以下で反映します（GitHub Actionsが `latest.json` を自動更新しているため、push前に `git pull --rebase` を実行します）：
```powershell
cd C:\Users\onsok\.gemini\antigravity\scratch\election-tracker
git pull --rebase
git push
```

---

## スマホからの緊急レスキュー手順（GitHub集約版）

開票日の夜、PCを開かずに **スマホの GitHub 公式アプリ（またはブラウザ）だけ** で開票速報URLの補正・再取得・PR作成まで行うための仕組みです。状況に合わせて2つの機能を使い分けられます。

### 事前設定（初回1回だけ）
Issueから自動で Pull Request（PR）を作成できるようにするため、GitHubで以下を1回だけオンにしてください：
1. リポジトリの **`Settings`** → 左メニュー **`Actions`** → **`General`** を開く。
2. 下部の **Workflow permissions** で **`Allow GitHub Actions to create and approve pull requests`** にチェックを入れて **`Save`**。
   * ※ 未設定のままでも、ワークフローは自動で補正ブランチを push し、**1タップでPR作成できる Compare URL** をIssueに返信します。

### 機能①：URL即時補正＆反映（`Rescue Election URL`）
「速報URLが分かっているので、今すぐ本番サイトに反映したい」ときに使います（PR確認なしで即時反映）。
1. GitHub の **`Actions`** タブ → **`Rescue Election URL`** を選択。
2. **`Run workflow`** をタップし、必要な項目を入力して実行：
   * **`municipality`**（必須）: 対象自治体名または選挙ID（例：`八千代`）
   * **`results_url`**（任意）: 開票速報ページの直接URL（HTML/PDF）。空欄なら再取得のみ
   * **`add_alias`**（任意）: 注目候補に追加する別表記・通称名（カンマ区切り可）
   * **`clear_results_url`**（任意）: チェックすると `results_url` をクリアして自動探索モードに戻す
3. ライブ取得テストが正常（`error` 以外）に通過した場合のみ、`config/elections.json` と `docs/data/latest.json` が同時更新され、数十秒で本番サイトへ反映されます（失敗時はどちらも書き換えません）。

### 機能②：Issue 投下 → 自動診断＆PR作成（`Issue Rescue Assistant`）
「ざっくり状況を伝えて、AIに診断・テスト・PR作成まで任せたい」ときに使います。
1. GitHub の **`Issues`** タブ → **`New issue`** をタップ。
2. タイトル・本文に普段の言葉で書いて投稿します：
   * 例タイトル: `八千代が取れない`
   * 例本文: `八千代市の速報URLは https://www.city.yachiyo.lg.jp/soshiki/53/90028.html です。`
3. 数十秒後に GitHub Actions が自動で以下を実行し、Issueにコメントを返信します：
   * 本文から対象選挙・URL・別表記などの意図を抽出（`gemini-3.5-flash-lite`、失敗時はルール抽出に自動フォールバック）
   * ライブ取得テストを実行し、**注目候補の順位・得票数・開票率** をスマホ向けに整理して報告
   * エラー / 開票前だった場合は、ページのHTML診断（HTTP状態・表数・PDF候補・リンク候補）もあわせて表示
   * 変更がありテスト通過した場合は `config/elections.json` だけの補正PRを作成（または1タップCompare URLを返信）
4. 内容が正しければ **`Merge pull request`** を1タップ。マージすると `Update Election Results` が自動起動して本番サイトへ反映されます。
   * ※ 同じIssueにコメントで追加のURLや別表記を返信しても、自動で再診断します。

> **セキュリティ保護**: 両ワークフローは `github.actor == 'fkzwyuki'` のみ実行され、指定URLに対しても内部IP / `localhost` 等を拒否する検証（SSRF対策）が入っています。
