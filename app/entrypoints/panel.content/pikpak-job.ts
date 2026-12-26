import type { Browser } from "wxt/browser";
import type { PikPakJobMessage, PikPakPageRequest, PikPakPageResult, PikPakProgress } from "@/background/protocol";

export function progressLabel(p: PikPakProgress): string {
  if (p.stage === "directory") return p.done ? `已读取 ${p.done} 页，正在核对目录` : "正在读取分享目录";
  const label = { verify: "校验原件", restore: "转存并核对原件", send: "提交任务" }[p.stage];
  const waiting = p.stage === "verify" ? [p.details && `详情 ${p.details}`, p.probing && `原件 ${p.probing}`].filter(Boolean).join(" · ") : "";
  return `${label} ${p.done} / ${p.total ?? "…"}` + (waiting ? `（${waiting}）` : "");
}

export function receiptLabel(result: PikPakPageResult): string {
  const parts = [`已提交 ${result.sent ?? 0}`, `失败 ${result.failed ?? 0}`];
  if (result.pendingConfirmation) parts.push(`其中 ${result.pendingConfirmation} 项待桌面确认`);
  if (result.uncertainCount) parts.push(`待核对 ${result.uncertainCount}`);
  if (result.notSent) parts.push(`未发送 ${result.notSent}`);
  return parts.join(" · ");
}

// 连接由本次操作持有，收起面板不影响任务。中断时不得自动重发。
export function startJob(
  connect: () => Browser.runtime.Port,
  request: PikPakPageRequest,
  update: (progress: PikPakProgress) => void,
  idleMs = 90_000,
) {
  let stop = () => {};
  let dispose = () => {};
  const result = new Promise<PikPakPageResult>(resolve => {
    let port: Browser.runtime.Port;
    let closed = false;
    let stopping = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (receipt: PikPakPageResult) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try { port?.disconnect(); } catch { /* 扩展已重载 */ }
      resolve(receipt);
    };
    const interrupted = () => finish({
      ok: false, deliveryUncertain: true, error: "回执中断，请先核对 FluxDown 任务，避免重复提交。",
    });
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(interrupted, idleMs);
    };
    stop = () => {
      if (stopping || closed) return;
      stopping = true;
      try { port.postMessage({ type: "stop" }); } catch { interrupted(); }
    };
    // 切页或卸载后不再有接收者，立即释放端口和计时器。手动停止仍等待在途回执。
    dispose = () => { stop(); interrupted(); };
    try {
      port = connect();
      port.onDisconnect.addListener(interrupted);
      port.onMessage.addListener((message: PikPakJobMessage) => {
        if (closed) return;
        if (message.type === "end") return finish(message.result);
        if (!stopping && message.type === "progress") {
          arm();
          update(message.progress);
        }
      });
      arm();
      port.postMessage({ type: "start", request });
    } catch { interrupted(); }
  });
  return { result, stop, dispose };
}
