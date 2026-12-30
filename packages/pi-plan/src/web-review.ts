import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ReviewEntry, ReviewStage } from "./state.ts";

const execFileAsync = promisify(execFile);

let cachedMermaidBundle: Buffer | null | undefined;
function loadMermaidBundle(): Buffer | undefined {
  if (cachedMermaidBundle !== undefined) return cachedMermaidBundle ?? undefined;
  try {
    const req = createRequire(import.meta.url);
    cachedMermaidBundle = readFileSync(req.resolve("mermaid/dist/mermaid.min.js"));
    return cachedMermaidBundle;
  } catch {
    cachedMermaidBundle = null;
    return undefined;
  }
}

let cachedReviewAssets: { template: string; css: string; js: string } | undefined;
function loadReviewAssets(): { template: string; css: string; js: string } {
  if (!cachedReviewAssets) {
    cachedReviewAssets = {
      template: readFileSync(new URL("./web-review-assets/template.html", import.meta.url), "utf8"),
      css: readFileSync(new URL("./web-review-assets/review.css", import.meta.url), "utf8"),
      js: readFileSync(new URL("./web-review-assets/review.js", import.meta.url), "utf8"),
    };
  }
  return cachedReviewAssets;
}

function hasMermaidBlocks(markdown: string): boolean {
  return /^\s*```mermaid(?:\s|$)/im.test(markdown);
}

export interface ReviewSessionInput {
  stage: ReviewStage;
  round: number;
  title: string;
  goal: string;
  docPath: string;
  markdown: string;
  scope?: string;
  milestones?: string[];
  decisions?: string[];
  history?: ReviewEntry[];
  collaborationNotice?: string;
  diffText?: string;
  riskSummary?: string;
  closeSummary?: string;
  hasCloseConflicts?: boolean;
  allowCodeOnlyApprove?: boolean;
  allowDesignOnly?: boolean;
  allowStrict?: boolean;
}

export type WebReviewDecision =
  | { status: "approved"; note?: string; strict?: true }
  | { status: "approved_code_only"; note?: string }
  | { status: "design_only"; note?: string }
  | { status: "rejected"; reason: string }
  | { status: "cancelled" };

export interface WebReviewServer {
  url: string;
  token: string;
  decision: Promise<WebReviewDecision>;
  close: () => Promise<void>;
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("无效的 JSON 请求体"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("JSON 解析失败"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderReviewHtml(
  input: ReviewSessionInput,
  token: string,
  opts?: { mermaidScriptUrl?: string },
): string {
  const stageLabel =
    input.stage === "design" ? "技术方案审核" : input.stage === "plan" ? "实施计划审核" : "代码交付验收";
  const stageClass =
    input.stage === "design" ? "stage-design" : input.stage === "plan" ? "stage-plan" : "stage-acceptance";
  const pageTitle = `${escapeHtml(stageLabel)} · ${escapeHtml(input.title)} (第 ${input.round} 轮)`;
  const payload = escapeJsonForScript({ ...input, token, stageLabel });
  const mermaidScriptTag = opts?.mermaidScriptUrl
    ? `\n  <script src="${escapeHtml(opts.mermaidScriptUrl)}"></script>`
    : "";
  const { template, css, js } = loadReviewAssets();

  return template
    .replace("{{PAGE_TITLE}}", () => pageTitle)
    .replace("{{STAGE_CLASS}}", () => stageClass)
    .replace("{{INLINE_CSS}}", () => css)
    .replace("{{REVIEW_DATA_JSON}}", () => payload)
    .replace("{{MERMAID_SCRIPT_TAG}}", () => mermaidScriptTag)
    .replace("{{INLINE_JS}}", () => js);
}

export async function startWebReviewServer(input: ReviewSessionInput): Promise<WebReviewServer> {
  const token = randomBytes(24).toString("hex");
  const mermaidBundle = hasMermaidBlocks(input.markdown) ? loadMermaidBundle() : undefined;
  const mermaidScriptUrl = mermaidBundle ? `/assets/mermaid.min.js?token=${token}` : undefined;
  const html = renderReviewHtml(input, token, { mermaidScriptUrl });
  let settled = false;
  let resolveDecision!: (value: WebReviewDecision) => void;
  const decision = new Promise<WebReviewDecision>((resolve) => {
    resolveDecision = resolve;
  });

  const finish = (value: WebReviewDecision) => {
    if (settled) return;
    settled = true;
    resolveDecision(value);
  };

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && reqUrl.pathname === "/") {
        const qToken = reqUrl.searchParams.get("token") ?? "";
        if (!safeTokenEqual(qToken, token)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden: invalid review token");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/assets/mermaid.min.js") {
        const qToken = reqUrl.searchParams.get("token") ?? "";
        if (!safeTokenEqual(qToken, token)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden: invalid review token");
          return;
        }
        if (!mermaidBundle) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Mermaid bundle unavailable");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "private, max-age=3600",
          "Content-Length": mermaidBundle.length,
        });
        res.end(mermaidBundle);
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/decision") {
        const body = await readJsonBody(req);
        const bodyToken = typeof body.token === "string" ? body.token : "";
        if (!safeTokenEqual(bodyToken, token)) {
          sendJson(res, 403, { error: "无效的审核令牌" });
          return;
        }
        const verdict = body.verdict;
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        const strict = verdict === 'approved_strict' && input.stage === 'plan' && input.allowStrict;
        if (verdict === "approved" || strict) {
          sendJson(res, 200, { ok: true });
          finish({ status: "approved", ...(strict ? { strict: true } : {}), ...(reason ? { note: reason } : {}) });
          return;
        }
        if (verdict === "design_only" && input.stage === "design" && input.allowDesignOnly) {
          sendJson(res, 200, { ok: true });
          finish({ status: "design_only", ...(reason ? { note: reason } : {}) });
          return;
        }
        if (verdict === "approved_code_only" && input.stage === "acceptance" && input.allowCodeOnlyApprove) {
          sendJson(res, 200, { ok: true });
          finish({ status: "approved_code_only", ...(reason ? { note: reason } : {}) });
          return;
        }
        if (verdict === "rejected") {
          if (!reason) {
            sendJson(res, 400, { error: "审核不通过时请填写具体原因" });
            return;
          }
          sendJson(res, 200, { ok: true });
          finish({ status: "rejected", reason });
          return;
        }
        if (verdict === "cancelled") {
          sendJson(res, 200, { ok: true });
          finish({ status: "cancelled" });
          return;
        }
        sendJson(res, 400, { error: "无效的审核结果" });
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/?token=${token}`;

  const close = async () => {
    finish({ status: "cancelled" });
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  };

  return { url, token, decision, close };
}

export async function openReviewInBrowser(url: string): Promise<void> {
  if (process.env.PI_PLAN_REVIEW_NO_OPEN === "1") return;
  if (process.platform === "darwin") {
    await execFileAsync("open", [url]);
    return;
  }
  if (process.platform === "win32") {
    await execFileAsync("cmd", ["/c", "start", "", url]);
    return;
  }
  await execFileAsync("xdg-open", [url]);
}

export async function runWebReview(
  ctx: ExtensionContext,
  input: ReviewSessionInput,
  opts?: { openUrl?: (url: string) => Promise<void> },
): Promise<WebReviewDecision> {
  const srv = await startWebReviewServer(input);
  const openUrl = opts?.openUrl ?? openReviewInBrowser;
  let openError: string | undefined;
  try {
    await openUrl(srv.url);
  } catch (err) {
    openError = err instanceof Error ? err.message : String(err);
  }

  const stageLabel =
    input.stage === "design" ? "技术方案" : input.stage === "plan" ? "实施计划" : "代码交付验收";

  try {
    if (ctx.hasUI && ctx.mode === "tui") {
      return await ctx.ui.custom<WebReviewDecision>(
        (tui, theme, _kb, done) => {
          let closed = false;
          const finish = (value: WebReviewDecision) => {
            if (closed) return;
            closed = true;
            done(value);
          };
          void srv.decision.then(finish);
          const onAbort = () => finish({ status: "cancelled" });
          ctx.signal?.addEventListener("abort", onAbort, { once: true });

          return {
            render(width: number) {
              const pad = (line: string) => {
                const truncated = truncateToWidth(line, Math.max(20, width - 2));
                const rest = Math.max(0, width - visibleWidth(truncated));
                return truncated + " ".repeat(rest);
              };
              const lines = [
                theme.bold(`网页人工审核 · ${stageLabel}（第 ${input.round} 轮）`),
                `文档：${input.docPath}`,
                `地址：${srv.url}`,
                ...(openError ? [theme.fg("warning", `自动打开浏览器失败（${openError}），请手动打开上方链接`)] : []),
                input.hasCloseConflicts ? "选择结项后请返回 Pi 处理归档冲突并确认最终动作。" : "请在浏览器中阅读文档并选择审核结果，结果会自动回传。",
                theme.fg("muted", "快捷键：o 重新打开浏览器 · Esc 取消等待并保持只读"),
              ];
              return lines.map(pad);
            },
            handleInput(data: string) {
              if (data === "\x1b" || data === "\x03") {
                finish({ status: "cancelled" });
                return;
              }
              if (data === "o" || data === "O") {
                void openUrl(srv.url).catch(() => {});
                tui.requestRender();
              }
            },
            invalidate() {},
          };
        },
        { overlay: false },
      );
    }

    if (ctx.signal?.aborted) return { status: "cancelled" };
    return await new Promise<WebReviewDecision>((resolve) => {
      const onAbort = () => resolve({ status: "cancelled" });
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      void srv.decision.then((res) => {
        ctx.signal?.removeEventListener("abort", onAbort);
        resolve(res);
      });
    });
  } finally {
    await srv.close();
  }
}
