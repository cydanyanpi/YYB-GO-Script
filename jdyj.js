// name: 金典有机生活
// cron: 30 11 * * *
// 环境变量：
//   YYB_SERVER   必填，格式：地址@微信账号标识[#备注]，多账号换行
//   JDYJ_NOTIFY  可选，设为 0 关闭青龙/PushPlus 通知
//   PUSHPLUS_TOKEN 可选，配置后额外走 PushPlus
// 说明：v1.1.0 由 wx_server/wcs.js 版本改为 YYB-Go 直连取码，输出按 HXEK 模板重写

const axios = require("axios");
const fs = require("fs");
const path = require("path");

// ====================== 基础常量 ======================
const VERSION = "v1.1.0";
const APP_NAME = "金典有机生活";

const SERVERS = (process.env.YYB_SERVER || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
if (!SERVERS.length) {
    console.error("❌ 未配置环境变量 YYB_SERVER，请设置后重试（格式：地址@微信账号标识[#备注]，多行换行）");
    process.exit(1);
}

const BOX_WIDTH = 48;
const BOX_INNER = 46;
const MINI_APP_ID = "wxf32616183fb4511e";
const HOST = "https://msmarket.msx.digitalyili.com/gateway/api";
const GATEWAY_DOMAIN = "a1d5e7a41-wx621112590b635086.sh.wxgateway.com";
const TENANT_ID = "1718857849685876737";
const SCENE = "1008";
const UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) " +
    "Mobile/15E148 MicroMessenger/8.0.58(0x18003a35) NetType/WIFI MiniProgramEnv/iOS";
const NOTIFY_ON = String(process.env.JDYJ_NOTIFY ?? "1") !== "0";

const EP_LOGIN = "/auth/account/login";
const EP_USERINFO = "/auth/account/user/info";
const EP_SIGN_STATUS = "/member/sign/status";
const EP_SIGN = "/member/daily/sign";

const TOKEN_CACHE_DIR = path.join(__dirname, "token_caches");
const TOKEN_CACHE_FILE = path.join(TOKEN_CACHE_DIR, "jdyj_token_cache.json");

// ====================== Token 缓存 ======================
function readTokenCache() {
    try {
        if (!fs.existsSync(TOKEN_CACHE_FILE)) return {};
        return JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, "utf8")) || {};
    } catch { return {}; }
}

function writeTokenCache(cache) {
    try {
        fs.mkdirSync(TOKEN_CACHE_DIR, { recursive: true });
        fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify(cache, null, 2), "utf8");
    } catch (e) { console.log("   ⚠️ [缓存] 写入失败: " + (e.message || e)); }
}

function cacheKey(server, ref) { return `${server}|${ref}`; }

function saveCacheEntry(key, token, extra = {}) {
    const cache = readTokenCache();
    cache[key] = { token, updatedAt: nowText(), ...extra };
    writeTokenCache(cache);
}

function dropCacheEntry(key) {
    const cache = readTokenCache();
    if (cache[key]) {
        delete cache[key];
        writeTokenCache(cache);
        return true;
    }
    return false;
}

// ====================== 工具函数 ======================
function nowText() { return new Date().toLocaleString("zh-CN", { hour12: false }); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function brief(value, limit = 120) {
    const text = String(value ?? "").replace(/\s+/g, " ");
    return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}
function randomStr(n, chars = "abcdefghijklmnopqrstuvwxyz0123456789") {
    return Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}
function maskToken(token = "") {
    if (!token) return "";
    return token.length > 16 ? `${token.slice(0, 8)}***${token.slice(-8)}` : `${token.slice(0, 4)}***`;
}
function toIntOrNull(value) {
    if (value === undefined || value === null || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : null;
}
function pick(obj, keys) {
    if (!obj || typeof obj !== "object") return undefined;
    for (const k of keys) {
        if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
    }
    return undefined;
}

// ====================== 输出美化 ======================
const _VARIATION = /[\uFE0F\uFE0E\u200D]/g;
function displayWidth(text) {
    // 按码点遍历，避免 emoji 代理对被算成 4 个宽度
    return [...String(text).replace(_VARIATION, "")].reduce((n, ch) => n + (ch.codePointAt(0) > 0xFF ? 2 : 1), 0);
}
function padWidth(text, width) {
    let value = String(text);
    while (displayWidth(value) > width) value = value.slice(0, -1);
    return value + " ".repeat(Math.max(0, width - displayWidth(value)));
}
function boxTop(title) {
    console.log("\n╔" + "═".repeat(BOX_WIDTH) + "╗");
    console.log("║  " + padWidth(title, BOX_INNER) + "║");
}
function boxLine(label, value) { console.log("║  " + padWidth(label + ": " + value, BOX_INNER) + "║"); }
function boxBottom() { console.log("╚" + "═".repeat(BOX_WIDTH) + "╝"); }
function accountFrame(index, total, title, source) {
    console.log("\n┌" + "─".repeat(BOX_WIDTH) + "┐");
    console.log("│  " + padWidth("🧩 账号 " + index + " / " + total + "　" + title, BOX_INNER) + "│");
    console.log("│  " + padWidth("🔗 来源: " + source, BOX_INNER) + "│");
    console.log("└" + "─".repeat(BOX_WIDTH) + "┘");
}
function hr() { console.log("\n" + "-".repeat(BOX_WIDTH)); }

// ====================== 账号解析 ======================
function parseYybGoEntry(rawValue) {
    let value = String(rawValue || "").trim();
    if (!value) return { server: "", ref: "", note: "" };
    let note = "";
    const hashIndex = value.lastIndexOf("#");
    if (hashIndex !== -1 && hashIndex > value.lastIndexOf("@")) {
        note = value.slice(hashIndex + 1).trim();
        value = value.slice(0, hashIndex).trim();
    }
    const atIndex = value.lastIndexOf("@");
    if (atIndex === -1) return { server: "", ref: "", note };
    const server = value.slice(0, atIndex).trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
    const ref = value.slice(atIndex + 1).trim();
    if (!server || !ref) return { server: "", ref: "", note };
    return { server, ref, note };
}

// ====================== YYB-Go 取码 ======================
async function getCode(server, ref) {
    const url = `http://${server}/wxapp/getCode`;
    try {
        const { data } = await axios.post(url, { ref, app_id: MINI_APP_ID }, { timeout: 20000, proxy: false });
        const code = data?.data?.result?.code || data?.data?.code || "";
        if (!code) console.log("   ⚠️ [取码] YYB 未返回 code: " + brief(JSON.stringify(data)));
        return code;
    } catch (e) {
        console.log("   ❌ [取码] 请求 YYB Go 失败: " + brief(e.message));
        return "";
    }
}

// ====================== 响应判定 ======================
const AUTH_PATTERN = /token|登录|未授权|未登录|失效|过期|鉴权|401|403|unauthorized|invalid session|重新授权/i;
const ALREADY_PATTERN = /已签到|已领取|已完成|今日已|重复签到|repeat/i;

function isSuccess(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (payload.status === false || payload.success === false) return false;
    if (payload.status === true || payload.success === true) return true;
    const code = String(payload.code ?? "");
    return code === "0" || code === "200" || code === "20000";
}

function errMsg(payload) {
    if (!payload) return "空响应";
    if (typeof payload === "string") return brief(payload);
    return brief(
        payload.message || payload.msg ||
        (payload.error && (payload.error.msg || payload.error.message)) ||
        JSON.stringify(payload)
    );
}

// ====================== 账号任务 ======================
let userIdx = 0;

class Task {
    constructor(raw) {
        const entry = parseYybGoEntry(raw);
        this.server = entry.server;
        this.ref = entry.ref;
        this.note = entry.note;
        this.index = ++userIdx;
        this.key = cacheKey(this.server, this.ref);
        this.token = "";
        this.loginState = "未登录";
        this.refreshed = false;
        this.profile = {};
    }

    log(text) { console.log("   " + text); }

    buildHeaders(token = this.token) {
        return {
            Accept: "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Content-Type": "application/json",
            Origin: "https://servicewechat.com",
            Referer: `https://servicewechat.com/${MINI_APP_ID}/release/page-frame.html`,
            "User-Agent": UA,
            "access-token": String(token || ""),
            "atv-page": "",
            "forward-appid": "",
            "register-source": "",
            scene: SCENE,
            "source-type": "",
            "tenant-id": TENANT_ID,
            xweb_xhr: "1",
            "X-WX-HTTP-MODE": "REROUTE",
            "X-WX-CONF-VERSION": "0",
            "x-wx-call-id": `${Date.now()}-${randomStr(8)}`,
            "x-wx-route-tag": GATEWAY_DOMAIN,
            "x-wx-source": "wx_client",
            "x-wx-appid": MINI_APP_ID,
            "x-envoy-expected-rq-timeout-ms": "15000",
        };
    }

    async request(apiPath, { method = "GET", body = null, token = this.token, allowFail = false } = {}) {
        const opts = {
            method,
            url: `${HOST}${apiPath}`,
            headers: this.buildHeaders(token),
            timeout: 20000,
            validateStatus: () => true,
            proxy: false,
        };
        if (String(method).toUpperCase() !== "GET") opts.data = body ?? {};

        let res;
        try {
            res = await axios.request(opts);
        } catch (e) {
            throw new Error(`网络异常 ${apiPath}: ${brief(e.message, 80)}`);
        }

        const payload = res.data;
        const ok = res.status === 200 && isSuccess(payload);
        if (ok) return { ok: true, auth: false, msg: "", data: payload?.data ?? null, raw: payload };

        const msg = res.status !== 200
            ? `HTTP ${res.status} ${brief(typeof payload === "string" ? payload : JSON.stringify(payload), 80)}`
            : errMsg(payload);
        const err = new Error(`${apiPath} → ${msg}`);
        err.auth = res.status === 401 || res.status === 403 || AUTH_PATTERN.test(msg);
        err.payload = payload;
        if (allowFail) return { ok: false, auth: err.auth, msg, data: null, raw: payload };
        throw err;
    }

    // ---------- 登录 ----------
    async login() {
        const code = await getCode(this.server, this.ref);
        if (!code) throw new Error("YYB-Go 未返回 code");
        const res = await this.request(EP_LOGIN, { method: "POST", body: { jsCode: code }, token: "", allowFail: true });
        if (!res.ok) throw new Error(`登录失败: ${res.msg}`);
        const token = String(pick(res.data || {}, ["accessToken", "token", "access_token"]) || "");
        if (!token) throw new Error(`登录未返回 accessToken（可能未注册）: ${brief(JSON.stringify(res.raw), 80)}`);
        this.token = token;
        saveCacheEntry(this.key, token);
        return token;
    }

    // ---------- 用户信息（同时作为缓存探针） ----------
    async fetchProfile() {
        const res = await this.request(EP_USERINFO, { method: "GET", allowFail: true });
        if (!res.ok) return { ok: false, auth: res.auth, msg: res.msg, info: {} };
        const info = res.data && typeof res.data === "object" ? res.data : {};
        const user = info.userInfo || info.member || info.user || info;
        this.profile = {
            name: String(pick(user, ["nickName", "nickname", "name", "memberName", "userName"]) || ""),
            level: String(pick(user, ["memberLevelName", "levelName", "gradeName", "vipLevelName", "memberLevel", "level", "growthLevelName"]) || ""),
            points: toIntOrNull(pick(user, ["point", "points", "integral", "totalPoint", "score", "goldPoint", "availablePoint"])),
            growth: toIntOrNull(pick(user, ["growth", "growthValue", "totalGrowth"])),
        };
        return { ok: true, auth: false, msg: "", info };
    }

    async ensureLogin() {
        const cached = readTokenCache()[this.key];
        if (cached && cached.token) {
            this.token = cached.token;
            const probe = await this.fetchProfile();
            if (probe.ok) {
                this.loginState = "缓存（有效）";
                this.log(`💾 复用缓存 token ${maskToken(this.token)}`);
                return;
            }
            if (probe.auth) {
                this.log(`⚠️ 缓存 token 失效（${brief(probe.msg, 60)}），重新登录`);
                dropCacheEntry(this.key);
                this.token = "";
                await this.login();
                this.loginState = "重新登录（有效）";
                this.refreshed = true;
            } else {
                // 非鉴权失败（网络/网关抖动），不轻易判死
                this.log(`⚠️ 缓存校验未通过（${brief(probe.msg, 60)}），沿用缓存 token 继续`);
                this.loginState = "缓存（未校验）";
            }
            return;
        }
        await this.login();
        this.loginState = "新登录（有效）";
    }

    // ---------- 签到 ----------
    async signStatus() {
        return this.request(EP_SIGN_STATUS, { method: "GET", allowFail: true });
    }

    async sign() {
        const st = await this.signStatus();
        if (st.ok && st.data && (st.data.signed === true || st.data.todaySigned === true)) {
            return { done: true, already: true, days: toIntOrNull(st.data.signedDays ?? st.data.continueDays), points: 0, growth: 0, text: "今日已签到" };
        }
        if (!st.ok && st.auth) {
            this.log("🔁 状态查询提示会话失效，重新登录后重试");
            dropCacheEntry(this.key);
            this.token = "";
            await this.login();
            this.loginState = "重新登录（有效）";
            return this.signOnce();
        }
        if (!st.ok) this.log(`⚠️ 状态查询异常（${brief(st.msg, 60)}），继续尝试签到`);

        const res = await this.signOnce();
        if (!res.done && res.auth) {
            this.log("🔁 签到提示会话失效，重新登录后重试");
            dropCacheEntry(this.key);
            this.token = "";
            await this.login();
            this.loginState = "重新登录（有效）";
            return this.signOnce();
        }
        return res;
    }

    async signOnce() {
        const res = await this.request(EP_SIGN, { method: "POST", body: {}, allowFail: true });
        if (res.ok) {
            const d = res.data || {};
            const daily = d.dailySign || {};
            const cont = d.continuationSign || d.continuousSign || {};
            const point = (toIntOrNull(daily.bonusPoint) || 0) + (toIntOrNull(cont.bonusPoint) || 0);
            const growth = (toIntOrNull(daily.bonusGrowth) || 0) + (toIntOrNull(cont.bonusGrowth) || 0);
            const days = toIntOrNull(d.signedDays ?? d.continueDays ?? cont.days);
            return { done: true, already: false, days, points: point, growth, text: "签到成功" };
        }
        if (ALREADY_PATTERN.test(res.msg)) {
            return { done: true, already: true, days: null, points: 0, growth: 0, text: "今日已签到" };
        }
        return { done: false, auth: res.auth, days: null, points: 0, growth: 0, text: "", error: res.msg };
    }

    // ---------- 单账号流程 ----------
    async runAccount() {
        const result = {
            index: this.index, ref: this.ref, note: this.note, ok: false,
            name: "", level: "", loginText: "未登录", signText: "",
            pointsBefore: null, pointsAfter: null, gain: 0, growth: 0, days: null, error: "",
        };
        try {
            await this.ensureLogin();

            const before = await this.fetchProfile();
            result.pointsBefore = before.ok ? this.profile.points : null;
            result.name = this.profile.name;
            result.level = this.profile.level;

            this.log("👤 会员: " + (result.name || "未知") + "　🏅 等级: " + (result.level || "未知"));

            const signRes = await this.sign();
            result.gain = signRes.points;
            result.growth = signRes.growth;
            result.days = signRes.days;

            if (!signRes.done) {
                result.error = signRes.error || "签到失败";
                this.log("❌ 签到失败: " + brief(result.error, 80));
            } else if (signRes.already) {
                result.signText = result.days !== null ? `今日已签到（连签 ${result.days} 天）` : "今日已签到";
                this.log("✅ " + result.signText);
            } else {
                const extra = [];
                if (signRes.points) extra.push(`+${signRes.points}积分`);
                if (signRes.growth) extra.push(`+${signRes.growth}成长值`);
                result.signText = `签到成功${extra.length ? "（" + extra.join("，") + "）" : ""}` +
                    (result.days !== null ? ` 连签 ${result.days} 天` : "");
                this.log("✅ " + result.signText);
            }

            const after = await this.fetchProfile();
            if (after.ok) {
                result.pointsAfter = this.profile.points;
                if (!result.name) result.name = this.profile.name;
                if (!result.level) result.level = this.profile.level;
            }

            result.loginText = this.loginState;
            result.ok = signRes.done;
            return result;
        } catch (e) {
            const msg = String(e.message || e);
            result.loginText = this.loginState;
            result.error = msg;
            if (/未返回 code/.test(msg)) {
                this.log("⚠️ 取码失败：检查 YYB_SERVER 地址与标识是否正确、YYB 服务是否在线");
            } else if (/未注册/.test(msg)) {
                this.log("⚠️ 该微信号还没在金典有机生活注册会员，先在小程序里登录一次再跑");
            } else if (/登录失败|网络异常/.test(msg)) {
                this.log("❌ " + brief(msg, 100));
            } else {
                this.log("❌ 执行失败: " + brief(msg, 100));
            }
            return result;
        }
    }
}

// ====================== 通知 ======================
async function sendQingLongNotify(title, content) {
    for (const file of ["/ql/data/scripts/notify.js", "/ql/scripts/notify.js", path.join(__dirname, "notify.js"), path.join(__dirname, "SendNotify.js")]) {
        try {
            if (!fs.existsSync(file)) continue;
            const mod = require(file);
            const fn = (typeof mod === "function" && mod) || mod.sendNotify || mod.send;
            if (typeof fn === "function") { await fn(title, content); return true; }
        } catch {}
    }
    return false;
}

async function sendPushPlus(title, content) {
    const token = process.env.PUSHPLUS_TOKEN || "";
    if (!token) return false;
    try {
        const res = await axios.post("https://www.pushplus.plus/send", { token, title, content, template: "txt" }, { timeout: 15000, proxy: false });
        return res.data?.code === 200;
    } catch { return false; }
}

// ====================== 统计输出 ======================
function deltaText(before, after) {
    if (before === null && after === null) return "未知";
    if (before === null || after === null) return `${after ?? before ?? "?"}`;
    const diff = after - before;
    return `${after}${diff > 0 ? ` (+${diff})` : diff < 0 ? ` (${diff})` : " (+0)"}`;
}

function printPointSummary(results) {
    const gained = results.reduce((n, r) => n + (r.gain || 0), 0);
    const growth = results.reduce((n, r) => n + (r.growth || 0), 0);
    const known = results.filter((r) => r.pointsAfter !== null);
    boxTop("📈 本次积分统计");
    boxLine("🎯 今日签到得分", `${gained} 积分${growth ? ` / ${growth} 成长值` : ""}`);
    boxLine("🏦 账号积分合计", known.length ? `${known.reduce((n, r) => n + (r.pointsAfter || 0), 0)}（${known.length} 个账号）` : "接口未返回");
    boxBottom();
    for (const r of results) {
        const tag = r.loginText.startsWith("缓存") ? "💾" : r.loginText.startsWith("重新") ? "🔁" : "🆕";
        console.log(`   ${tag} 账号 ${r.index} · ${r.note || r.ref}`);
        console.log(`      💰 积分：${deltaText(r.pointsBefore, r.pointsAfter)}${r.gain ? `　本轮 +${r.gain}` : ""}`);
        if (r.days !== null && r.days !== undefined) console.log(`      📅 连签：${r.days} 天`);
    }
}

// ====================== 主流程 ======================
(async () => {
    boxTop(`🍼 ${APP_NAME} ${VERSION}`);
    boxLine("🕒 启动时间", nowText());
    boxLine("🔢 账号数量", `${SERVERS.length} 个`);
    boxLine("💾 缓存", "token_caches/jdyj_token_cache.json");
    boxLine("🌐 取码方式", "YYB-Go 直连");
    boxBottom();

    const results = [];
    for (let i = 0; i < SERVERS.length; i++) {
        const entry = parseYybGoEntry(SERVERS[i]);
        if (!entry.ref) {
            console.log(`\n   ❌ [账号] 格式应为 地址@标识[#备注]，当前值: ${SERVERS[i]}`);
            results.push({
                index: i + 1, ref: "", note: "", ok: false, name: "", level: "",
                loginText: "未登录", signText: "", pointsBefore: null, pointsAfter: null,
                gain: 0, growth: 0, days: null, error: "账号格式错误",
            });
            hr();
            continue;
        }
        accountFrame(i + 1, SERVERS.length, entry.note ? `备注 ${entry.note}` : `标识 ${entry.ref}`, SERVERS[i]);
        results.push(await new Task(SERVERS[i]).runAccount());
        hr();
        if (i < SERVERS.length - 1) {
            console.log("   ⏳ 等待2秒后执行下一个账号...");
            await sleep(2000);
        }
    }

    // 明细（汇总框上方）
    console.log("");
    for (const r of results) {
        console.log(`${r.ok ? "✅" : "❌"} 【账号 ${r.index} · ${r.note || r.ref || "-"}】`);
        console.log(`   👤 会员：${r.name || "未知"}　🏅 等级：${r.level || "未知"}`);
        console.log(`   🔐 登录态：${r.loginText}`);
        console.log(`   💰 积分：${deltaText(r.pointsBefore, r.pointsAfter)}`);
        console.log(`   📅 签到：${r.signText || (r.ok ? "已完成" : "未完成")}`);
        if (!r.ok) console.log(`   ⚠️ 失败：${brief(r.error || "见上方日志", 80)}`);
    }

    // 本次积分统计（在"执行汇总"之前）
    console.log("");
    printPointSummary(results);

    const ok = results.filter((r) => r.ok).length;
    const cacheCount = results.filter((r) => r.loginText.startsWith("缓存")).length;
    const freshCount = results.filter((r) => r.loginText.startsWith("新登录")).length;
    const retryCount = results.filter((r) => r.loginText.startsWith("重新")).length;
    boxTop(`🏁 🍼 ${APP_NAME} 执行汇总`);
    boxLine("📊 执行结果", `成功 ${ok} / 失败 ${results.length - ok} / 共 ${results.length}`);
    boxLine("🔐 登录态", `缓存 ${cacheCount} / 新登录 ${freshCount} / 重登 ${retryCount}`);
    boxLine("🎯 今日得分", `${results.reduce((n, r) => n + (r.gain || 0), 0)} 积分`);
    boxLine("🕒 结束时间", nowText());
    boxBottom();

    const content = results.map((r) =>
        `${r.ok ? "✅" : "❌"} 账号${r.index} ${r.note || r.ref || "-"}` +
        `\n会员：${r.name || "未知"}　等级：${r.level || "未知"}` +
        `\n登录态：${r.loginText}` +
        `\n积分：${deltaText(r.pointsBefore, r.pointsAfter)}` +
        `\n签到：${r.signText || (r.ok ? "已完成" : "未完成")}` +
        (r.ok ? "" : `\n失败：${brief(r.error || "", 80)}`)
    ).join("\n\n");

    if (NOTIFY_ON) {
        const sent = await sendQingLongNotify(`🍼 ${APP_NAME} 签到完成`, content);
        console.log(sent ? "\n   📮 [通知] 已通过青龙 notify 推送" : "\n   ℹ️ [通知] 未找到青龙 notify 脚本");
        if (await sendPushPlus(`🍼 ${APP_NAME} 签到完成`, content)) console.log("   📨 [通知] PushPlus 推送成功");
    } else {
        console.log("\n   ℹ️ [通知] JDYJ_NOTIFY=0，已关闭通知");
    }
})().catch((e) => console.log(`❌ [全局异常] ${e.message || e}`));
//（注：内容由AI生成）