import type { JSX } from "preact";
import { signal } from "@preact/signals";
import "./components.css";

interface ToastState {
  id: number;
  msg: string;
  kind: "info" | "success" | "error";
}

const current = signal<ToastState | null>(null);
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/**
 * 底层错误（Native Messaging 端口断开等）不能原样显示在界面。
 * 这里做最后一道兜底，保证任何调用方直接把 message 交给 showToast 时，
 * 用户看到的也是可操作的中文提示。
 */
function userFacingMessage(msg: string): string {
  const lower = msg.trim().toLowerCase();
  if (
    lower === "port disconnected" ||
    lower === "timeout" ||
    lower === "app_not_running" ||
    lower === "native_delivery_uncertain_port_disconnected" ||
    lower === "native_delivery_uncertain_timeout" ||
    lower === "native_delivery_uncertain_app_not_running" ||
    lower.startsWith("native_delivery_uncertain_")
  ) {
    return "下载桥已断开或响应超时，任务是否送达无法确认。为避免重复任务，本次未自动重发；请检查 FluxDown 任务列表后再手动重试。";
  }
  return msg;
}

/** 全局提示，2000 ms 自动消失；需在页面树中挂一个 <ToastHost />。 */
export function showToast(msg: string, kind: ToastState["kind"] = "info"): void {
  const id = ++seq;
  current.value = { id, msg: userFacingMessage(msg), kind };
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    if (current.value?.id === id) current.value = null;
  }, 2000);
}

export function ToastHost(): JSX.Element | null {
  const toast = current.value;
  if (!toast) return null;
  return (
    <div class={`fd-toast fd-toast-${toast.kind}`} role="status" key={toast.id}>
      {toast.msg}
    </div>
  );
}
