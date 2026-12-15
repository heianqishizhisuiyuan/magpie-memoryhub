import { beforeEach, afterEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const names = ["MAGPIE_CONFIG_DIR", "XDG_CONFIG_HOME", "MEMORYHUB_ANTHROPIC_BASE", "MEMORYHUB_PANEL_URL"];
const original = new Map(names.map((key) => [key, process.env[key]]));
let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-memoryhub-"));
  for (const name of names) delete process.env[name];
  process.env.MAGPIE_CONFIG_DIR = process.env.XDG_CONFIG_HOME = dir;
});
afterEach(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

export const LAN_KEY = "unit-test-lan-key-0001";
export const REMOTE_KEY = "unit-test-remote-key-0002";
export const USER_KEY = "unit-test-user-key-0003";
export const MANUAL_KEY = "unit-test-manual-key-0004";

export const sampleModels = {
  data: [
    {
      id: "workbuddy/deepseek-v4.1-flash",
      display_name: "DeepSeek V4.1 Flash",
      owned_by: "workbuddy",
      context_window: 1000000,
      max_output_tokens: 384000,
      reasoning: true,
      reasoning_levels: ["low", "high", "max"],
      modalities: { input: ["text", "image"] },
      tool_call: true,
      pricing: { prompt: "0.000001", completion: "0.000004", input_cache_read: "0.0000002", input_cache_write: "0.000001" },
    },
    { id: "magpie-memoryhub/auto/deepseek-v4.1-flash", owned_by: "magpie-memoryhub" },
    { id: "auto/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", magpie_label: "DeepSeek V4.1 Flash · routing group" },
    { id: "codearts/glm-5.3", display_name: "GLM-5.3", owned_by: "codearts", context_window: 200000, max_output_tokens: 64000 },
  ],
};

export function setupConfig(overrides = {}) {
  const write = (name, value) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2), "utf8");
  write("gateway.json", { addr: "10.9.8.7:3425", pid: 123, serves: "app" });
  write("settings.json", { lan: true, lanKey: LAN_KEY });
  write("caller-keys.json", [{ id: "k1", name: "Magpie", lan: true, secret: LAN_KEY }]);
  write("providers.json", {
    providers: [
      {
        id: "office",
        name: "Office",
        preset: "remote-magpie",
        key: REMOTE_KEY,
        anthropic: "http://192.168.1.20:3425/v1",
      },
    ],
  });
  for (const [name, value] of Object.entries(overrides)) write(name, value);
  return dir;
}

export function mockFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}
