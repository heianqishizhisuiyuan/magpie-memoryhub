import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// 只调用桌面入口，不把登录地址或密钥传给启动器。
export async function showMagpie(launch = spawn) {
  if (process.env.MAGPIE_WEB_URL || process.env.SSH_CONNECTION) return;
  if (process.platform !== "win32" && process.platform !== "darwin") return;
  // 先让浏览器处理成功响应和关闭标签页，避免切换标签时再次抢回焦点。
  await delay(150);
  let command, args = [];
  if (process.platform === "win32") {
    try {
      const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const script = readFileSync(new URL("./focus-windows.ps1", import.meta.url), "utf8");
      const helper = launch(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, stdio: "ignore", timeout: 3000,
      });
      const [code] = await once(helper, "close");
      // 已在前台或系统拒绝切换时，不再重复启动应用。
      if (code === 0 || code === 3 || code === null) return;
    } catch { /* 无法使用窗口助手时，回退到应用入口。 */ }
    if (!process.env.LOCALAPPDATA) return;
    command = path.basename(process.execPath).toLowerCase() === "magpie.exe"
      ? process.execPath
      : path.join(process.env.LOCALAPPDATA, "Programs", "magpie", "magpie.exe");
  } else {
    command = "/usr/bin/open";
    args = ["-a", "Magpie"];
  }
  const app = launch(command, args, { stdio: "ignore", detached: true });
  app.once("error", () => {});
  app.unref();
}
