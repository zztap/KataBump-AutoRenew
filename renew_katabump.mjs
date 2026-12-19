#!/usr/bin/env node
/**
 * KataBump 自动续期脚本 (Node.js + Patchright)
 *
 * 2026-12-19 修复说明:
 * - undetected-chromedriver 与 Python 版 patchright (1.64.x) 在 GitHub Actions 上
 *   都无法通过登录页的交互式 Turnstile 复选框。
 * - 改用 Node.js 版 patchright (>=1.66，与 vtew/katabump 相同)，有头模式 + xvfb-run，
 *   使用默认 context（不自定义 viewport），循环点击 Turnstile iframe 左侧复选框，
 *   直到 input[name="cf-turnstile-response"] 出现 token。
 *
 * 功能与原 Python 脚本一致：
 * 多账号 ACCOUNTS（JSON 或 user:pass,user:pass）、UTC 日期门控（剩余 >1 天跳过）、
 * Renew 弹窗 Altcha、失败先截图再关闭浏览器、TG 通知（邮箱脱敏）、每账号 3 次重试。
 */

import { chromium } from "patchright";

// ===================== 配置 =====================
const HEADLESS = (process.env.HEADLESS || "false").toLowerCase() === "true";
const ACCOUNTS_ENV = process.env.ACCOUNTS || process.env.USERS_JSON || "";
const PROXY_SERVER = process.env.HTTP_PROXY || "";
const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN || process.env.BOT_TOKEN || "";
const TG_CHAT_ID = process.env.TG_CHAT_ID || process.env.CHAT_ID || "";
const LOGIN_URL = "https://dashboard.katabump.com/auth/login";
const TURNSTILE_INPUT = 'input[name="cf-turnstile-response"]';
const TURNSTILE_IFRAME = 'iframe[src*="challenges.cloudflare.com"]';

// ===================== 工具 =====================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randint = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const cut = (s, n) => String(s ?? "").slice(0, n);

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())},${p(d.getMilliseconds(), 3)}`;
}
const logger = {
  info: (m) => console.log(`${ts()} - INFO - ${m}`),
  warning: (m) => console.log(`${ts()} - WARNING - ${m}`),
  error: (m) => console.log(`${ts()} - ERROR - ${m}`),
};

function maskEmail(email) {
  try {
    if (email.includes("@")) {
      const i = email.indexOf("@");
      const p = email.slice(0, i), d = email.slice(i + 1);
      return p.length > 2 ? `${p[0]}***@${d}` : `${p}***@${d}`;
    }
    return `${email[0]}***`;
  } catch {
    return "User";
  }
}

function parseDate(text) {
  const m = String(text || "").trim().match(/^(\d{1,4})([-/])(\d{1,2})\2(\d{1,4})$/);
  if (!m) return null;
  let y, mo, d;
  if (m[1].length === 4) { y = +m[1]; mo = +m[3]; d = +m[4]; }
  else if (m[4].length === 4) { d = +m[1]; mo = +m[3]; y = +m[4]; }
  else return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}

// ===================== TG 通知 =====================
async function sendTg(text) {
  if (!TG_BOT_TOKEN || !TG_CHAT_ID) return;
  const tsBj = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
  const full = `🔄 KataBump 续期通知\n\n时间: ${tsBj}\n\n${text}`;
  try {
    await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ chat_id: TG_CHAT_ID, text: full }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    logger.warning(`TG 发送失败: ${e?.name || "error"}`);
  }
}

// ===================== 浏览器会话 =====================
class BrowserSession {
  constructor() { this.browser = null; this.context = null; this.page = null; }

  async start() {
    const kwargs = { headless: HEADLESS };
    if (PROXY_SERVER) kwargs.proxy = { server: PROXY_SERVER };
    this.browser = await chromium.launch(kwargs);
    try { logger.info(`🧭 浏览器版本: ${this.browser.version()}`); } catch {}
    // 与 vtew/katabump 一致：默认 context，不自定义 viewport
    this.context = await this.browser.newContext();
    this.page = await this.context.newPage();
    this.page.setDefaultTimeout(30000);
    return this;
  }

  alive() {
    try { return this.browser !== null && this.browser.isConnected(); } catch { return false; }
  }

  async close() {
    for (const obj of [this.context, this.browser]) {
      try { if (obj) await obj.close(); } catch {}
    }
    this.browser = this.context = this.page = null;
  }
}

// ===================== 核心 =====================
class KataBumpRenew {
  constructor(user, password) {
    this.user = user;
    this.password = password;
    this.masked = maskEmail(user);
    this.session = null;
    this.screenshotPath = null;
  }

  get page() { return this.session ? this.session.page : null; }

  async setupDriver() {
    logger.info("🛠️ 浏览器初始化 - Patchright Chromium (Node)");
    this.session = await new BrowserSession().start();
  }

  async closeDriver() {
    if (this.session) await this.session.close();
    this.session = null;
  }

  // ---------- 页面小工具 ----------
  async visibleText(selector) {
    try {
      const loc = this.page.locator(selector);
      const n = await loc.count();
      const out = [];
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        if (await el.isVisible()) {
          const t = (await el.innerText()).trim();
          if (t) out.push(t);
        }
      }
      return out.join(" | ");
    } catch { return ""; }
  }

  async humanType(selector, text) {
    try {
      const el = this.page.locator(selector).first();
      await el.waitFor({ state: "visible", timeout: 15000 });
      await el.fill("");
      for (const ch of text) {
        await el.pressSequentially(ch);
        await sleep(randint(50, 150));
      }
      return true;
    } catch (e) {
      logger.warning(`打字失败: ${cut(e?.message, 120)}`);
      return false;
    }
  }

  async turnstileTokenLen() {
    try {
      const loc = this.page.locator(TURNSTILE_INPUT);
      if ((await loc.count()) === 0) return -1;
      const v = await loc.first().inputValue({ timeout: 3000 });
      return (v || "").length;
    } catch {
      try {
        return await this.page.evaluate(() => {
          const e = document.querySelector('input[name="cf-turnstile-response"]');
          return e ? (e.value || "").length : -1;
        });
      } catch { return -1; }
    }
  }

  async clickTurnstile() {
    // 交互式验证框：点击 Turnstile iframe 左侧复选框位置 (x + 30, y + h / 2)
    let box = null;
    try {
      const fl = this.page.locator(TURNSTILE_IFRAME);
      if (await fl.count()) box = await fl.first().boundingBox({ timeout: 3000 });
    } catch { box = null; }
    if (!box) {
      try { box = await this.page.locator(".cf-turnstile").first().boundingBox({ timeout: 3000 }); } catch { box = null; }
    }
    if (!box) {
      logger.warning(`⚠️ ${this.masked} 找不到 Turnstile 位置`);
      return false;
    }
    logger.info(`📐 ${this.masked} Turnstile 位置: x=${box.x.toFixed(0)} y=${box.y.toFixed(0)} w=${box.width.toFixed(0)} h=${box.height.toFixed(0)}`);
    await this.page.mouse.click(box.x + 30, box.y + box.height / 2);
    return true;
  }

  async handleTurnstile(context = "") {
    // Cloudflare Turnstile — 先等自动通过，不行就循环点击复选框，失败则刷新重试
    try {
      try {
        await this.page.locator(".cf-turnstile").first().waitFor({ state: "attached", timeout: 15000 });
      } catch {
        if ((await this.turnstileTokenLen()) <= 20) logger.warning(`⚠️ ${this.masked} [${context}] 未找到 Turnstile 容器`);
      }

      for (let rnd = 0; rnd < 3; rnd++) {
        let clicks = 0;
        const start = Date.now();
        let lastClick = 0;
        // 每轮最多 ~30 秒
        while (Date.now() - start < 30000) {
          if ((await this.turnstileTokenLen()) > 20) {
            logger.info(`✅ ${this.masked} [${context}] Turnstile 通过! (点击 ${clicks} 次)`);
            await sleep(1500 + Math.random() * 1000);
            return true;
          }
          const elapsed = Date.now() - start;
          // 前 4 秒等自动通过；之后每 ~4 秒点击一次复选框
          if (elapsed >= 4000 && Date.now() - lastClick >= 4000) {
            if (await this.clickTurnstile()) {
              clicks++;
              logger.info(`🖱️ ${this.masked} [${context}] Turnstile 点击 (第 ${clicks} 次)`);
            }
            lastClick = Date.now();
          }
          await sleep(1000);
        }
        if (rnd < 2) {
          logger.warning(`⚠️ ${this.masked} [${context}] Turnstile 未通过，刷新页面重试 (${rnd + 1}/2)`);
          await this.page.reload({ waitUntil: "domcontentloaded" });
          await sleep(4000 + Math.random() * 2000);
          await this.humanType("input#email", this.user);
          await sleep(800);
          await this.humanType("input#password", this.password);
          await sleep(800);
        }
      }
      logger.warning(`⚠️ ${this.masked} [${context}] Turnstile 超时`);
      return false;
    } catch (e) {
      logger.error(`❌ ${this.masked} [${context}] Turnstile 失败: ${cut(e?.message, 150)}`);
      return false;
    }
  }

  async handleAltcha() {
    // 续期弹窗的 Altcha 验证 — checkbox click
    const sel = "xpath=//div[@class='altcha']//input[@type='checkbox' and @required]";
    try {
      const checkbox = this.page.locator(sel).first();
      await checkbox.waitFor({ state: "visible", timeout: 10000 });
      logger.info(`✅ ${this.masked} 找到 Altcha 复选框`);
      await checkbox.click();
      await sleep(8000 + Math.random() * 2000);
    } catch {
      logger.warning("⚠️ 未找到 Altcha 复选框 (可能不需要)");
    }
  }

  async expiryText(timeout = 15000) {
    const el = this.page.locator("xpath=//div[contains(text(), 'Expiry')]/following-sibling::div").first();
    await el.waitFor({ state: "attached", timeout });
    return (await el.innerText()).trim();
  }

  async loginDiagnostics() {
    try {
      const url = this.page.url();
      const q = url.includes("?") ? url.split("?")[1] : "";
      const alert = await this.visibleText(".alert, .invalid-feedback, [role=alert]");
      logger.info(`🔎 ${this.masked} 登录诊断: url参数=${q || "-"} | token长度=${await this.turnstileTokenLen()} | 提示=${cut(alert, 120) || "-"}`);
    } catch {}
  }

  async process() {
    // 主续期流程
    logger.info(`🚀 登录: ${this.masked}`);
    await this.page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(5000 + Math.random() * 2000);

    logger.info(`📝 ${this.masked} 填写邮箱...`);
    if (!(await this.humanType("input#email", this.user))) throw new Error("未找到邮箱输入框");
    await sleep(2000 + Math.random() * 1000);

    logger.info(`🔒 ${this.masked} 填写密码...`);
    if (!(await this.humanType("input#password", this.password))) throw new Error("未找到密码输入框");
    await sleep(2000 + Math.random() * 1000);

    const tsOk = await this.handleTurnstile("Login");
    if (!tsOk) {
      await this.loginDiagnostics();
      throw new Error("登录失败 — Turnstile 未通过");
    }

    logger.info(`📤 ${this.masked} 提交登录...`);
    await this.page.locator('button[type="submit"]').first().click();
    try { await this.page.waitForURL((u) => !String(u).includes("login"), { timeout: 15000 }); } catch {}
    await sleep(3000 + Math.random() * 2000);

    if (this.page.url().includes("login")) {
      await this.loginDiagnostics();
      throw new Error("登录失败 — 仍在登录页");
    }

    logger.info(`🎯 ${this.masked} 进入服务器页...`);
    const manageBtn = this.page.locator("xpath=//a[contains(text(), 'See')]").first();
    await manageBtn.waitFor({ state: "visible", timeout: 30000 });
    await manageBtn.scrollIntoViewIfNeeded();
    await sleep(1000 + Math.random() * 1000);
    await manageBtn.evaluate((e) => e.click());
    await sleep(7000 + Math.random() * 5000);

    logger.info(`📅 ${this.masked} 检查到期日...`);
    let expiryText = "";
    try {
      expiryText = await this.expiryText(15000);
      logger.info(`⌛ ${this.masked} 到期: ${expiryText}`);

      const now = new Date();
      const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      logger.info(`📆 ${this.masked} 对照日(UTC): ${new Date(today).toISOString().slice(0, 10)}`);
      const expiryDate = parseDate(expiryText);

      if (expiryDate) {
        // 平台可续窗口按 UTC 日切（北京清晨常仍算 UTC 前一天）
        const daysDiff = Math.round((expiryDate.getTime() - today) / 86400000);
        if (daysDiff > 1) {
          const notice = `⏰ ${this.masked}\n📅 未到续期日: ${expiryText}\n🔄 剩余 ${daysDiff} 天（UTC）`;
          logger.info(`ℹ️ ${notice}`);
          return [true, notice];
        } else if (daysDiff < 0) {
          logger.warning(`⚠️ ${this.masked} 已过期 ${Math.abs(daysDiff)} 天: ${expiryText}，仍尝试 Renew`);
        }
      }
    } catch (e) {
      logger.warning(`⚠️ 日期检查异常: ${cut(e?.message, 120)}，继续续期`);
    }

    logger.info(`🔄 ${this.masked} 续期流程...`);
    try {
      const renewBtn = this.page.locator("xpath=//button[contains(text(), 'Renew')]").first();
      await renewBtn.waitFor({ state: "visible", timeout: 15000 });
      await renewBtn.scrollIntoViewIfNeeded();
      await renewBtn.evaluate((e) => e.click());
      logger.info(`📑 ${this.masked} 打开 Renew 弹窗`);
    } catch (e) {
      throw new Error(`无法打开 Renew 弹窗: ${cut(e?.message, 100)}`);
    }

    await sleep(2000 + Math.random() * 1000);

    await this.handleAltcha();

    try {
      const confirm = this.page.locator("xpath=//div[@id='renew-modal']//button[@type='submit' and contains(text(), 'Renew')]").first();
      await confirm.waitFor({ state: "visible", timeout: 10000 });
      await confirm.evaluate((e) => e.click());
    } catch (e) {
      throw new Error(`弹窗提交失败: ${cut(e?.message, 100)}`);
    }

    await sleep(7000 + Math.random() * 2000);

    try {
      let msg = await this.visibleText(".alert-danger");
      if (msg) {
        msg = msg.replaceAll("×", "").trim();
        if (/can'?t renew your server yet|will be able to as of/i.test(msg)) {
          const notice = `⏳ ${this.masked}\n平台暂不可续（窗口未开）\n${msg}\n📅 当前到期: ${expiryText}`;
          logger.info(notice);
          return [true, notice];
        }
        return [false, `⚠️ ${this.masked}\n续期失败: ${msg}`];
      }

      const final = await this.expiryText(15000);
      logger.info(`✅ ${this.masked} 续期后到期: ${final}`);
      if (final && final !== expiryText) return [true, `✅ ${this.masked}\n🎉 续期成功!\n📅 新到期: ${final}`];
      return [false, `⚠️ ${this.masked}\n时间未更新 (${final})`];
    } catch (e) {
      return [false, `❌ ${this.masked}\n验证结果异常: ${cut(e?.message, 100)}`];
    }
  }

  async saveFailureScreenshot() {
    // 失败时先截图再关闭浏览器
    this.screenshotPath = `error-${this.user.split("@")[0]}.png`;
    try {
      if (this.session && this.session.alive() && this.page) {
        await this.page.screenshot({ path: this.screenshotPath, fullPage: false });
        logger.info(`📸 ${this.masked} 已保存失败截图 ${this.screenshotPath}`);
      }
    } catch (e) {
      logger.warning(`⚠️ 截图失败: ${cut(e?.message, 100)}`);
    }
  }

  async run() {
    const maxRetries = 3;
    let lastError = "";
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        if (!this.session || !this.session.alive()) {
          await this.closeDriver();
          await this.setupDriver();
        }
        if (attempt > 0) {
          logger.info(`🔄 ${this.masked} 第 ${attempt + 1} 次尝试...`);
          await this.closeDriver();
          await this.setupDriver();
          await this.page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
          await sleep(5000 + Math.random() * 3000);
        }
        const [success, msg] = await this.process();
        if (success) return [true, msg];
        lastError = msg;
        const low = msg.toLowerCase();
        if (msg.includes("续期失败") || msg.includes("已过期") || msg.includes("暂不可续") || low.includes("can't renew")) break;
      } catch (e) {
        lastError = cut(e?.message, 80);
        logger.error(`❌ ${this.masked} 第 ${attempt + 1} 次: ${cut(e?.message, 200)}`);
        if (attempt < maxRetries - 1) {
          await this.closeDriver();
          await sleep(5000 + Math.random() * 5000);
        } else {
          await this.saveFailureScreenshot();
          await this.closeDriver();
        }
      }
    }

    if (!this.screenshotPath) await this.saveFailureScreenshot();
    await this.closeDriver();
    return [false, `❌ ${this.masked}\n${maxRetries} 次尝试均失败\n${lastError}`];
  }
}

// ===================== 多账号 =====================
function loadAccounts() {
  // 解析账号: 格式 user:pass,user:pass 或 JSON
  const accounts = [];
  if (!ACCOUNTS_ENV) return accounts;

  try {
    const users = JSON.parse(ACCOUNTS_ENV);
    if (Array.isArray(users)) {
      for (const u of users) {
        accounts.push({
          user: u.email || u.username || u.user || "",
          pass: u.password || u.pass || "",
        });
      }
      return accounts;
    }
  } catch {}

  for (const a of ACCOUNTS_ENV.split(/[,;\n]/)) {
    const s = a.trim();
    const i = s.indexOf(":");
    if (i >= 0) accounts.push({ user: s.slice(0, i).trim(), pass: s.slice(i + 1).trim() });
  }
  return accounts;
}

async function main() {
  logger.info("=".repeat(50));
  logger.info("🚀 KataBump 自动续期启动！");
  logger.info("=".repeat(50));

  const accounts = loadAccounts();
  if (!accounts.length) {
    logger.error("❌ 未配置账号");
    await sendTg("❌ KataBump 续期失败\n未配置账号");
    process.exit(1);
  }

  logger.info(`📋 共 ${accounts.length} 个账号`);
  const results = [];
  let successCount = 0;

  for (let i = 0; i < accounts.length; i++) {
    logger.info(`\n${"=".repeat(30)}\n📋 第 ${i + 1}/${accounts.length} 个账号`);
    const bot = new KataBumpRenew(accounts[i].user, accounts[i].pass);
    let success, msg;
    try {
      [success, msg] = await bot.run();
    } catch (e) {
      success = false;
      msg = `❌ ${bot.masked}\n脚本异常: ${cut(e?.message, 100)}`;
      await bot.closeDriver();
    }
    results.push({ msg, ok: success });
    if (success) successCount++;

    await bot.closeDriver();

    if (i < accounts.length - 1) {
      const wait = 10000 + Math.random() * 5000;
      logger.info(`⏳ 等待 ${(wait / 1000).toFixed(0)}s...`);
      await sleep(wait);
    }
  }

  // 汇总：窗口未开视为跳过，只有硬失败才让 Actions 变红
  const skipped = results.filter((r) => r.ok && (r.msg.includes("暂不可续") || r.msg.includes("未到续期日"))).length;
  const renewed = successCount - skipped;
  const failed = accounts.length - successCount;
  let summary = `📊 续期汇总: 成功 ${renewed} / 跳过 ${skipped} / 失败 ${failed}（账号 ${accounts.length}）\n\n`;
  summary += results.map((r) => r.msg).join("\n\n");
  logger.info(summary);
  await sendTg(summary);

  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  logger.error(`脚本异常: ${cut(e?.message, 200)}`);
  process.exit(1);
});
