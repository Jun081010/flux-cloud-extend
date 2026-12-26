import { parsePikPakShareUrl, PikPakError, type PikPakCredentials, type PikPakShareInfo } from "@/utils/pikpak";
import type { PikPakConsent } from "../protocol";
import { LOGIN_MESSAGE, type ShareContext, type PikPakRequestContext, type PikPakServiceDeps, PikPakServiceError } from "./model.ts";

export function normalizeConsent(value: unknown): PikPakConsent {
  return value === "allow" || value === "deny" ? value : "unknown";
}

export function isAuthError(error: unknown): boolean {
  if (error instanceof PikPakServiceError) return error.needsLogin;
  if (!(error instanceof PikPakError)) return false;
  if (error.status === 401 || error.status === 403) return true;
  return error.code === 16
    || error.code === 4121
    || error.code === 4122
    || error.code === 4126
    || /登录|unauthorized|invalid[_ ]?grant|token/i.test(error.message);
}

export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/https?:\/\/|access_token|refresh_token|authorization|cookie|pass_code|signature=/i.test(message)) {
    return "PikPak 请求失败，错误包含敏感信息。请刷新页面后重试。";
  }
  return message.slice(0, 300);
}

export function shouldRetryWithLogin(error: unknown): boolean {
  if (error instanceof PikPakServiceError) return error.retryAuth;
  if (isAuthError(error)) return true;
  if (error instanceof PikPakError) {
    if (error.status === 400 || error.status === 404) {
      return /prohibited|region|地区|地区限制/i.test(error.message);
    }
    return false;
  }
  return false;
}

export function normalizedShareInfo(info: PikPakShareInfo): { token: string } {
  const status = typeof info.share_status === "string" ? info.share_status : "OK";
  const statusText = typeof info.share_status_text === "string" ? info.share_status_text : "";
  if (status === "PASS_CODE_EMPTY") {
    throw new PikPakServiceError("该 PikPak 分享需要提取码，请把提取码一起拖到悬浮球。");
  }
  if (status === "PASS_CODE_ERROR") {
    throw new PikPakServiceError("PikPak 分享提取码不正确。");
  }
  if (status !== "OK" && status !== "") {
    if (/PROHIBITED|REGION/i.test(status)) {
      throw new PikPakServiceError(
        statusText || "当前网络地区无法匿名访问该分享，可登录后重试。",
        { retryAuth: true },
      );
    }
    if (/NOT_FOUND|NOTFOUND|DELETED|EXPIRED|INVALID|CANCEL/i.test(status)) {
      throw new PikPakServiceError(statusText || `PikPak 分享状态异常：${status}`);
    }
    throw new PikPakServiceError(
      statusText || `PikPak 分享状态异常：${status}`,
      { retryAuth: true },
    );
  }
  return { token: typeof info.pass_code_token === "string" ? info.pass_code_token : "" };
}

export class ShareSession {
  private readonly deps: PikPakServiceDeps;

  constructor(deps: PikPakServiceDeps) {
    this.deps = deps;
  }

  async withShareContext<T>(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    context: PikPakRequestContext,
    task: (share: ShareContext, listing?: PikPakRequestContext["listing"]) => Promise<T>,
  ): Promise<T> {
    // 发布首包后锁定浏览会话，后续失败保留已读项，由用户开始一次新的读取。
    const output = context.listing;
    let published = false;
    const listing: PikPakRequestContext["listing"] = output && {
      signal: output.signal,
      publish(page) {
        published = true;
        output.publish(page);
      },
    };
    let anonymousError: unknown;
    try {
      return await task(await this.getShareContext(parsed, undefined, context), listing);
    } catch (error) {
      anonymousError = error;
      if (!shouldRetryWithLogin(error)) throw error;
      if (published) throw new PikPakServiceError("目录读取期间登录状态变化，请重新读取。");
    }
    const credentials = await this.readCredentials(context.tabId, context.listing?.signal);
    if (!credentials.accessToken) {
      if (anonymousError instanceof PikPakServiceError && anonymousError.retryAuth) {
        throw new PikPakServiceError(anonymousError.message, { needsLogin: true });
      }
      if (isAuthError(anonymousError)) throw new PikPakServiceError(LOGIN_MESSAGE, { needsLogin: true });
      throw anonymousError;
    }
    try {
      return await task(await this.getShareContext(parsed, credentials, context), listing);
    } catch (error) {
      if (isAuthError(error)) throw new PikPakServiceError(LOGIN_MESSAGE, { needsLogin: true });
      throw error;
    }
  }

  async getShareContext(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    credentials: PikPakCredentials | undefined,
    context: PikPakRequestContext,
  ): Promise<ShareContext> {
    context.job?.signal.throwIfAborted();
    context.listing?.signal.throwIfAborted();
    const client = this.deps.createClient(credentials, context.listing?.signal ?? context.job?.signal);
    const info = await client.getShareInfo({
      shareId: parsed.shareId,
      passCode: parsed.passCode,
    });
    const { token } = normalizedShareInfo(info);
    return {
      client,
      shareId: parsed.shareId,
      passCodeToken: token,
      authenticated: !!credentials?.accessToken,
      ...(credentials?.userId ? { accountId: credentials.userId } : {}),
    };
  }

  async readCredentials(tabId: number, signal?: AbortSignal): Promise<PikPakCredentials> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const credentials = await this.deps.readCredentials(tabId);
        if (credentials.accessToken) {
          return {
            accessToken: credentials.accessToken,
            ...(credentials.userId ? { userId: credentials.userId } : {}),
          };
        }
      } catch {
        /* 页面尚未就绪时重试；错误中可能含页面信息，不记录。 */
      }
      signal?.throwIfAborted();
      if (attempt < 2) await this.deps.sleep(500);
    }
    return {};
  }
}
