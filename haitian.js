/*
------------------------------------------
@Description: 海天美味馆小程序（YYB-GO 版）
// name: 海天美味馆
// cron: 30 11 * * *
版本：v2.0.0（输出层统一 HXEK 模板）
  边框 / 账号卡片 / 方括号标签 / 登录态 / 会员等级 / 本次积分统计（在汇总前）/ 执行汇总
  任务逻辑沿用上一版（YYB 取码 + 手机号登录 + 签到 + 站点 + 灯塔 + 抽奖 + 浏览）
------------------------------------------
青龙环境变量：
  YYB_SERVER    必填，YYB-GO 地址@微信账号标识，多账号每行一条，可加 #备注
                例：http://1.2.3.4:8000@1#主号
  HT_MAX_DRAW   选填，单个抽奖活动每日最多抽几次，默认 7
  HT_LIGHTHOUSE 选填，灯塔答题开关，默认 0 关闭（实测每题消耗积分、答对不返积分）
  HT_NOTIFY     选填，设为 0 关闭通知
  PUSHPLUS_TOKEN 选填，配置后额外走 PushPlus

缓存：脚本目录 token_caches/haitian_token_cache.json

登录链路：
  1) YYB-GO POST {server}/wxapp/getPhoneNumber {app_id, ref} -> encryptedData/iv
  2) YYB-GO POST {server}/wxapp/getCode {app_id, ref} -> wx.login code
  3) POST buyer-api/wechat/mini/phoneNew/login?edata=&iv=&code=&uuid=&app_versions=
     -> {access_token, refresh_token, uid, success}
  4) access_token 过期用 POST /passport/token {refresh_token} 续期

业务接口（按 2026-12-10 全量抓包校准）：
  GET  /members                           会员信息（uname/mobile/consum_point）
  GET  /members/points/current            当前积分（consum_point）
  GET  /sign/activity/code?activityCode=  签到活动（返回 activity_code=202611）
  GET  /sign/activity/member/info         签到记录 sign_logs_volist
  GET  /sign/activity/quiz/today          今日答题题目
  POST /sign/activity/sign                签到（答题模式，答对 3 分/答错 1 分）
  GET  /site/activity/status              站点打卡状态 sites[]
  POST /site/activity/check_in?site_code= 站点打卡
  GET  /lighthouse/status | /list         灯塔答题
  POST /lighthouse/doAnswer?question_id=&answer_id=
  GET  /lucky/task/package/{code}         抽奖任务包
  GET  /lucky/activity/opporturnity       剩余抽奖次数 can_use
  GET  /lucky/activity/extract            抽一次
  PUT  /lucky/task/getLoginOpporturnity   领取每日登录抽奖机会
  POST /members/commnity/brosing/duration/add?seconds=  社区浏览时长
------------------------------------------
*/

const axios = require("axios");
const fs = require("fs");
const path = require("path");

// ==================== 常量 ====================
const VERSION = "v2.0.0";
const APP_NAME = "海天美味馆";
const MINI_APP_ID = "wx7a890ea13f50d7b6";
const PAGE_VERSION = "772";
const API_BASE = (process.env.HT_API_BASE || "https://cmallapi.xkmm.cn/buyer-api").replace(/\/+$/, "");
const BASE_API = (process.env.HT_BASE_API || "https://cmallapi.xkmm.cn/base-api").replace(/\/+$/, "");
const COMMUNITY_BASE = (process.env.HT_COMMUNITY_BASE || "https://cmallwap.xkmm.cn/haday").replace(/\/+$/, "");

const TOKEN_CACHE_DIR = path.join(__dirname, "token_caches");
const TOKEN_CACHE_FILE = path.join(TOKEN_CACHE_DIR, "haitian_token_cache.json");

// 抓包中出现的抽奖活动（可按需增删，顺序即执行顺序）
const LOTTERY_CODES = ["jfcj202612", "gdjcj20261115", "ymnc2611"];
const MAX_DRAW = Math.max(1, parseInt(process.env.HT_MAX_DRAW || "7", 10) || 7);
// 灯塔答题每题消耗积分、答对不返积分，默认关闭；需要时 HT_LIGHTHOUSE=1
const LIGHTHOUSE_ON = ["1", "true", "yes", "on"].includes(String(process.env.HT_LIGHTHOUSE || "").toLowerCase());
const NOTIFY_ENABLED = String(process.env.HT_NOTIFY || "1") !== "0";

const BOX_WIDTH = 48;
const BOX_INNER = 46;

const USER_AGENTS = [
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_15 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.70(0x1800462d) NetType/WIFI Language/zh_CN",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003131) NetType/WIFI Language/zh_CN",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.55(0x1800372d) NetType/4G Language/zh_CN",
    "Mozilla/5.0 (Linux; Android 14; PJD110 Build/UKQ1.230924.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/122.0.6261.120 Mobile Safari/537.36 XWEB/1220099 MMWEBSDK/20240402 MMWEBID/1234 MicroMessenger/8.0.49.2600(0x28003131) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64",
];
function pickUA() {
    return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

// ==================== 日志与边框 ====================
// emoji 按码点算宽度，避免代理对被当 4 宽导致右边框错位
function displayWidth(text) {
    let width = 0;
    for (const ch of String(text)) {
        const code = ch.codePointAt(0);
        if (code === 0xfe0f || code === 0xfe0e || code === 0x200d) continue;
        width += code > 0xff ? 2 : 1;
    }
    return width;
}
function pad(text, width) {
    let value = String(text);
    while (displayWidth(value) > width) value = [...value].slice(0, -1).join("");
    return value + " ".repeat(Math.max(0, width - displayWidth(value)));
}
function boxTop(title) {
    console.log("");
    console.log("╔" + "═".repeat(BOX_WIDTH) + "╗");
    console.log("║  " + pad(title, BOX_INNER) + "║");
}
function boxLine(label, value) {
    console.log("║  " + pad(`${label}: ${value}`, BOX_INNER) + "║");
}
function boxBottom() {
    console.log("╚" + "═".repeat(BOX_WIDTH) + "╝");
}
function accountFrame(index, total, title, source) {
    console.log("");
    console.log("┌" + "─".repeat(BOX_WIDTH) + "┐");
    console.log("│  " + pad(`🧩 账号 ${index} / ${total}　${title}`, BOX_INNER) + "│");
    console.log("│  " + pad(`🔗 来源: ${source}`, BOX_INNER) + "│");
    console.log("└" + "─".repeat(BOX_WIDTH) + "┘");
}
function hr() {
    console.log("");
    console.log("-".repeat(BOX_WIDTH));
}
function log(text) {
    console.log(`   ${text}`);
}
function brief(text, limit = 80) {
    const value = String(text === undefined || text === null ? "" : text).replace(/\s+/g, " ");
    return [...value].length <= limit ? value : [...value].slice(0, limit - 1).join("") + "…";
}

// ==================== 工具函数 ====================
function readTokenCache() {
    try {
        if (!fs.existsSync(TOKEN_CACHE_FILE)) return {};
        return JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, "utf8")) || {};
    } catch (e) {
        return {};
    }
}
function writeTokenCache(cache) {
    try {
        fs.mkdirSync(TOKEN_CACHE_DIR, { recursive: true });
        fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify(cache, null, 2), "utf8");
    } catch (e) {
        log(`⚠️ [缓存] 写入失败: ${brief(e.message || e, 50)}`);
    }
}
function shortToken(token = "") {
    const value = String(token || "");
    return value ? `${value.slice(0, 6)}***${value.slice(-6)}` : "-";
}
function maskPhone(phone = "") {
    return String(phone || "").replace(/^(\d{3})\d{4}(\d{4})$/, "$1****$2");
}
function randomUuid(len = 20) {
    const chars = "abcdef0123456789";
    let value = "";
    for (let i = 0; i < len; i++) value += chars[Math.floor(Math.random() * chars.length)];
    return value;
}
function wait(ms) {
    return new Promise(r => setTimeout(r, ms));
}
function ts(date = new Date()) {
    const p = n => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}
function todayStr() {
    return ts().slice(0, 10);
}
function dateOf(value) {
    if (!value && value !== 0) return "";
    if (value instanceof Date) return ts(value).slice(0, 10);
    if (typeof value === "number") {
        const ms = value > 1e12 ? value : value * 1000; // 兼容秒 / 毫秒时间戳
        return ts(new Date(ms)).slice(0, 10);
    }
    const m = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : "";
}
function isTokenError(message) {
    return /401|403|token|登录|授权|失效|过期|no-show-toast/i.test(String(message || ""));
}
function isAlreadySigned(message) {
    return /\b1019\b|已签|已经签|签到过|重复|already/i.test(String(message || ""));
}
function isActivityClosed(message) {
    return /活动(还没有开始|未开始|已经结束|已结束)|已经结束|已结束|\b002\b|\b1009\b|\b500\b/.test(String(message || ""));
}
function jsonBrief(value, len = 160) {
    try {
        return JSON.stringify(value).slice(0, len);
    } catch {
        return String(value).slice(0, len);
    }
}
// 把 "HTTP 500: {"code":"K009","message":"需达到3级"}" 提炼成 "K009 需达到3级"
function errText(err, len = 40) {
    const raw = String(err?.message || err || "");
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
        try {
            const body = JSON.parse(m[0]);
            const message = body.message || body.msg || body.error || "";
            const code = body.code ? `${body.code} ` : "";
            if (message) return `${code}${message}`.slice(0, len);
        } catch {}
    }
    return raw.replace(/^HTTP \d+:\s*/, "").slice(0, len);
}

const LEVEL_KEYS = [
    "level_name", "levelName", "member_level_name", "memberLevelName",
    "grade_name", "gradeName", "member_grade", "memberGrade",
    "level", "grade", "growth_level",
];
const LEVEL_NUM_KEYS = ["level", "member_level", "memberLevel", "grade", "growth_level"];

function describeLevel(member = {}) {
    let name = "";
    for (const key of LEVEL_KEYS) {
        const value = member[key];
        if (typeof value === "string" && value.trim() && !/^\d+$/.test(value.trim())) {
            name = value.trim();
            break;
        }
    }
    let number = null;
    for (const key of LEVEL_NUM_KEYS) {
        const value = Number(member[key]);
        if (Number.isFinite(value) && value > 0) {
            number = value;
            break;
        }
    }
    if (!name && number === null) return "";
    const parts = [];
    if (name) parts.push(name);
    if (number !== null) parts.push(`Lv.${number}`);
    return parts.join(" ");
}

// ==================== YYB_SERVER 解析 ====================
function parseServers() {
    const raw = (process.env.YYB_SERVER || "").trim();
    if (!raw) return [];
    const accounts = [];
    raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean).forEach((line, idx) => {
        let remark = "";
        let body = line;
        if (body.includes("#")) {
            [body, remark] = body.split("#", 2);
            body = body.trim();
            remark = remark.trim();
        }
        const at = body.lastIndexOf("@");
        if (at < 0) return;
        let server = body.slice(0, at).trim().replace(/\/+$/, "");
        const ref = body.slice(at + 1).trim();
        if (!server || !ref) return;
        if (!/^https?:\/\//i.test(server)) server = "http://" + server;
        accounts.push({ name: remark || `账号${idx + 1}`, server, ref });
    });
    return accounts;
}

// ==================== 任务类 ====================
class Task {
    constructor(account, index, total) {
        this.index = index;
        this.total = total;
        this.name = account.name;
        this.server = account.server;
        this.ref = String(account.ref);
        this.token = "";
        this.refreshToken = "";
        this.communityToken = "";
        this.uuid = randomUuid();
        this.member = {};
        this.points = 0;
        this.loginText = "未登录";
        this.result = {
            index, name: account.name, ok: true,
            loginText: "未登录", uname: "", phone: "", level: "", memberId: "",
            pointsBefore: null, pointsAfter: null,
            signText: "", siteText: "", lighthouseText: "", drawText: "", browseText: "",
            drawCount: 0, errors: [],
        };
    }

    pushSum(text) {
        this.result.errors.push(text);
    }

    // ---------- YYB-GO 调用 ----------
    async yybGet(endpoint, body) {
        const url = `${this.server}${endpoint}`;
        const { data } = await axios.post(url, body, {
            headers: { "content-type": "application/json" },
            timeout: 45000,
            validateStatus: () => true,
        });
        if (!data || data.code !== 0) {
            throw new Error(`YYB-GO ${endpoint} 失败: ${data?.message || data?.error || jsonBrief(data, 200)}`);
        }
        let result = data.data?.result;
        if (typeof result === "string") {
            try { result = JSON.parse(result); } catch { result = {}; }
        }
        return result || {};
    }
    async getPhoneAuthData() {
        const result = await this.yybGet("/wxapp/getPhoneNumber", { app_id: MINI_APP_ID, ref: this.ref });
        const raw = result.raw || result;
        const edata = raw.encryptedData || result.encryptedData || "";
        const iv = raw.iv || result.iv || "";
        if (!edata || !iv) throw new Error(`getPhoneNumber 未返回 encryptedData/iv: ${jsonBrief(result, 200)}`);
        return { edata, iv };
    }
    async getLoginCode() {
        const result = await this.yybGet("/wxapp/getCode", { app_id: MINI_APP_ID, ref: this.ref });
        const code = result.code || result.jsCode || "";
        if (!code) throw new Error("getCode 未返回 code");
        return code;
    }

    // ---------- 缓存 ----------
    cacheKey() {
        return this.ref;
    }
    getCachedToken() {
        return readTokenCache()[this.cacheKey()] || null;
    }
    saveCachedToken() {
        if (!this.token) return;
        const cache = readTokenCache();
        cache[this.cacheKey()] = {
            accessToken: this.token,
            refreshToken: this.refreshToken,
            communityToken: this.communityToken,
            uuid: this.uuid,
            userInfo: this.member || {},
            updatedAt: ts(),
        };
        writeTokenCache(cache);
    }
    removeCachedToken() {
        const cache = readTokenCache();
        if (cache[this.cacheKey()]) {
            delete cache[this.cacheKey()];
            writeTokenCache(cache);
        }
        this.token = "";
        this.refreshToken = "";
        this.communityToken = "";
    }
    applyToken(data = {}) {
        this.token = data.accessToken || data.token || "";
        this.refreshToken = data.refreshToken || "";
        this.communityToken = data.communityToken || "";
        if (data.uuid) this.uuid = data.uuid;
        this.member = data.userInfo || {};
    }

    // ---------- HTTP ----------
    headers(extra = {}, auth = true, isJson = false) {
        const headers = {
            Connection: "keep-alive",
            envVersion: "release",
            "Content-Type": isJson ? "application/json" : "application/x-www-form-urlencoded",
            uuid: this.uuid,
            "Accept-Encoding": "gzip,compress,br,deflate",
            "User-Agent": pickUA(),
            Referer: `https://servicewechat.com/${MINI_APP_ID}/${PAGE_VERSION}/page-frame.html`,
            ...extra,
        };
        if (auth) {
            headers.Authorization = this.token;
            if (this.communityToken) headers["X-Haday-Token"] = this.communityToken;
        }
        return headers;
    }
    async request(pathname, { method = "GET", params, data, auth = true, isJson = false, base = API_BASE, timeout = 20000 } = {}) {
        const options = {
            method,
            url: `${base}${pathname}`,
            params,
            headers: this.headers({}, auth, isJson),
            timeout,
            validateStatus: () => true,
        };
        if (data !== undefined) options.data = isJson ? data : new URLSearchParams(data).toString();

        const { data: result, status } = await axios.request(options);
        if (status === 401 || status === 403) throw new Error(`HTTP ${status}: ${result?.message || jsonBrief(result)}`);
        if (status < 200 || status >= 300) throw new Error(`HTTP ${status}: ${jsonBrief(result)}`);
        if (result && typeof result === "object" && result.code && !["200", "0"].includes(String(result.code))) {
            throw new Error(`${result.code} ${result.message || result.msg || jsonBrief(result)}`.trim());
        }
        return result;
    }

    // ---------- 登录 ----------
    async getArticleIds() {
        try {
            const result = await this.request("/pages/REGISTRATION_AGREEMENT,PRIVACY_PROTECTION_CLAUSE/articles/list", {
                base: BASE_API, auth: false,
            });
            return Array.isArray(result) ? result.map(i => i.article_id).filter(Boolean).join(",") : "";
        } catch {
            return "";
        }
    }
    async loginByWxCode() {
        log("🎫 [登录] YYB 取码 + 手机号授权…");
        const { edata, iv } = await this.getPhoneAuthData();
        const code = await this.getLoginCode();
        const articleIds = await this.getArticleIds();
        const params = { edata, iv, code, uuid: this.uuid, article_ids: articleIds, app_versions: "1.0.0" };
        const result = await this.request("/wechat/mini/phoneNew/login", {
            method: "POST", params, auth: false, timeout: 30000,
        });
        const token = result?.access_token || result?.accessToken || "";
        if (!result?.success || !token) throw new Error(`登录未返回token: ${jsonBrief(result, 200)}`);
        this.token = token;
        this.refreshToken = result.refresh_token || result.refreshToken || "";
        await this.loginCommunityToken().catch(() => {});
        this.saveCachedToken();
        this.loginText = "取码登录";
        log(`✅ [登录] 成功 · 令牌 ${shortToken(this.token)}`);
    }
    async refreshAccessToken() {
        if (!this.refreshToken) return false;
        try {
            const result = await this.request("/passport/token", {
                method: "POST", data: { refresh_token: this.refreshToken }, auth: false,
            });
            const token = result?.accessToken || result?.access_token || "";
            if (!token) return false;
            this.token = token;
            this.refreshToken = result.refreshToken || result.refresh_token || this.refreshToken;
            await this.loginCommunityToken().catch(() => {});
            this.saveCachedToken();
            log(`♻️ [令牌] 续期成功 · ${shortToken(this.token)}`);
            return await this.checkToken();
        } catch (e) {
            log(`⚠️ [令牌] 续期失败：${brief(e.message || e, 50)}`);
            return false;
        }
    }
    async loginCommunityToken() {
        if (!this.token) return;
        try {
            const result = await this.request("/wx/auth/loginByToken", {
                method: "POST", base: COMMUNITY_BASE,
                data: { access_token: this.token }, auth: false, isJson: true,
            });
            this.communityToken = result?.data || result || "";
            this.saveCachedToken();
        } catch {}
    }
    async checkToken() {
        try {
            const info = await this.request("/members");
            if (info?.member_id) {
                this.member = info;
                return true;
            }
            return false;
        } catch {
            return false;
        }
    }

    // ---------- 会员 / 积分 ----------
    async loadMember() {
        const info = await this.request("/members");
        if (info?.member_id) {
            this.member = info;
            this.saveCachedToken();
        }
        const uname = this.member?.uname || this.member?.nickname || "-";
        const phone = this.member?.mobile ? maskPhone(this.member.mobile) : "未绑定";
        const level = describeLevel(this.member) || "未知";
        this.result.uname = uname;
        this.result.phone = phone;
        this.result.level = level;
        this.result.memberId = String(this.member?.member_id || "");
        log(`👤 [会员] ${uname} · 📱 ${phone} · 🆔 ${this.result.memberId || "-"}`);
        log(`🏅 [等级] ${level}`);
    }
    async readPoints() {
        try {
            const result = await this.request("/members/points/current");
            const value = Number(result?.consum_point ?? result?.get ?? NaN);
            if (Number.isFinite(value)) return value;
        } catch (e) {
            if (isTokenError(e.message)) throw e;
        }
        return Number(this.member?.consum_point || 0);
    }
    async markPoints(label, before) {
        const current = await this.readPoints();
        const diff = current - before;
        if (diff !== 0) log(`🪙 [积分] ${label} ${before} → ${current}（${diff > 0 ? "+" : ""}${diff}）`);
        return current;
    }

    // ---------- 签到 ----------
    async getSignActivity() {
        const result = await this.request("/sign/activity/code", { params: { activityCode: "" } });
        if (!result?.activity_code) throw new Error(`活动信息异常: ${jsonBrief(result)}`);
        return {
            code: result.activity_code,
            name: result.activity_name || "签到领积分",
            start: dateOf(result.start_time),
            end: dateOf(result.end_time),
        };
    }

    async getSignInfo(activityCode) {
        const info = await this.request("/sign/activity/member/info", { params: { activityCode } });
        const logs = Array.isArray(info?.sign_logs_volist) ? info.sign_logs_volist : [];
        const today = todayStr();
        const signedToday = logs.some(l => dateOf(l.sign_time || l.create_time) === today);
        const month = today.slice(0, 7);
        const monthCount = logs.filter(l => dateOf(l.sign_time || l.create_time).slice(0, 7) === month).length;

        // 连签：从今天（未签则从昨天）向前数连续日期
        const days = new Set(logs.map(l => dateOf(l.sign_time || l.create_time)).filter(Boolean));
        let streak = 0;
        const cursor = new Date();
        if (!signedToday) cursor.setDate(cursor.getDate() - 1);
        while (days.has(dateOf(cursor))) {
            streak += 1;
            cursor.setDate(cursor.getDate() - 1);
        }
        return { logs, signedToday, monthCount, streak, total: logs.length };
    }

    async getQuiz() {
        try {
            const result = await this.request("/sign/activity/quiz/today");
            const quiz = result?.data || result || {};
            const answers = Array.isArray(quiz.answer_list) ? quiz.answer_list : [];
            return { quiz, answers };
        } catch {
            return { quiz: {}, answers: [] };
        }
    }

    async doSign(activityCode, quizInfo) {
        const answers = quizInfo?.answers || [];
        const answerId = answers[0]?.id;
        const answerText = answers[0]?.answer;
        const payloads = [];
        if (answerId !== undefined) payloads.push({ activity_code: activityCode, fill_date: "", answer_id: answerId });
        if (answerText) payloads.push({ activity_code: activityCode, fill_date: "", answer: answerText });
        payloads.push({ activity_code: activityCode, fill_date: "" });

        for (const payload of payloads) {
            try {
                const result = await this.request("/sign/activity/sign", { method: "POST", isJson: true, data: payload });
                const text = jsonBrief(result);
                if (result?.is_sign === true || result?.success === true || result?.is_sign === 1) return { ok: true, raw: result };
                if (isAlreadySigned(text)) return { ok: true, already: true, raw: result };
                if (/答题|答案|answer/i.test(text)) continue;
                return { ok: false, raw: result, message: text };
            } catch (e) {
                const message = String(e.message || e);
                if (isAlreadySigned(message)) return { ok: true, already: true, message };
                if (/答题|答案|answer/i.test(message)) continue;
                return { ok: false, message };
            }
        }
        return { ok: false, message: "签到接口无有效响应" };
    }

    async signTask() {
        const activity = await this.getSignActivity();
        log(`📅 [活动] ${activity.name} ${activity.code} · ${activity.start}~${activity.end}`);

        let info = await this.getSignInfo(activity.code);
        if (info.signedToday) {
            log(`⏭️ [签到] 今日已签到 · 连签 ${info.streak} 天 · 本月 ${info.monthCount} 次`);
            this.result.signText = `今日已签到（连签 ${info.streak} 天）`;
            return;
        }

        const quizInfo = await this.getQuiz();
        if (quizInfo.quiz?.question) {
            const options = (quizInfo.answers || []).map(a => a.answer).filter(Boolean).join(" / ");
            const question = String(quizInfo.quiz.question).slice(0, 40);
            log(`📝 [答题] ${question}…（${options || "无选项"}）`);
        }

        const result = await this.doSign(activity.code, quizInfo);
        await wait(1200);
        info = await this.getSignInfo(activity.code);
        if (info.signedToday) {
            const correct = result?.raw?.user_correct;
            const extra = correct === true ? " · 答题正确" : correct === false ? " · 答题错误" : "";
            log(`✅ [签到] 成功${extra} · 连签 ${info.streak} 天 · 本月 ${info.monthCount} 次`);
            this.result.signText = `成功${extra}（连签 ${info.streak} 天 · 本月 ${info.monthCount} 次）`;
            return;
        }
        const reason = result?.message || jsonBrief(result?.raw);
        log(`⚠️ [签到] 未确认：${brief(reason, 50)}`);
        this.result.signText = `未确认（${brief(reason, 30)}）`;
        this.result.ok = false;
        this.pushSum("签到未确认");
    }

    // ---------- 站点打卡 ----------
    async siteTask() {
        const status = await this.request("/site/activity/status");
        const all = Array.isArray(status?.sites) ? status.sites : [];
        // 灯塔工厂不是打卡站点，走 /lighthouse 答题模块，这里必须排除
        const sites = all.filter(s => s.site_code !== "LIGHTHOUSE");
        if (!sites.length) {
            log("🏬 [站点] 活动未开放");
            this.result.siteText = "未开放";
            return;
        }
        const parts = [];
        let openedCount = 0;
        let done = 0;
        for (const site of sites) {
            const label = site.site_name || site.site_code;
            if (!site.opened) continue;
            openedCount += 1;
            if (site.checked) {
                done += 1;
                parts.push(`${label} 已签`);
                continue;
            }
            try {
                const result = await this.request("/site/activity/check_in", {
                    method: "POST", params: { site_code: site.site_code }, data: {},
                });
                if (result?.checked) {
                    done += 1;
                    parts.push(`${label} 打卡成功`);
                } else {
                    parts.push(`${label} 未确认`);
                }
                await wait(800);
            } catch (e) {
                parts.push(`${label} 失败(${errText(e, 24)})`);
            }
        }
        log(`🏬 [站点] ${done}/${openedCount} · ${parts.length ? parts.join(" · ") : "今日无开放站点"}`);
        this.result.siteText = `${done}/${openedCount}`;
    }

    // ---------- 灯塔答题 ----------
    // 抓包实测：答题会消耗积分（每题 2 分），答对也只回机会、不回积分，默认为负收益，故默认关闭
    async lighthouseTask() {
        let questions = [];
        try {
            const list = await this.request("/lighthouse/list");
            questions = Object.values(list || {}).filter(q => q && q.id);
        } catch (e) {
            log(`🗼 [灯塔] 跳过（${errText(e, 30)}）`);
            this.result.lighthouseText = "接口不可用";
            return;
        }
        if (!questions.length) {
            this.result.lighthouseText = "无题目";
            return;
        }
        const pending = questions.filter(q => q.correct === null && q.member_answer === null);
        if (!pending.length) {
            log(`🗼 [灯塔] ${questions.length} 题已全部作答`);
            this.result.lighthouseText = "已完成";
            return;
        }
        if (!LIGHTHOUSE_ON) {
            log(`🗼 [灯塔] ${pending.length} 题未答，已跳过（答题扣积分，需要时设 HT_LIGHTHOUSE=1）`);
            this.result.lighthouseText = `跳过 ${pending.length} 题`;
            return;
        }
        let right = 0;
        let broke = "";
        for (const q of pending) {
            const options = Array.isArray(q.options) ? q.options : [];
            let answered = false;
            for (const option of options) {
                try {
                    const result = await this.request("/lighthouse/doAnswer", {
                        method: "POST", params: { question_id: q.id, answer_id: option.id }, data: {},
                    });
                    if (result?.correct === true) {
                        right += 1;
                        answered = true;
                        break;
                    }
                } catch (e) {
                    if (isTokenError(e.message)) throw e;
                    broke = errText(e, 30);
                }
                await wait(600);
            }
            if (!answered && broke) {
                log(`🗼 [灯塔] 答题中断：${broke}`);
                break;
            }
        }
        log(`🗼 [灯塔] 作答 ${pending.length} 题 · 答对 ${right} 题`);
        this.result.lighthouseText = `${right}/${pending.length}`;
    }

    // ---------- 抽奖 ----------
    async drawOne(activityCode) {
        const result = await this.request("/lucky/activity/extract", { params: { activityCode } });
        const record = result?.lucky_record_vo || result?.record || null;
        return record ? (record.prize_name || record.prize_desc || "未知奖品") : "";
    }

    async lotteryTask() {
        const lines = [];
        let totalDraw = 0;
        const allPrizes = [];
        for (const code of LOTTERY_CODES) {
            try {
                await this.request(`/lucky/task/getLoginOpporturnity/${code}`, { method: "PUT", data: {} }).catch(() => {});
                const pack = await this.request(`/lucky/task/package/${code}`).catch(() => null);
                const opp = await this.request("/lucky/activity/opporturnity", { params: { activityCode: code } });
                const canUse = Number(opp?.can_use ?? opp?.opportunity_num ?? 0);

                const pendingTask = pack
                    ? Number(pack.today_available_task_number || 0) - Number(pack.today_obtained_task_number || 0)
                    : 0;
                const title = pendingTask > 0 ? `（可做任务 ${pendingTask} 个）` : "";
                if (canUse <= 0) {
                    log(`🎯 [抽奖] ${code}：剩余 0 次${title}`);
                    lines.push(`${code} 0 次`);
                    continue;
                }
                const times = Math.min(canUse, MAX_DRAW);
                const prizes = [];
                let failReason = "";
                for (let i = 0; i < times; i++) {
                    try {
                        const prize = await this.drawOne(code);
                        if (!prize) { failReason = "接口未返回奖品"; break; }
                        prizes.push(prize);
                    } catch (e) {
                        failReason = errText(e, 40);
                        break;
                    }
                    await wait(1500);
                }
                if (prizes.length) {
                    totalDraw += prizes.length;
                    allPrizes.push(...prizes);
                    const stat = {};
                    prizes.forEach(p => { stat[p] = (stat[p] || 0) + 1; });
                    const detail = Object.entries(stat).map(([k, v]) => (v > 1 ? `${k} ×${v}` : k)).join(" · ");
                    log(`🎯 [抽奖] ${code} 抽 ${prizes.length} 次：${detail}`);
                    lines.push(`${code} ${prizes.length} 次`);
                } else {
                    log(`🎯 [抽奖] ${code}：未成功${failReason ? `（${failReason}）` : ""}`);
                    lines.push(`${code} 未成功`);
                }
            } catch (e) {
                const message = String(e.message || e);
                if (isActivityClosed(message)) {
                    log(`🎯 [抽奖] ${code}：${errText(e, 30) || "活动不可用"}`);
                } else if (isTokenError(message)) {
                    throw e;
                } else {
                    log(`🎯 [抽奖] ${code}：${errText(e, 40)}`);
                }
            }
            await wait(1000);
        }
        this.result.drawCount = totalDraw;
        this.result.drawText = lines.length ? lines.join(" · ") : "无活动";
        if (allPrizes.length) {
            const stat = {};
            allPrizes.forEach(p => { stat[p] = (stat[p] || 0) + 1; });
            this.result.prizes = Object.entries(stat).map(([k, v]) => (v > 1 ? `${k} ×${v}` : k));
        }
    }

    // ---------- 浏览任务 ----------
    async browseTask() {
        await this.request("/members/browsePage", { method: "POST", data: {} }).catch(() => {});
        await wait(800);
        const seconds = 10 + Math.floor(Math.random() * 6);
        try {
            const result = await this.request("/members/commnity/brosing/duration/add", {
                method: "POST", params: { seconds }, data: {},
            });
            const text = typeof result === "string" ? result.trim() : "";
            const note = text && text !== "success" && text !== "fail" ? `（${text}）` : "";
            log(`👀 [浏览] 已提交 ${seconds}s${note}`);
            this.result.browseText = `已提交 ${seconds}s`;
        } catch (e) {
            log(`👀 [浏览] 跳过（${brief(e.message || e, 30)}）`);
            this.result.browseText = "跳过";
        }
    }

    // ---------- 主流程 ----------
    async run() {
        const cached = this.getCachedToken();
        if (cached?.accessToken) {
            this.applyToken(cached);
            if (await this.checkToken()) {
                this.loginText = "缓存复用";
                log(`📦 [缓存] 命中 · 令牌 ${shortToken(this.token)}`);
            } else {
                log("♻️ [缓存] 令牌失效，尝试续期…");
                if (await this.refreshAccessToken()) {
                    this.loginText = "续期成功";
                } else {
                    this.removeCachedToken();
                }
            }
        }
        if (!this.token) {
            await this.loginByWxCode();
            if (!this.token) {
                this.loginText = "登录失败";
                this.result.loginText = this.loginText;
                this.result.ok = false;
                this.result.errors.push("登录失败");
                return;
            }
        }
        this.result.loginText = this.loginText;
        log(`🔐 [登录态] ${this.loginText} · 令牌 ${shortToken(this.token)}`);

        await this.loadMember();
        const startPoints = await this.readPoints();
        this.points = startPoints;
        this.result.pointsBefore = startPoints;
        log(`🪙 [积分] 当前 ${startPoints}`);

        await this.browseTask();
        await this.signTask();
        this.points = await this.markPoints("签到", this.points);

        await this.siteTask();
        this.points = await this.markPoints("站点", this.points);

        await this.lighthouseTask();
        this.points = await this.markPoints("灯塔", this.points);

        await this.lotteryTask();
        this.points = await this.markPoints("抽奖", this.points);

        const finalPoints = await this.readPoints();
        this.result.pointsAfter = finalPoints;
        const delta = finalPoints - startPoints;
        log(`🪙 [积分] ${startPoints} → ${finalPoints}（今日 ${delta >= 0 ? "+" : ""}${delta}）`);
    }
}

// ==================== 统计输出 ====================
function deltaText(before, after) {
    if (before === null && after === null) return "未知";
    if (before === null || after === null) return `${after === null ? before : after}`;
    const diff = after - before;
    return `${after} (${diff >= 0 ? "+" : ""}${diff})`;
}

function printPointsSummary(results) {
    const known = results.filter(r => r.pointsAfter !== null);
    const gained = known.reduce((sum, r) => sum + Math.max(0, (r.pointsAfter || 0) - (r.pointsBefore || r.pointsAfter || 0)), 0);
    const drawTotal = results.reduce((sum, r) => sum + (r.drawCount || 0), 0);
    boxTop("📈 本次积分统计");
    boxLine("🎯 本轮新增", `${gained} 积分`);
    boxLine("🏦 积分合计", known.length ? `${known.reduce((s, r) => s + (r.pointsAfter || 0), 0)}（${known.length} 个账号）` : "接口未返回");
    boxLine("🎁 抽奖次数", `${drawTotal} 次`);
    boxBottom();
    for (const r of results) {
        if (r.pointsAfter === null && r.pointsBefore === null) continue;
        console.log(`   💰 账号 ${r.index} · ${r.name}`);
        console.log(`      积分：${deltaText(r.pointsBefore, r.pointsAfter)}　🎁 抽奖：${r.drawCount || 0} 次`);
        if (r.prizes?.length) console.log(`      奖品：${r.prizes.join(" · ")}`);
    }
}

function buildNotice(results) {
    const lines = [`【${APP_NAME}】每日任务 ${VERSION}`];
    for (const r of results) {
        lines.push("");
        lines.push(`${r.ok ? "✅" : "❌"} 账号${r.index} ${r.name}`);
        lines.push(`会员：${r.uname || "未知"} ${r.phone ? "· " + r.phone : ""}`);
        lines.push(`等级：${r.level || "未知"}`);
        lines.push(`登录态：${r.loginText}`);
        lines.push(`积分：${deltaText(r.pointsBefore, r.pointsAfter)}`);
        lines.push(`签到：${r.signText || "未完成"}`);
        lines.push(`站点：${r.siteText || "-"}`);
        lines.push(`抽奖：${r.drawText || "-"}`);
        if (!r.ok && r.errors.length) lines.push(`异常：${r.errors.join(" / ")}`);
    }
    return lines.join("\n");
}

async function sendNotify(title, content) {
    if (!NOTIFY_ENABLED) {
        log("ℹ️ [通知] HT_NOTIFY=0，已关闭通知");
        return;
    }
    for (const file of ["/ql/data/scripts/sendNotify.js", "/ql/scripts/sendNotify.js", path.join(__dirname, "sendNotify.js")]) {
        try {
            if (!fs.existsSync(file)) continue;
            const mod = require(file);
            const sender = mod?.sendNotify || mod?.default || mod;
            if (typeof sender === "function") {
                await sender(title, content);
                log("📨 [通知] 已通过青龙 sendNotify.js 推送");
                return;
            }
        } catch (e) {
            log(`⚠️ [通知] ${brief(e.message || e, 50)}`);
        }
    }
    const token = process.env.PUSHPLUS_TOKEN || "";
    if (!token) return;
    try {
        const { data } = await axios.post("https://www.pushplus.plus/send", {
            token, title, content, template: "txt",
        }, { timeout: 15000 });
        if (data?.code === 200) log("📮 [通知] PushPlus 推送成功");
    } catch {}
}

// ==================== 入口 ====================
(async () => {
    const accounts = parseServers();
    if (!accounts.length) {
        console.log("❌ 未配置环境变量 YYB_SERVER（格式: 地址@账号标识#备注，多账号每行一条）");
        return;
    }

    boxTop(`🌊 ${APP_NAME} · YYB-GO ${VERSION}`);
    boxLine("🕒 启动时间", ts());
    boxLine("🔢 账号数量", `${accounts.length} 个`);
    boxLine("🎯 抽奖上限", `每个活动 ${MAX_DRAW} 次`);
    boxLine("🗼 灯塔答题", LIGHTHOUSE_ON ? "开启" : "关闭（扣积分）");
    boxLine("📮 通知", NOTIFY_ENABLED ? "开启" : "关闭");
    boxLine("🗂️ 缓存", "haitian_token_cache.json");
    boxBottom();

    const results = [];
    for (let i = 0; i < accounts.length; i++) {
        const account = accounts[i];
        accountFrame(i + 1, accounts.length, account.name, `YYB ${account.server}@${account.ref}`);
        const task = new Task(account, i + 1, accounts.length);
        try {
            await task.run();
        } catch (e) {
            const message = String(e.message || e);
            log(`❌ [异常] ${brief(message, 70)}`);
            task.result.ok = false;
            if (task.result.loginText === "未登录") {
                task.loginText = task.result.loginText = "登录失败";
            }
            task.result.errors.push(brief(message, 60));
        }
        const r = task.result;
        console.log(`   ${r.ok ? "✅" : "❌"} [完成] ${r.ok ? "该账号任务执行完成" : "该账号存在失败项"}`);
        results.push(r);
        hr();
        if (i < accounts.length - 1) {
            log(`⏳ 等待 1.5s 后执行下一个账号...`);
            await wait(1500);
        }
    }

    // 明细
    console.log("");
    for (const r of results) {
        console.log(`${r.ok ? "✅" : "❌"} 【账号 ${r.index} · ${r.name}】`);
        console.log(`   👤 [会员] ${r.uname || "未知"}${r.phone ? `　📱 ${r.phone}` : ""}${r.memberId ? `　🆔 ${r.memberId}` : ""}`);
        console.log(`   🏅 [等级] ${r.level || "未知"}`);
        console.log(`   🔐 [登录态] ${r.loginText}`);
        console.log(`   💰 [积分] ${deltaText(r.pointsBefore, r.pointsAfter)}`);
        console.log(`   📅 [签到] ${r.signText || "未完成"}`);
        console.log(`   🏬 [站点] ${r.siteText || "-"}`);
        console.log(`   🗼 [灯塔] ${r.lighthouseText || "-"}`);
        console.log(`   🎯 [抽奖] ${r.drawText || "-"}`);
        if (r.prizes?.length) console.log(`   🎁 [奖品] ${r.prizes.join(" · ")}`);
        console.log(`   👀 [浏览] ${r.browseText || "-"}`);
        if (!r.ok && r.errors.length) console.log(`   ⚠️ [失败] ${brief(r.errors.join(" / "), 80)}`);
    }

    // 本次积分统计（在"执行汇总"之前）
    console.log("");
    printPointsSummary(results);

    const success = results.filter(r => r.ok).length;
    const cachedCount = results.filter(r => r.loginText === "缓存复用" || r.loginText === "续期成功").length;
    const loginFail = results.filter(r => /失败|未登录/.test(r.loginText)).length;
    const known = results.filter(r => r.pointsAfter !== null);
    boxTop(`🏁 🌊 ${APP_NAME} 执行汇总`);
    boxLine("📊 执行结果", `成功 ${success} / 失败 ${results.length - success} / 共 ${results.length}`);
    boxLine("🔐 登录态", `缓存 ${cachedCount} · 登录异常 ${loginFail}`);
    boxLine("🏦 积分合计", known.length ? `${known.reduce((s, r) => s + (r.pointsAfter || 0), 0)}` : "接口未返回");
    boxLine("🎁 抽奖合计", `${results.reduce((s, r) => s + (r.drawCount || 0), 0)} 次`);
    boxLine("🕒 结束时间", ts());
    boxBottom();

    await sendNotify(`🌊 ${APP_NAME} 任务完成`, buildNotice(results));
})();
//（注：内容由AI生成）