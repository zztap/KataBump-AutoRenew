#!/usr/bin/env python3
"""
KataBump 自动续期脚本 (基于 Camoufox)

2026-12-22 修复说明:
- Patchright + 自带 Chromium 在 GitHub Actions (Azure IP + Xvfb/Linux) 上
  登录页 Turnstile 拿不到 token（换代理出口、换 Chrome channel、加 WebGL 伪装均无效）。
- 改用 Camoufox (Firefox 反检测分支) 在 GitHub Actions 上实测：直连即可通过
  Turnstile（token 长度 666，点击 1-2 次），无需代理、无需 token 中继。

流程:
1. Camoufox (HEADLESS=false + Xvfb) → 打开登录页
2. 填表 → 等待 Turnstile token（必要时点击复选框）→ 提交登录
3. 点击 See → 检查到期日 → Renew → Altcha checkbox → 提交
4. TG 通知结果

环境变量:
  ACCOUNTS / USERS_JSON  账号（JSON 或 user:pass,user:pass）
  HTTP_PROXY             可选代理（传给 Camoufox launch）
  TG_BOT_TOKEN / TG_CHAT_ID
  HEADLESS               false(默认) / true
  FORCE_RENEW            1=忽略剩余天数限制，总是尝试续期（测试用）
"""

import os, sys, time, logging, random, re, json
from datetime import datetime, timezone, timedelta

import requests

try:
    from camoufox.sync_api import Camoufox
except Exception:
    try:
        from camoucat.sync_api import Camoucat as Camoufox
    except Exception as _e:
        Camoufox = None
        _CAMOUFOX_IMPORT_ERR = _e

# ===================== 配置 =====================
HEADLESS = os.getenv('HEADLESS', 'false').lower() == 'true'
ACCOUNTS_ENV = os.getenv('ACCOUNTS', os.getenv('USERS_JSON', ''))
PROXY_SERVER = os.getenv('HTTP_PROXY', '')
TG_BOT_TOKEN = os.getenv('TG_BOT_TOKEN', os.getenv('BOT_TOKEN', ''))
TG_CHAT_ID = os.getenv('TG_CHAT_ID', os.getenv('CHAT_ID', ''))
FORCE_RENEW = os.getenv('FORCE_RENEW', '') == '1'
LOGIN_URL = "https://dashboard.katabump.com/auth/login"
TURNSTILE_INPUT = 'input[name="cf-turnstile-response"]'

logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)


# ===================== 工具 =====================
def sleep_ms(ms): time.sleep(ms / 1000)


def mask_email(email):
    try:
        if '@' in email:
            p, d = email.split('@', 1)
            return f"{p[0]}***@{d}" if len(p) > 2 else f"{p}***@{d}"
        return f"{email[0]}***"
    except:
        return "User"


class BrowserSession:
    """一个账号一次尝试对应一个 Camoufox 实例"""

    def __init__(self):
        self.cm = None
        self.browser = None
        self.context = None
        self.page = None

    def start(self):
        if Camoufox is None:
            err = globals().get('_CAMOUFOX_IMPORT_ERR', '')
            raise Exception(f"Camoufox 未安装: {err}")
        kwargs = {'headless': HEADLESS}
        if PROXY_SERVER:
            kwargs['proxy'] = {'server': PROXY_SERVER}
        self.cm = Camoufox(**kwargs)
        self.browser = self.cm.__enter__()
        if hasattr(self.browser, 'new_context'):
            self.context = self.browser.new_context()
        else:
            self.context = self.browser
        self.page = self.context.new_page()
        self.page.set_default_timeout(30000)
        logger.info("🧭 浏览器: Camoufox 已启动")
        return self

    def alive(self):
        try:
            if self.browser is not None and hasattr(self.browser, 'is_connected'):
                return self.browser.is_connected()
            return self.page is not None
        except Exception:
            return False

    def close(self):
        cm = self.cm
        self.cm = self.browser = self.context = self.page = None
        if cm is not None:
            try:
                cm.__exit__(None, None, None)
            except Exception:
                pass


# ===================== TG 通知 =====================
def send_tg(text, photo_path=None):
    if not TG_BOT_TOKEN or not TG_CHAT_ID:
        return
    tz = timezone(timedelta(hours=8))
    ts = datetime.now(tz).strftime("%Y-%m-%d %H:%M:%S")
    full = f"🔄 KataBump 续期通知\n\n时间: {ts}\n\n{text}"
    try:
        if photo_path and os.path.exists(photo_path):
            with open(photo_path, 'rb') as fh:
                requests.post(
                    f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendPhoto",
                    data={"chat_id": TG_CHAT_ID, "caption": full},
                    files={'photo': fh}, timeout=20)
        else:
            requests.post(
                f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage",
                data={"chat_id": TG_CHAT_ID, "text": full}, timeout=10)
    except Exception as e:
        logger.warning(f"TG 发送失败: {e}")


# ===================== 核心 =====================
class KataBumpRenew:
    def __init__(self, user, password):
        self.user = user
        self.password = password
        self.masked = mask_email(user)
        self.session = None
        self.screenshot_path = None

    @property
    def page(self):
        return self.session.page if self.session else None

    def setup_driver(self):
        logger.info("🛠️ 浏览器初始化 - Camoufox")
        self.session = BrowserSession().start()

    def close_driver(self):
        if self.session:
            self.session.close()
        self.session = None

    # ---------- 页面小工具 ----------
    def _visible_text(self, selector):
        try:
            loc = self.page.locator(selector)
            out = []
            for i in range(loc.count()):
                el = loc.nth(i)
                if el.is_visible():
                    t = el.inner_text().strip()
                    if t:
                        out.append(t)
            return " | ".join(out)
        except Exception:
            return ""

    def _human_type(self, selector, text):
        try:
            el = self.page.locator(selector).first
            el.wait_for(state='visible', timeout=15000)
            el.fill('')
            for ch in text:
                el.press_sequentially(ch)
                sleep_ms(random.randint(50, 150))
            return True
        except Exception as e:
            logger.warning(f"打字失败: {str(e)[:120]}")
            return False

    def _turnstile_token_len(self):
        try:
            return self.page.evaluate(
                """() => { const e = document.querySelector('input[name="cf-turnstile-response"]');
                           return e ? (e.value || '').length : -1; }""")
        except Exception:
            return -1

    def _click_turnstile(self):
        """交互式验证框：点击 Turnstile 左侧的复选框位置"""
        box = None
        try:
            fl = self.page.locator('iframe[src*="challenges.cloudflare.com"]')
            if fl.count():
                box = fl.first.bounding_box(timeout=3000)
        except Exception:
            box = None
        if not box:
            try:
                box = self.page.locator('.cf-turnstile').first.bounding_box(timeout=3000)
            except Exception:
                box = None
        if not box:
            logger.warning(f"⚠️ {self.masked} 找不到 Turnstile 位置")
            return False
        logger.info(f"📐 {self.masked} Turnstile 位置: x={box['x']:.0f} y={box['y']:.0f} w={box['width']:.0f} h={box['height']:.0f}")
        x = box['x'] + 30 + random.uniform(-3, 3)
        y = box['y'] + box['height'] / 2 + random.uniform(-3, 3)
        self.page.mouse.move(x - 40, y - 20, steps=8)
        sleep_ms(random.randint(200, 500))
        self.page.mouse.move(x, y, steps=6)
        sleep_ms(random.randint(80, 200))
        self.page.mouse.click(x, y)
        return True

    def _handle_turnstile(self, context=""):
        """Cloudflare Turnstile — 先等自动通过，不行再点击，失败则刷新重试"""
        try:
            try:
                self.page.locator('.cf-turnstile').first.wait_for(state='attached', timeout=15000)
            except Exception:
                if self._turnstile_token_len() <= 20:
                    logger.warning(f"⚠️ {self.masked} [{context}] 未找到 Turnstile 容器")

            for rnd in range(3):
                clicks = 0
                for tick in range(20):
                    tl = self._turnstile_token_len()
                    if tl > 20:
                        logger.info(f"✅ {self.masked} [{context}] Turnstile 通过!")
                        sleep_ms(1500 + random.random() * 1000)
                        return True
                    if tick >= 4 and clicks < 3 and (tick - 4) % 4 == 0:
                        if self._click_turnstile():
                            clicks += 1
                            logger.info(f"🖱️ {self.masked} [{context}] Turnstile 点击 (第 {clicks} 次)")
                    sleep_ms(1000)
                if rnd < 2:
                    logger.warning(f"⚠️ {self.masked} [{context}] Turnstile 未通过，刷新页面重试 ({rnd + 1}/2)")
                    self.page.reload(wait_until='domcontentloaded')
                    sleep_ms(4000 + random.random() * 2000)
                    self._human_type("input#email", self.user)
                    sleep_ms(800)
                    self._human_type("input#password", self.password)
                    sleep_ms(800)
            logger.warning(f"⚠️ {self.masked} [{context}] Turnstile 超时")
            return False
        except Exception as e:
            logger.error(f"❌ {self.masked} [{context}] Turnstile 失败: {str(e)[:150]}")
            return False

    def _handle_altcha(self):
        """续期弹窗的 Altcha 验证 — checkbox click"""
        sel = "xpath=//div[@class='altcha']//input[@type='checkbox' and @required]"
        try:
            checkbox = self.page.locator(sel).first
            checkbox.wait_for(state='visible', timeout=10000)
            logger.info(f"✅ {self.masked} 找到 Altcha 复选框")
            checkbox.click()
            sleep_ms(8000 + random.random() * 2000)
        except Exception:
            logger.warning("⚠️ 未找到 Altcha 复选框 (可能不需要)")

    def _expiry_text(self, timeout=15000):
        el = self.page.locator(
            "xpath=//div[contains(text(), 'Expiry')]/following-sibling::div").first
        el.wait_for(state='attached', timeout=timeout)
        return el.inner_text().strip()

    def _login_diagnostics(self):
        try:
            url = self.page.url
            q = url.split('?', 1)[1] if '?' in url else ''
            alert = self._visible_text(".alert, .invalid-feedback, [role=alert]")
            logger.info(
                f"🔎 {self.masked} 登录诊断: url参数={q or '-'} | token长度={self._turnstile_token_len()} "
                f"| 提示={alert[:120] or '-'}")
        except Exception:
            pass

    def process(self):
        """主续期流程"""
        logger.info(f"🚀 登录: {self.masked}")
        self.page.goto(LOGIN_URL, wait_until='domcontentloaded', timeout=60000)
        sleep_ms(4000 + random.random() * 2000)

        logger.info(f"📝 {self.masked} 填写邮箱...")
        if not self._human_type("input#email", self.user):
            raise Exception("未找到邮箱输入框")
        sleep_ms(1500 + random.random() * 1000)

        logger.info(f"🔒 {self.masked} 填写密码...")
        if not self._human_type("input#password", self.password):
            raise Exception("未找到密码输入框")
        sleep_ms(1500 + random.random() * 1000)

        ts_ok = self._handle_turnstile("Login")
        if not ts_ok:
            self._login_diagnostics()
            raise Exception("登录失败 — Turnstile 未通过")

        logger.info(f"📤 {self.masked} 提交登录...")
        self.page.locator('button[type="submit"]').first.click()
        try:
            self.page.wait_for_url(lambda u: "login" not in u, timeout=15000)
        except Exception:
            pass
        sleep_ms(3000 + random.random() * 2000)

        if "login" in self.page.url:
            self._login_diagnostics()
            raise Exception("登录失败 — 仍在登录页")
        logger.info(f"🔓 {self.masked} 登录成功")

        logger.info(f"🎯 {self.masked} 进入服务器页...")
        manage_btn = self.page.locator("xpath=//a[contains(text(), 'See')]").first
        manage_btn.wait_for(state='visible', timeout=30000)
        manage_btn.scroll_into_view_if_needed()
        sleep_ms(1000 + random.random() * 1000)
        manage_btn.evaluate("e => e.click()")
        sleep_ms(7000 + random.random() * 5000)

        logger.info(f"📅 {self.masked} 检查到期日...")
        expiry_text = ""
        try:
            expiry_text = self._expiry_text(15000)
            logger.info(f"⌛ {self.masked} 到期: {expiry_text}")

            today = datetime.now(timezone.utc).date()
            logger.info(f"📆 {self.masked} 对照日(UTC): {today}")
            expiry_date = None
            for fmt in ["%Y-%m-%d", "%Y/%m/%d", "%d-%m-%Y", "%d/%m/%Y"]:
                try:
                    expiry_date = datetime.strptime(expiry_text, fmt).date()
                    break
                except ValueError:
                    continue

            if expiry_date and not FORCE_RENEW:
                days_diff = (expiry_date - today).days
                if days_diff > 1:
                    notice = (
                        f"⏰ {self.masked}\n📅 未到续期日: {expiry_text}\n"
                        f"🔄 剩余 {days_diff} 天（UTC）"
                    )
                    logger.info(f"ℹ️ {notice}")
                    return True, notice
                elif days_diff < 0:
                    logger.warning(
                        f"⚠️ {self.masked} 已过期 {abs(days_diff)} 天: {expiry_text}，仍尝试 Renew")
            elif FORCE_RENEW:
                logger.info(f"🧪 FORCE_RENEW=1，忽略剩余天数，直接尝试续期")
        except Exception as e:
            logger.warning(f"⚠️ 日期检查异常: {str(e)[:120]}，继续续期")

        logger.info(f"🔄 {self.masked} 续期流程...")
        try:
            renew_btn = self.page.locator("xpath=//button[contains(text(), 'Renew')]").first
            renew_btn.wait_for(state='visible', timeout=15000)
            renew_btn.scroll_into_view_if_needed()
            renew_btn.evaluate("e => e.click()")
            logger.info(f"📑 {self.masked} 打开 Renew 弹窗")
        except Exception as e:
            raise Exception(f"无法打开 Renew 弹窗: {str(e)[:100]}")

        sleep_ms(2000 + random.random() * 1000)
        self._handle_altcha()

        try:
            confirm = self.page.locator(
                "xpath=//div[@id='renew-modal']//button[@type='submit' and contains(text(), 'Renew')]").first
            confirm.wait_for(state='visible', timeout=10000)
            confirm.evaluate("e => e.click()")
        except Exception as e:
            raise Exception(f"弹窗提交失败: {str(e)[:100]}")

        sleep_ms(7000 + random.random() * 2000)

        try:
            msg = self._visible_text(".alert-danger")
            if msg:
                msg = msg.replace('×', '').strip()
                if re.search(r"can'?t renew your server yet|will be able to as of", msg, re.I):
                    notice = (
                        f"⏳ {self.masked}\n平台暂不可续（窗口未开）\n"
                        f"{msg}\n📅 当前到期: {expiry_text}"
                    )
                    logger.info(notice)
                    return True, notice
                return False, f"⚠️ {self.masked}\n续期失败: {msg}"

            final = self._expiry_text(15000)
            logger.info(f"✅ {self.masked} 续期后到期: {final}")
            if final and final != expiry_text:
                return True, f"✅ {self.masked}\n🎉 续期成功!\n📅 新到期: {final}"
            else:
                return False, f"⚠️ {self.masked}\n时间未更新 ({final})"
        except Exception as e:
            return False, f"❌ {self.masked}\n验证结果异常: {str(e)[:100]}"

    def _save_failure_screenshot(self):
        self.screenshot_path = f"error-{self.user.split('@')[0]}.png"
        try:
            if self.session and self.session.alive() and self.page:
                self.page.screenshot(path=self.screenshot_path, full_page=False)
                logger.info(f"📸 {self.masked} 已保存失败截图 {self.screenshot_path}")
        except Exception as e:
            logger.warning(f"⚠️ 截图失败: {str(e)[:100]}")

    def run(self):
        max_retries = 3
        last_error = ""
        for attempt in range(max_retries):
            try:
                if not self.session or not self.session.alive():
                    self.close_driver()
                    self.setup_driver()
                if attempt > 0:
                    logger.info(f"🔄 {self.masked} 第 {attempt + 1} 次尝试...")
                    self.close_driver()
                    self.setup_driver()
                success, msg = self.process()
                if success:
                    return True, msg
                last_error = msg
                if ("续期失败" in msg or "已过期" in msg
                        or "暂不可续" in msg or "can't renew" in msg.lower()):
                    break
            except Exception as e:
                last_error = str(e)[:80]
                logger.error(f"❌ {self.masked} 第 {attempt + 1} 次: {str(e)[:200]}")
                if attempt < max_retries - 1:
                    self.close_driver()
                    sleep_ms(5000 + random.random() * 5000)
                else:
                    self._save_failure_screenshot()
                    self.close_driver()

        if not self.screenshot_path:
            self._save_failure_screenshot()
        self.close_driver()
        return False, f"❌ {self.masked}\n{max_retries} 次尝试均失败\n{last_error}"


# ===================== 多账号 =====================
def load_accounts():
    accounts = []
    if not ACCOUNTS_ENV:
        return accounts

    try:
        users = json.loads(ACCOUNTS_ENV)
        if isinstance(users, list):
            for u in users:
                accounts.append({
                    'user': u.get('email', u.get('username', u.get('user', ''))),
                    'pass': u.get('password', u.get('pass', ''))
                })
            return accounts
    except:
        pass

    for a in re.split(r'[,;\n]', ACCOUNTS_ENV):
        a = a.strip()
        if ':' in a:
            u, p = a.split(':', 1)
            accounts.append({'user': u.strip(), 'pass': p.strip()})

    return accounts


def main():
    logger.info("=" * 50)
    logger.info("🚀 KataBump 自动续期启动！(Camoufox)")
    logger.info("=" * 50)

    accounts = load_accounts()
    if not accounts:
        logger.error("❌ 未配置账号")
        send_tg("❌ KataBump 续期失败\n未配置账号")
        sys.exit(1)

    logger.info(f"📋 共 {len(accounts)} 个账号")
    results = []
    success_count = 0

    for i, acc in enumerate(accounts):
        logger.info(f"\n{'=' * 30}\n📋 第 {i + 1}/{len(accounts)} 个账号")
        bot = KataBumpRenew(acc['user'], acc['pass'])
        try:
            success, msg = bot.run()
        except Exception as e:
            success, msg = False, f"❌ {bot.masked}\n脚本异常: {str(e)[:100]}"
            bot.close_driver()
        results.append({'msg': msg, 'ok': success})
        if success:
            success_count += 1

        bot.close_driver()

        if i < len(accounts) - 1:
            wait = 10000 + random.random() * 5000
            logger.info(f"⏳ 等待 {wait / 1000:.0f}s...")
            sleep_ms(wait)

    skipped = sum(1 for r in results if r['ok'] and ("暂不可续" in r['msg'] or "未到续期日" in r['msg']))
    renewed = success_count - skipped
    failed = len(accounts) - success_count
    summary = (
        f"📊 续期汇总: 成功 {renewed} / 跳过 {skipped} / 失败 {failed}"
        f"（账号 {len(accounts)}）\n\n"
    )
    summary += "\n\n".join([r['msg'] for r in results])
    logger.info(summary)
    send_tg(summary)

    sys.exit(0 if failed == 0 else 1)


if __name__ == "__main__":
    main()
