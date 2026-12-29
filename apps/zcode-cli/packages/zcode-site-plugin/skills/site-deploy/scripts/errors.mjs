// zcode-site 的错误与帮助文本：错误码到退出码和面向 Agent 的 message / hint 的映射（技术方案 5.8）。
// 和 zcode-site.mjs 一起随插件分发，零依赖。

// 与 api/openapi.yaml 的 x-cli-exit-code 一致。
const EXIT_BY_CODE = {
  3001: 1,
  3002: 3,
  3101: 2,
  3601: 1,
  3602: 1,
  3603: 4,
  3604: 4,
  3605: 3,
  3607: 3,
  3608: 3,
  3609: 1,
  3610: 3,
  3611: 1,
  3612: 3,
  3613: 4,
  3614: 1,
  2001: 4,
  2005: 4,
  2007: 4,
};

// 错误体不带提示文案（技术方案 5.8），面向 Agent 的 message / hint 在这里按 code 生成。
const MESSAGES = {
  3001: ["Invalid request", "Check the command arguments."],
  3002: [
    "Too many deployments in the last hour",
    "Wait and retry later; the limit is 10 deployments per hour.",
  ],
  // MaaS JWT 过期时 zcode-server 不按 free 放行，以免付费用户被降级（契约 0.13.0）。
  3101: [
    "The coding plan sign-in has expired",
    "Ask the user to sign in again, then retry.",
  ],
  3601: ["Site not found", "Run `zcode-site list` to see your sites, then pass --site <id>."],
  3602: [
    "Deployment not found",
    "Run `zcode-site status` to see the latest deployment of this site.",
  ],
  3603: [
    "The deployment cannot do this in its current state",
    "Start a new deployment with `zcode-site deploy`.",
  ],
  3604: [
    "The package upload is incomplete",
    "Run `zcode-site deploy` again to re-upload the package.",
  ],
  3605: [
    "Account quota exceeded",
    "New deployments are paused until the next period. Tell the user that upgrading their plan raises the limits; `zcode-site usage` shows the usage.",
  ],
  3607: [
    "The package is larger than 200MB",
    "Exclude build caches, source maps and dev dependencies from the stage, then deploy again.",
  ],
  3608: [
    "The current plan cannot hide the ZCode badge",
    "Free plans always show the badge; tell the user to upgrade to a paid plan, then run `zcode-site badge hide` again.",
  ],
  3609: ["This ZCode version is too old for Sites", "Ask the user to update ZCode."],
  3610: [
    "Another deployment is in progress",
    "Wait for it to finish (`zcode-site status --site <siteId>`), then retry.",
  ],
  // 名称和域名前缀在服务端过内容安全机审（契约 0.15.0）；只有名称不通过才报错，前缀不通过时服务端换成 site。
  3611: [
    "The site name did not pass content review",
    "Pick a different display name (--name for a new site, `zcode-site rename` for an existing one) and retry; nothing was created or renamed.",
  ],
  // 部署上线后过内容审核（契约 0.16.0）：人审驳回当前线上版本时站点被下线（offlineReason=review_rejected），用户不能自己改回上线。
  3612: [
    "The live version of this site was rejected by content review",
    "The site was taken offline and can't be brought back online with this version. Change the content and deploy again; a successful deploy puts the site back online.",
  ],
  // 访问统计即时查询 RUM 日志（契约 0.19.0）：查询失败、超时或排队已满。
  3613: ["Visit analytics are unavailable right now", "Retry in a minute."],
  // 改域名前缀时前缀过内容安全机审，不通过时不改（契约 0.19.0，与新建站点时换成 site 不同）。
  3614: [
    "The domain prefix did not pass content review",
    "Pick a different prefix and retry; the domain was not changed.",
  ],
  2001: ["Sites service error", "Retry later."],
  2005: ["Sites storage error", "Retry later."],
  2007: ["Sites upstream error", "Retry later."],
};

export class CliError extends Error {
  constructor(code, message, hint, exitCode, data) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.exitCode = exitCode;
    this.data = data;
  }
}

export function apiError(status, body) {
  if (status === 401) {
    return new CliError(
      "UNAUTHENTICATED",
      "The Sites credentials were rejected",
      "Ask the user to sign in again (or start a new session), then retry once.",
      2,
    );
  }
  const code = body?.code;
  const [message, hint] = MESSAGES[code] ?? [`Sites API error (HTTP ${status})`, "Retry later."];
  return new CliError(code ?? `HTTP_${status}`, message, hint, EXIT_BY_CODE[code] ?? 4, body?.data);
}

export function localError(code, message, hint) {
  return new CliError(code, message, hint, 1);
}

// 修复原因（2026-12-29）：帮助文本从 zcode-site.mjs 移到本模块，保持文本原样以控制单文件行数。
// ---------- 帮助文本 ----------

export const HELP = `zcode-site: deploy and manage ZCode Sites. Run it from the project root.

Output
  stdout: JSON, one object per line. deploy prints progress events first; the last line is the result.
  stderr on failure: one line {"error":{"code","message","hint","data"?}}. Follow hint.

Exit codes
  0  success
  1  bad arguments, a local file or stage problem, or SITE_NOT_SELECTED
  2  Sites credentials missing or rejected (not signed in, sign-in expired, or no credentials in this session)
  3  quota, rate or size limit, or another deployment in progress
  4  the deployment failed, or a server error

Local command (no sign-in, nothing is uploaded)
  check <stage-dir> [--port <n>]
      Run "bash start.sh" in the stage with PORT (default 13000) and a temporary DATA_DIR, wait
      up to 90 s for GET / below 500, then stop it.
      Result: {status: "live", httpStatus, log} - the site should answer 200.
              {status: "skipped", reason} - the stage can't run on this machine (Linux binaries on
              macOS/Windows, or no bash); run the app from its normal local environment instead.
      START_FAILED: data {reason, httpStatus?, log}.

Site commands
  deploy <stage-dir> [--new | --site <id>] [--name <name>] [--prefix <prefix>]
         [--allow-foreign-binaries] [--quiet]
      Pack the stage directory (its root becomes /app) and publish it. Packing runs first and
      checks the package contract: root start.sh with LF line endings, size, file count, path
      depth, reserved /.__zcode/, broken symlinks, .env files, dependencies present, and every
      native binary linux x86-64. It skips .git, .DS_Store, __pycache__ and .zcode-site.json.
      PACKAGE_CHECK_FAILED (exit 1): data.problems lists everything to fix; nothing was created
      or uploaded. Fix all of them, then deploy again.
      --allow-foreign-binaries: accept non-linux binaries; only after confirming each listed file
                is never loaded at runtime (e.g. prebuilt binaries for other platforms next to
                the linux-x64 one).
      Target site: --site <id>, else the site in .zcode-site.json, else with --new a new site.
      A new site is linked by writing .zcode-site.json; keep it and don't put it in the stage.
      --new is ignored (with a warning) when the project is already linked.
      Without --new or --site on an unlinked project: SITE_NOT_SELECTED if the account has sites,
      data.candidates [{id, name, url, status}]; ask the user, never pick one yourself.
      --name    display name of a new site, any language (default: directory name). A name that
                fails the server's content review gets 3611 and nothing is created.
      --prefix  domain prefix of a new site: 4-30 chars, lowercase a-z 0-9 and -. The domain is
                {prefix}-{4 random chars}. The server lowercases it, turns other characters into
                -, cuts it to 30 and falls back to "site" below 4 or when the prefix fails content
                review; a warning event says so.
                Ignored for an existing site; change its domain with \`prefix\`.
      --quiet   print only the result.
      Events: {event: "packed", packageBytes, unpackedBytes, files, linuxBinaries}, then
              {event: "site_created" | "warning" | "deployment_started" | "uploading" | "log" | "status", ...}
      Result: {siteId, deploymentId, status: "success", url}
      Failure (exit 4): code is the failed stage reason, data has {siteId, deploymentId, failure}.
        PACKAGE_INVALID  server preflight rejected the package; message names the file.
        WARMUP_FAILED    GET / got no answer below 500 within 90 s; read logs, run check.
        UPLOAD_TIMEOUT   deploy again.
        PUBLISH_FAILED, PUBLISH_TIMEOUT, INTERNAL  platform side; retry later.
      The previous live version keeps serving after a failed deployment.
  status [--site <id>]
      Result: {id, name, url, status, offlineReason?, region, badgeHidden, badgeVisible, multiInstance,
      currentDeployment, latestDeployment} (deployments: {id, status, createdAt, finishedAt, failure}).
      status: pending = never deployed successfully, the URL shows nothing yet; online = the URL
              serves currentDeployment; offline = taken offline. offlineReason review_rejected means
              content review rejected the live version and took the site offline: online gets 3612,
              change the content and deploy again. A redeploy keeps the site online
              on the old version. Deployment progress is latestDeployment.status: preparing,
              uploading, publishing or verifying means still running (it ends within about 10
              minutes) - wait and check again, don't redeploy.
  logs <deploymentId> [--site <id>] [--offset <n>]
      Result: {entries: [{stage, level, message, ts}], nextOffset}; pass nextOffset to read on.
  offline [--site <id>]   take the site offline; domain and records are kept. Result: as status.
  online [--site <id>]    bring it back; a site never deployed successfully stays pending, and one whose
          live version was rejected by content review gets 3612. Result: as status.
  rename [--site <id>] <name>   change the display name only; 3611 if it fails content review.
          Result: as status.
  badge hide|show [--site <id>]   hide or show the "ZCode" badge on the site. Only paid plans can
          hide it (usage.badgeRemovable); free plans get 3608. badgeHidden is the user's choice,
          badgeVisible whether the badge actually shows. Result: as status.
  instance single|multi [--site <id>]   single (default): all requests go to one instance, so
          memory and $DATA_DIR are shared by every request; at most 200 in flight, more get 429.
          multi: requests spread over several instances, nothing in memory or $DATA_DIR is shared;
          for stateless sites with heavy traffic. Takes effect without a redeploy (another region
          within 30 s). Result: as status (multiInstance).
  prefix <prefix> [--site <id>]   change the domain to {prefix}-{4 new random chars}. The prefix is
          normalized like --prefix but never falls back: fewer than 4 usable characters is an error,
          and a prefix that fails content review gets 3614. The old address stops working at once
          (no redirect) and may go to another site; visit analytics start over. Confirm with the
          user first. Updates .zcode-site.json. Result: as status, plus previousUrl.
  delete --site <id>   permanently delete the site: its address returns 404 at once and it can't
          be restored; this month's traffic and requests are not refunded. Needs an explicit
          --site; confirm with the user first. 3610 while a deployment is in progress. Removes
          .zcode-site.json when it points to this site.
          Result: {siteId, deleted: true, unlinked}.
  analytics [--site <id>] [--range 24h|7d|30d]   visit analytics (default 7d), from browsers that
          ran the page; bots excluded, a few minutes of delay. Waits up to about a minute while
          the server computes them (ANALYTICS_PENDING after that, retry later); 3613 = retry later.
          Result: {siteId, url, status: "ready", range, generatedAt, partial, summary: {pv, uv,
          avgDurationSeconds, bounceRate}, series: [{start, pv, uv}], pages, referrers, devices,
          regions: [{key, pv, share}]}. summary and the lists are null when there were no visits;
          a referrer key "" is direct or unknown. Counting restarts when the prefix changes.
  list    Result: {sites: [{id, name, url, status}]}
  usage   Account traffic, requests and storage against the plan; canDeploy and exceededReasons.
  help    this text.

Commands without --site use the site in .zcode-site.json. Numeric error codes come from the Sites
API (e.g. 3605 quota exceeded, 3610 another deployment in progress); their hint says what to do.`;
