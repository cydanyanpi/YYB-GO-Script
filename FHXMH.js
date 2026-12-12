// name: 飞鹤星妈会
// 版本: v1.1.9（2026-12-13）
//   新增：积分小任务自动做——阅览北纬47°好物(+1/天)、玩连连看小游戏(+5/周)；抓包确认 receive→complete 即发分
//   调整：冲榜目标名次由"前四"改为"3-4 名"；FHXMH_RANK_TARGET 支持 3-4 / 3~4 / 单个数字写法
//   调整：FHXMH_GAME_DATES 日期闸门精确到分钟，兼容纯日期写法
//         2026-11-26（整天）/ 2026-11-26 10:30（从该时刻到当天结束）/ 2026-11-26 10:30~2026-11-30 18:00（精确窗口）
//   调整：冲榜模式下非冲榜账号不再闯关，改为只签到+看排名；冲榜账号照常争 3-4 名
//   新增：FHXMH_RANK_ACCOUNT 指定冲榜账号（争 3-4 名）：看排名→算落后分→只提交一局冲进 3-4 名
//   调整：取消闯关分数 400 上限；分数区间完全由 FHXMH_GAME_SCORE_RANGE / MIN / MAX 变量控制，不设封顶
//   新增：FHXMH_ACCOUNT 指定只跑第几个账号（2 / 1,3 / 1-3 / 3-）
//   优化：启动做 rrx 域名 DNS 自检；闯关 DNS 失败给出容器 DNS 修复提示；
//         闯关失败不再把整个账号判失败（签到成功即算成功，游戏异常单独统计）
//   修复：登录缺 /ma/login 回落、code 失效换码重试、缓存校验区分鉴权失败与网络抖动、
//         PushPlus 变量名笔误（PLUSPLUS_TOKEN → PUSHPLUS_TOKEN）、中文/emoji 边框错位
// cron: 8 15,3 * * *
// 环境变量（游戏配置）：
//   FHXMH_ACCOUNT                  可选，只运行第几个账号：2 / 1,3 / 1-3 / 3-（3 到末尾），留空=全部
//   FHXMH_RANK_ACCOUNT             可选，冲榜账号序号（格式同上）：仅这些账号闯关冲榜（每轮 1 局）；其余账号只签到+看排名、不闯关
//   FHXMH_RANK_TARGET              冲榜目标名次区间，默认 3-4：支持 3-4 / 3~4 / 单个数字（如 4=前4）
//   FHXMH_RANK_BUFFER              冲榜额外余量分数，默认 10（确保稳超目标名次）
//   FHXMH_GAME=1/0                 闯关开关，默认 1 开启；0/false/off 关闭（关闭后仍巡检排行榜，只读不提交）
//   FHXMH_POINTS_TASKS=1/0         积分小任务开关，默认 1 开启（北纬47°+1/天、连连看+5/周）
//   FHXMH_POINTS_WAIT              积分任务上报前模拟浏览的等待秒数，默认 3
//   FHXMH_DUMP_TODOS=1             调试：完整打印任务列表接口原始响应（只读，研究任务自动化用）
//   FHXMH_GAME_DATES               仅在这些日期/时刻闯关（北京时间，精确到分钟）；未命中只检测排名
//                                 支持：2026-11-26（整天）/ 2026-11-26 10:30（该时刻起至当天结束）
//                                       / 2026-11-26 10:30~2026-11-30 18:00（精确区间）/ 多个用逗号分隔
//   FHXMH_GAME_SCORE_RANGE         每局分数区间，一个变量即可，例如 300-800（无上限，可自定义任意区间）
//   FHXMH_GAME_PLAYS_RANGE         每次每账号局数区间，例如 5-10
//   FHXMH_GAME_WAIT_RANGE          每局等待秒数区间，例如 30-60
//   FHXMH_GAME_SCORE_MIN/MAX       兼容旧写法；未设置 RANGE 时生效
//   FHXMH_GAME_PLAYS_MIN/MAX       兼容旧写法；未设置 RANGE 时生效
//   FHXMH_GAME_WAIT_MIN/MAX        兼容旧写法；未设置 RANGE 时生效
//   FHXMH_GAME_SCORE               可选，设置后固定分数，覆盖随机区间
//   FHXMH_GAME_PLAYS               可选，设置后固定局数，覆盖随机局数
//   FHXMH_GAME_LEVEL               可选，指定起始关卡；0 = 自动
//   FHXMH_GAME_ACTIVITY_GUID       活动 GUID，默认 jntkxkaa
//   FHXMH_NOTIFY=0                 关闭青龙/PushPlus 通知
// 说明：闯关无法真实操作小游戏，脚本按目标分模拟对局并提交成绩（AES 加密与 H5 一致）；分数越高排名越靠前，但异常分值会被后台判定异常并封禁，建议小号先试
const axios = require("axios");
const dns = require("dns");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Token 缓存
const TOKEN_CACHE_DIR = path.join(__dirname, "token_caches");
const TOKEN_CACHE_FILE = path.join(TOKEN_CACHE_DIR, "fhxmh_token_cache.json");

function readTokenCache() {
    try {
        if (!fs.existsSync(TOKEN_CACHE_FILE)) return {};
        return JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, "utf-8")) || {};
    } catch { return {}; }
}

function writeTokenCache(cache) {
    try {
        fs.mkdirSync(TOKEN_CACHE_DIR, { recursive: true });
        fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify(cache, null, 2), "utf-8");
    } catch (e) { console.log("⚠️ 缓存写入失败:", e.message); }
}
function cacheKey(server, ref) { return `${server}|${ref}`; }

// 静默解析缓存键里的标识：兼容老版本「纯标识」与「地址@标识[#备注]」两种键
function legacyRefOf(key) {
    const value = String(key || "").trim();
    if (!value) return "";
    if (!value.includes("@")) return value;
    let body = value;
    const hashIndex = body.lastIndexOf("#");
    const atIndexAll = body.lastIndexOf("@");
    if (hashIndex !== -1 && hashIndex > atIndexAll) body = body.slice(0, hashIndex);
    const atIndex = body.lastIndexOf("@");
    return atIndex === -1 ? body.trim() : body.slice(atIndex + 1).trim();
}

function removeCacheKey(key, ref) {
    const cache = readTokenCache();
    delete cache[key];
    for (const k of Object.keys(cache)) {
        if (k !== key && legacyRefOf(k) === ref) delete cache[k];
    }
    writeTokenCache(cache);
}

// ====================== YYB Go 账号（环境变量 YYB_SERVER = 地址@微信账号标识，多行） ======================
const SERVERS = (process.env.YYB_SERVER || "")
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
const NOTIFY_ON = String(process.env.FHXMH_NOTIFY ?? "1") !== "0";
function parseYybGoEntry(rawValue) {
    let value = String(rawValue || "").trim();
    if (!value) return { server: "", ref: "", note: "" };
    let note = "";
    const hashIndex = value.lastIndexOf("#");
    if (hashIndex > value.lastIndexOf("@") && hashIndex !== -1) {
        note = value.slice(hashIndex + 1).trim();
        value = value.slice(0, hashIndex).trim();
    }
    const atIndex = value.lastIndexOf("@");
    if (atIndex === -1) {
        console.log("   ❌ [账号] 格式应为 地址@标识[#备注]，当前值: " + value);
        return { server: "", ref: "", note: "" };
    }
    let server = value.slice(0, atIndex).trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
    const ref = value.slice(atIndex + 1).trim();
    if (!server || !ref) return { server: "", ref: "", note: "" };
    return { server, ref, note };
}

const BOX_WIDTH = 48;
const BOX_INNER = 46;

// ====================== 指定运行第几个账号 ======================
// FHXMH_ACCOUNT 支持：2 / 1,3 / 1-3 / 3-（3 到末尾）/ 留空=全部
const ACCOUNT_SPEC = String(process.env.FHXMH_ACCOUNT ?? process.env.FHXMH_ACCOUNTS ?? "").trim();
// FHXMH_RANK_ACCOUNT：指定哪些账号走"冲榜模式"（冲 RANK_LABEL 名），格式同 FHXMH_ACCOUNT
const RANK_SPEC = String(process.env.FHXMH_RANK_ACCOUNT ?? process.env.FHXMH_RANK_ACCOUNTS ?? "").trim();
// 冲榜目标名次区间：支持 "3-4" / "3~4" / 单个数字（如 4=前4，保持旧行为），默认 3-4
const RANK_TARGET_SPEC = String(process.env.FHXMH_RANK_TARGET || "3-4").trim();
const RANK_RANGE_M = RANK_TARGET_SPEC.match(/^(\d+)\s*[-~～]\s*(\d+)$/);
const RANK_TARGET_MIN = Math.max(1, Number(RANK_RANGE_M ? RANK_RANGE_M[1] : RANK_TARGET_SPEC) || 3); // 区间下限（展示用）
const RANK_TARGET = Math.max(RANK_TARGET_MIN, Number(RANK_RANGE_M ? RANK_RANGE_M[2] : RANK_TARGET_SPEC) || 4); // 达标上限 / 门槛名次
const RANK_LABEL = RANK_TARGET_MIN === RANK_TARGET ? String(RANK_TARGET) : `${RANK_TARGET_MIN}-${RANK_TARGET}`; // 展示文案
const RANK_BUFFER = Math.max(0, Number(process.env.FHXMH_RANK_BUFFER || 10) || 0); // 稳超目标名次的余量分，默认 10

// ====================== 积分小任务（阅览北纬47° / 连连看） ======================
// 抓包确认：BROWSE_PAGE 类型，receive → complete 即发分，服务端不校验微信侧真实行为
const POINTS_TASKS_ON = !/^(0|false|off|no)$/i.test(String(process.env.FHXMH_POINTS_TASKS ?? "1").trim()); // 默认开启
const POINTS_TASKS_WAIT = Math.max(0, Number(process.env.FHXMH_POINTS_WAIT || 3) || 0); // complete 前模拟浏览的等待秒数，默认 3
// 任务定义：从 todo/list 的 taskTodo 里按 id 精确匹配，避免名称/ID 变动误伤
const POINTS_TASK_DEFS = [
    { id: 1179, name: "阅览北纬47°好物小程序", credits: 1 },
    { id: 1139, name: "玩一玩连连看小游戏", credits: 5 },
];

function parseAccountIndices(spec, total) {
    const raw = String(spec || "").trim();
    const all = Array.from({ length: total }, (_, i) => i + 1);
    if (!raw) return { all: true, indices: all, invalid: [], spec: "" };
    const set = new Set();
    const invalid = [];
    for (const token of raw.split(/[,，;；\s]+/).map(s => s.trim()).filter(Boolean)) {
        const m = token.match(/^(\d+)\s*(?:[-~～至到]\s*(\d+)?)?$/);
        if (!m) { invalid.push(token); continue; }
        const hasRange = /[-~～至到]/.test(token);
        let start = Number(m[1]);
        let end = hasRange ? (m[2] ? Number(m[2]) : total) : start;
        if (start > end) [start, end] = [end, start];
        for (let i = start; i <= end; i++) {
            if (i >= 1 && i <= total) set.add(i);
            else invalid.push(String(i));
        }
    }
    const indices = [...set].sort((a, b) => a - b);
    return { all: !raw, indices, invalid, spec: raw };
}
const _VARIATION = /[\uFE0F\uFE0E\u200D]/g;

function displayWidth(text) {
    // 按码点遍历：split("") 会把 emoji 代理对拆成两个字符、算成 4 宽，导致边框错位
    return [...String(text).replace(_VARIATION, "")].reduce((n, ch) => n + (ch.codePointAt(0) > 0xFF ? 2 : 1), 0);
}

function padWidth(text, width) {
    let value = String(text);
    while (displayWidth(value) > width) value = value.slice(0, -1);
    return value + " ".repeat(Math.max(0, width - displayWidth(value)));
}

function boxTop(title) { console.log("\n╔" + "═".repeat(BOX_WIDTH) + "╗"); console.log("║  " + padWidth(title, BOX_INNER) + "║"); }
function boxLine(label, value) { console.log("║  " + padWidth(label + ": " + value, BOX_INNER) + "║"); }
function boxBottom() { console.log("╚" + "═".repeat(BOX_WIDTH) + "╝"); }
function accountFrame(index, total, title, source) {
    console.log("\n┌" + "─".repeat(BOX_WIDTH) + "┐");
    console.log("│  " + padWidth("🧩 账号 " + index + " / " + total + "　" + title, BOX_INNER) + "│");
    console.log("│  " + padWidth("🔗 来源: " + source, BOX_INNER) + "│");
    console.log("└" + "─".repeat(BOX_WIDTH) + "┘");
}
function hr() { console.log("\n" + "-".repeat(BOX_WIDTH)); }
function toInt(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? Math.trunc(n) : fallback; }
function brief(value, limit = 90) { const text = String(value ?? "").replace(/\n/g, " "); return text.length <= limit ? text : text.slice(0, limit - 1) + "…"; }

// ====================== DNS 诊断（容器解析不到 rrx 域名是常见故障） ======================
const RRX_DNS_HOSTS = ["open.rrx.cn", "ca.rrx.cn", "resinfo.rrx.cn"];
function isDnsError(msg) { return /EAI_AGAIN|ENOTFOUND|EAI_FAIL|getaddrinfo|EAI_NODATA/i.test(String(msg || "")); }
function dnsHint(msg) {
    if (!isDnsError(msg)) return "";
    return "｜容器 DNS 解析不到 rrx 域名，给容器配 DNS 223.5.5.5，或在 hosts 加 118.178.33.1 open.rrx.cn";
}
async function checkRrxDns() {
    const bad = [];
    for (const host of RRX_DNS_HOSTS) {
        try {
            await Promise.race([
                dns.promises.lookup(host),
                new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000)),
            ]);
        } catch { bad.push(host); }
    }
    return bad;
}
async function captureLogs(fn) {
    const lines = [];
    const original = console.log;
    console.log = (...args) => {
        const line = args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ");
        original("   " + line);
        lines.push(line);
    };
    try { await fn(); } finally { console.log = original; }
    return lines;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
let userIdx = 1;

const APP = { name: "飞鹤星妈会", appid: "wxc83b55d61c7fc51d" };

const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) MicroMessenger/3.9.12 MiniProgramEnv/Windows WindowsWechat/WMPF";

function short(value, max = 220) {
    if (value === undefined || value === null) return "";
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text.length > max ? `${text.slice(0, max)}...` : text;
}

function getByPath(obj, path) {
    return String(path)
        .split(".")
        .reduce((cur, key) => (cur && cur[key] !== undefined ? cur[key] : undefined), obj);
}

function findFirst(obj, predicate, depth = 0) {
    if (!obj || depth > 8) return null;
    if (Array.isArray(obj)) {
        for (const item of obj) {
            const found = findFirst(item, predicate, depth + 1);
            if (found) return found;
        }
        return null;
    }
    if (typeof obj === "object") {
        if (predicate(obj)) return obj;
        for (const value of Object.values(obj)) {
            const found = findFirst(value, predicate, depth + 1);
            if (found) return found;
        }
    }
    return null;
}


// ====================== 业务逻辑 ======================
const API_BASE = (process.env.FHXMH_API_BASE || "https://momclub.feihe.com/capis").replace(/\/+$/, "");
// 调试：把 /c/activity/todo/list 的原始响应完整打印（仅日志，不改任何行为），用于研究任务自动化
const DUMP_TODOS = /^(1|true|yes|on)$/i.test(String(process.env.FHXMH_DUMP_TODOS || "").trim());
function envNumber(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
}

function parseRangeText(text) {
    const match = String(text || "").match(/^\s*(-?\d+(?:\.\d+)?)\s*(?:-|~|～|至|到)\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (!match) return null;
    return [Number(match[1]), Number(match[2])];
}

function readRange(rangeName, minName, maxName, defaultMin, defaultMax, limitMin, limitMax) {
    let lo = defaultMin;
    let hi = defaultMax;
    const rangeValue = process.env[rangeName];
    if (rangeValue !== undefined && rangeValue !== null && String(rangeValue).trim() !== "") {
        const parsed = parseRangeText(rangeValue);
        if (parsed) [lo, hi] = parsed;
    } else {
        lo = envNumber(minName, defaultMin);
        hi = envNumber(maxName, defaultMax);
    }
    lo = Math.min(lo, hi);
    hi = Math.max(lo, hi);
    const low = Math.max(limitMin, Math.min(limitMax, lo));
    const high = Math.max(low, Math.min(limitMax, hi));
    return [low, high];
}

/** 取北京时间日期（避免青龙容器 UTC 时区把日期算错） */
function cstDateString(date = new Date()) {
    try {
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
        }).formatToParts(date);
        const map = {};
        for (const p of parts) if (p.type !== "literal") map[p.type] = p.value;
        return `${map.year}-${map.month}-${map.day}`;
    } catch (e) {
        return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    }
}

/** 取北京时间日期+时分（精确到分钟，如 2026-11-26 10:30） */
function cstDateTimeString(date = new Date()) {
    try {
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hour12: false,
        }).formatToParts(date);
        const map = {};
        for (const p of parts) if (p.type !== "literal") map[p.type] = p.value;
        return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}`;
    } catch (e) {
        const shifted = new Date(date.getTime() + 8 * 3600 * 1000).toISOString();
        return `${shifted.slice(0, 10)} ${shifted.slice(11, 16)}`;
    }
}

function normalizeDateText(text) {
    const m = String(text || "").trim().match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (!Number.isFinite(dt.getTime()) || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * 解析「日期[ 时分]」为 {text, dateIndex, minute}
 * - dateIndex：该日期自 epoch 起的天数（北京时间当天 00:00 的 UTC 分钟 / 1440）
 * - minute：-1 表示未指定时刻；否则 0~1439
 */
function parseDateTimeText(text) {
    const raw = String(text || "").trim();
    const m = raw.match(/^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?:\s+(\d{1,2}):(\d{1,2}))?$/);
    if (!m) return null;
    const day = normalizeDateText(m[1]);
    if (!day) return null;
    const [y, mo, d] = day.split("-").map(Number);
    const dateIndex = Math.floor(Date.UTC(y, mo - 1, d) / 86400000);
    let minute = -1;
    if (m[2] !== undefined) {
        const h = Number(m[2]), mi = Number(m[3]);
        if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) return null;
        minute = h * 60 + mi;
    }
    const text2 = day + (minute >= 0
        ? ` ${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`
        : "");
    return { text: text2, dateIndex, minute };
}

/**
 * 转分钟序号。
 * - 区间内：起点未写时刻按 00:00，终点未写时刻按 23:59
 * - 单日条目：无论是否带时刻，终点都按当天 23:59（即"该时刻起至当天结束"）
 */
function dateMinuteKey(parsed, isEnd, singleDay = false) {
    if (singleDay && isEnd) return parsed.dateIndex * 1440 + 1439;
    return parsed.dateIndex * 1440 + (parsed.minute >= 0 ? parsed.minute : (isEnd ? 1439 : 0));
}

/** 支持单日、多日、日期/时间区间，精确到分钟；例如 2026-11-26 或 2026-11-26 10:30~2026-11-30 18:00 */
function parseGameDateRule(spec, nowText) {
    const raw = String(spec || "").trim();
    if (!raw) return { ok: true, matched: true, invalid: [] };
    // nowText 必须带时刻；若调用方只给日期则按当天 12:00 处理（兼容旧调用）
    let now = parseDateTimeText(nowText);
    if (!now) return { ok: false, matched: false, invalid: [], error: "无法获取当前时间" };
    if (now.minute < 0) now = { ...now, minute: 720 };
    const nowKey = now.dateIndex * 1440 + now.minute;
    const tokens = raw.split(/[,，;；\n\r]+/).map(s => s.trim()).filter(Boolean);
    const invalid = [];
    const valid = [];
    let matched = false;
    // 区间正则：两端都是完整「日期[ 时分]」，避免日期里的 - 被误当分隔符
    const DATE_RE = "\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}(?:\\s+\\d{1,2}:\\d{1,2})?";
    const rangeRe = new RegExp(`^(${DATE_RE})\\s*(?:~|～|至|到|—|–|--|-)\\s*(${DATE_RE})$`);
    for (const token of tokens) {
        const rangeMatch = token.match(rangeRe);
        if (rangeMatch) {
            const start = parseDateTimeText(rangeMatch[1]);
            const end = parseDateTimeText(rangeMatch[2]);
            if (!start || !end) {
                invalid.push(token);
                continue;
            }
            const a = dateMinuteKey(start, false);
            const b = dateMinuteKey(end, true);
            if (a > b) {
                invalid.push(token);
                continue;
            }
            valid.push(`${start.text}~${end.text}`);
            if (nowKey >= a && nowKey <= b) matched = true;
            continue;
        }
        const single = parseDateTimeText(token);
        if (!single) {
            invalid.push(token);
            continue;
        }
        valid.push(single.text);
        const a = dateMinuteKey(single, false);  // 单日：00:00；带时刻：该时刻
        const b = dateMinuteKey(single, true);   // 单日：23:59；带时刻：当天 23:59
        if (nowKey >= a && nowKey <= b) matched = true;
    }
    if (!valid.length) return { ok: false, matched: false, invalid, error: "日期/时间格式无法识别" };
    return { ok: true, matched, invalid, valid, now: nowText };
}

const GAME_ON = !["0", "false", "off", "no"].includes(
    String(process.env.FHXMH_GAME ?? "1").trim().toLowerCase()
);
const GAME_DATE_SPEC = String(process.env.FHXMH_GAME_DATES ?? process.env.FHXMH_GAME_DATE ?? "").trim();
const GAME_DATE_NOW = cstDateTimeString();
const GAME_DATE_TODAY = GAME_DATE_NOW.slice(0, 10);
const GAME_DATE_RULE = parseGameDateRule(GAME_DATE_SPEC, GAME_DATE_NOW);
const GAME_DATE_MATCHED = !GAME_DATE_SPEC || GAME_DATE_RULE.matched;
const GAME_ACTIVE = GAME_ON && GAME_DATE_RULE.ok && GAME_DATE_MATCHED;
const GAME_SKIP_REASON = !GAME_ON
    ? "游戏已关闭"
    : !GAME_DATE_RULE.ok
        ? `游戏日期配置无效（${GAME_DATE_RULE.error}）`
        : GAME_DATE_SPEC && !GAME_DATE_MATCHED
            ? `当前 ${GAME_DATE_NOW} 不在游戏时间窗口内`
            : "";
// 鹤小飞超级大闯关真实链路：momclub token -> ca.rrx.cn 换取 rrx JWT -> resactiviy 闯关接口
const RRX_CA = (process.env.FHXMH_RRX_CA || "https://ca.rrx.cn").replace(/\/+$/, "");
const RRX_SITE = process.env.FHXMH_RRX_SITE || "tv23ty";
const RRX_MALL = process.env.FHXMH_RRX_MALL || "xdag4i";
const RRX_ACT = process.env.FHXMH_GAME_ACTIVITY_GUID || "jntkxkaa";
const RRX_CHANNEL = process.env.FHXMH_RRX_CHANNEL || "2";
const RRX_PCS = process.env.FHXMH_RRX_PCS || "7c9a359609ec215d"; // H5 AES key/iv（window.RRX_WSITE_INFO.pcs）
const GAME_LEVEL_WANT = Number(process.env.FHXMH_GAME_LEVEL || 0); // 0 = 自动取可玩关卡
const [GAME_WAIT_MIN, GAME_WAIT_MAX] = readRange(
    "FHXMH_GAME_WAIT_RANGE", "FHXMH_GAME_WAIT_MIN", "FHXMH_GAME_WAIT_MAX", 30, 60, 5, 300
); // 每局随机等待，默认 30~60 秒
const GAME_SCORE = Number(process.env.FHXMH_GAME_SCORE || 0); // 0 = 每局在 GAME_SCORE_MIN~MAX 间随机（可用 FHXMH_GAME_SCORE 固定指定）
const GAME_DEBUG = String(process.env.FHXMH_DEBUG ?? "0") === "1";
const [GAME_SCORE_MIN, GAME_SCORE_MAX] = readRange(
    "FHXMH_GAME_SCORE_RANGE", "FHXMH_GAME_SCORE_MIN", "FHXMH_GAME_SCORE_MAX", 280, 320, 0, Number.MAX_SAFE_INTEGER
); // 每局分数，默认 280~320；上限开放，完全按变量区间随机
const GAME_TOP_SKIP = Math.max(1, Number(process.env.FHXMH_GAME_TOP_SKIP || 5)); // 排名进入前 N 名就不再玩
const GAME_PLAYS = Math.max(0, Math.min(20, Number(process.env.FHXMH_GAME_PLAYS || 0))); // 0 = 每次每个账号随机 5~10 局
const [GAME_PLAYS_MIN, GAME_PLAYS_MAX] = readRange(
    "FHXMH_GAME_PLAYS_RANGE", "FHXMH_GAME_PLAYS_MIN", "FHXMH_GAME_PLAYS_MAX", 5, 10, 1, 20
); // 每次每账号局数，默认 5~10

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781 MiniProgramEnv/Windows WindowsWechat/WMPF";
const RRX_INFO = (process.env.FHXMH_RRX_INFO || "https://resinfo.rrx.cn").replace(/\/+$/, "");
const RRX_ACT_BASE = (process.env.FHXMH_RRX_ACT_BASE || "https://resactiviy.rrx.cn").replace(/\/+$/, "");
const RRX_GAME_BASE = `${RRX_ACT_BASE}/game/gameLevelView`;

function aesZeroPad(text, keyText) {
    const key = Buffer.from(String(keyText), "utf8");
    const data = Buffer.from(text, "utf8");
    const block = 16;
    const pad = data.length % block === 0 ? 0 : block - (data.length % block);
    const buf = Buffer.concat([data, Buffer.alloc(pad)]);
    const c = crypto.createCipheriv("aes-128-cbc", key, key);
    c.setAutoPadding(false);
    return Buffer.concat([c.update(buf), c.final()]).toString("base64");
}

function randomGuid(len) {
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    let out = "";
    for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
}

function maskToken(token) {
    const text = String(token || "");
    if (text.length <= 8) return "***";
    return text.slice(0, 6) + "***" + text.slice(-4);
}

async function request(options) {
    const res = await axios.request({
        timeout: 20000,
        proxy: false,
        validateStatus: () => true,
        ...options,
        headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json, text/plain, */*",
            ...(options.headers || {}),
        },
    });
    return { status: res.status, headers: res.headers || {}, data: res.data };
}

const OK_CODES = ["00000", "000000"];

class FeiheMom {
    constructor(entry) {
        const parsed = parseYybGoEntry(entry);
        this.server = parsed.server;
        this.ref = parsed.ref;
        this.note = parsed.note;
        this.key = cacheKey(parsed.server, parsed.ref);
        this.base = API_BASE;
        this.token = "";
    }

    async api({ method = "GET", path, data, allowFail = false }) {
        const opts = {
            method,
            url: `${this.base}${path}`,
            headers: {
                Authorization: this.token,
                locale: "zh_CN",
                "content-type": "application/json",
            },
        };
        if (method === "GET") opts.params = data || {};
        else opts.data = data === undefined ? {} : data;
        const res = await request(opts);
        const ok = res.status === 200 && OK_CODES.includes(String(res.data?.code));
        if (!ok && !allowFail) throw new Error(`HTTP ${res.status}: ${short(res.data)}`);
        return { ok, data: res.data, status: res.status };
    }

    async login() {
        // 1) 优先复用缓存 token（开跑前会再做只读校验）
        const cache = readTokenCache();
        let cached = cache[this.key];
        if (!cached) {
            for (const k of Object.keys(cache)) {
                const value = cache[k];
                if (value && value.accessToken && k !== this.key && legacyRefOf(k) === this.ref) {
                    cached = { ...value, updatedAt: nowText() };
                    cache[this.key] = cached;
                    delete cache[k];
                    writeTokenCache(cache);
                    console.log("   🗂️ [缓存] 旧缓存键已迁移为「地址|标识」");
                    break;
                }
            }
        }
        if (cached && cached.accessToken) {
            this.token = cached.accessToken;
            console.log(`   💾 [缓存] 复用已保存 token：${maskToken(this.token)}`);
            return { line: `缓存 token ${maskToken(this.token)}`, fromCache: true };
        }

        // 2) 取码登录（code 一次性有效，失败换新码重试一次）
        let token = "";
        let lastMsg = "";
        for (let attempt = 1; attempt <= 2; attempt++) {
            console.log("   🔐 [取码] 请求 YYB Go 获取 code" + (attempt > 1 ? "（重试）" : ""));
            const code = await getCode(this.server, this.ref);
            if (!code) {
                lastMsg = "获取 code 失败";
                if (attempt < 2) { await sleep(2000); continue; }
                break;
            }
            console.log("   ✅ [取码] code 获取成功");
            const res = await request({
                method: "POST",
                url: `${this.base}/social/ma`,
                headers: { "content-type": "application/json", locale: "zh_CN" },
                data: code,
                transformRequest: [(data) => data],
            });
            const body = res.data || {};
            const data = body.data && typeof body.data === "object" ? body.data : {};
            token = data.tokenInfo?.accessToken || data.accessToken || body.accessToken || "";
            if (token) break;

            // 未注册 / 新号：/social/ma 只回 tempUid，需要回落 /ma/login 换取 token
            if (data.tempUid) {
                console.log("   ♻️ [登录] 未返回 token（新号或未绑定），回落 /ma/login");
                const res2 = await request({
                    method: "POST",
                    url: `${this.base}/ma/login`,
                    headers: { "content-type": "application/json", locale: "zh_CN" },
                    data: { code, tempUid: data.tempUid },
                });
                const d2 = res2.data?.data || {};
                token = d2.accessToken || d2.tokenInfo?.accessToken || "";
                if (token) break;
                lastMsg = `回落登录失败：${short(res2.data, 80)}`;
            } else {
                lastMsg = `登录失败 HTTP ${res.status}: ${short(body, 90)}`;
            }

            // 只在“code 已被使用 / 服务临时异常”这类可重试情况换码重试
            const retryable = /A00005|服务器出了点小差|code.*(无效|过期|已使用)|服务繁忙/i.test(lastMsg);
            if (attempt < 2 && retryable) {
                console.log(`   ⚠️ [登录] ${brief(lastMsg, 60)}，换新 code 重试`);
                await sleep(2000);
                continue;
            }
            break;
        }
        if (!token) throw new Error(lastMsg || "登录失败：未获取到 token");
        this.token = token;
        const c = readTokenCache();
        for (const k of Object.keys(c)) {
            if (k !== this.key && legacyRefOf(k) === this.ref) delete c[k];
        }
        c[this.key] = { accessToken: token, updatedAt: nowText() };
        writeTokenCache(c);
        console.log("   ✅ [登录] 新 token 获取成功");
        return { line: `新登录 ${maskToken(token)}`, fromCache: false };
    }

    /** 只读校验：memberInfo 能正常返回即视为登录态有效；同时区分“真失效”和“网络抖动” */
    async verifyToken() {
        const res = await this.api({ path: "/c/user/memberInfo", allowFail: true });
        const body = res.data || {};
        const msg = body.msg || body.message || body.code || "未知";
        const authFail = res.status === 401 || res.status === 403 ||
            ["A00004", "A00001", "A00002"].includes(String(body.code || "")) ||
            /unauthorized|未授权|登录已失效|token.*(invalid|expired)|请重新登录/i.test(String(msg));
        return { ok: res.ok, auth: authFail, msg: String(msg) };
    }

    /** 会员信息 + 积分（结构化） */
    async profile() {
        const member = await this.api({ path: "/c/user/memberInfo", allowFail: true });
        const user = await this.api({ path: "/p/user/userInfo", allowFail: true });
        const memberData = member?.data?.data || member?.data || {};
        const userData = user?.data?.data || user?.data || {};
        const data = { ...memberData, ...userData };
        const name = userData.nickName || userData.nickname || memberData.nickName || memberData.memberName || memberData.mobile || "未知";
        return {
            name: String(name),
            memberId: String(memberData.memberId || data.memberId || data.crmId || ""),
            openId: String(memberData.openId || data.openId || ""),
            score: pickScore(data),
        };
    }

    async sign(scoreBefore) {
        const todo = await this.api({
            path: "/c/activity/todo/list",
            data: { mockTime: Date.now() },
            allowFail: true,
        });
        const body = todo?.data?.data ?? todo?.data ?? {};
        if (DUMP_TODOS) {
            console.log("   🔍 [调试] ========== /c/activity/todo/list 原始响应开始 ==========");
            try { console.log(JSON.stringify(todo?.data ?? todo, null, 2)); }
            catch (e) { console.log(short(JSON.stringify(todo?.data ?? todo), 8000)); }
            console.log("   🔍 [调试] ========== /c/activity/todo/list 原始响应结束 ==========");
        }
        const checkTodo =
            body.checkInTodo ||
            findFirst(body, (item) => item && typeof item === "object" && (item.checkInExtra || /签到|打卡|check/i.test(`${item.taskName || item.name || item.title || ""}`)));
        const activityId = checkTodo?.id || checkTodo?.activityId || checkTodo?.taskId;
        if (!activityId) {
            return { ok: false, text: `未找到签到任务（${short(todo?.data, 120)}）`, scoreAfter: null };
        }
        const todaySigned =
            checkTodo?.todaySigned ||
            checkTodo?.signed ||
            checkTodo?.finish ||
            checkTodo?.completed ||
            checkTodo?.status === 1 ||
            checkTodo?.state === 1;
        if (todaySigned) {
            const after = await this.profile();
            return { ok: true, text: `今日已签到（activityId ${activityId}）`, scoreAfter: after.score };
        }
        const sign = await this.api({
            method: "POST",
            path: "/c/activity/todo/checkIn",
            data: { activityId, mockTime: Date.now() },
            allowFail: true,
        });
        const msg = String(sign.data?.message || sign.data?.msg || "");
        const already = /已签|重复|签到过/i.test(msg);
        const success = sign.ok || already;
        const after = await this.profile();
        return {
            ok: success,
            text: already ? `今日已签到（${msg}）` : (success ? `签到成功${msg && !/^签到成功/.test(msg) ? `（${msg}）` : ""}` : `签到失败：${msg || short(sign.data, 120)}`),
            scoreAfter: after.score,
        };
    }

    /** 积分小任务：阅览北纬47° / 连连看。
     *  抓包确认链路：todo/list 看状态 → todo/receive 领资格 → 等待 → todo/complete 发分。
     *  BROWSE_PAGE 类型，服务端只认 activityId，不校验微信侧真实行为。 */
    async doPointsTasks() {
        if (!POINTS_TASKS_ON) return { text: "", lines: [] };
        const lines = [];
        let todo;
        try {
            todo = await this.api({
                path: "/c/activity/todo/list",
                data: { mockTime: Date.now(), includeTasks: true },
                allowFail: true,
            });
        } catch (e) {
            return { text: `积分任务状态查询失败（${brief(e && e.message ? e.message : String(e))}）`, lines: [] };
        }
        const body = todo?.data?.data ?? todo?.data ?? {};
        const taskList = Array.isArray(body.taskTodo) ? body.taskTodo : [];

        for (const def of POINTS_TASK_DEFS) {
            const row = taskList.find(t => Number(t && t.id) === def.id) || null;
            const extra = (row && (row.taskTodoExtra || {})) || {};
            const doneCount = Number(extra.completeCount || 0);
            const limitCount = Number(extra.completeLimit || 1);
            const credits = extra.credits || def.credits;
            // 已完成本周期次数则跳过（服务端也会兜底，这里减少无效请求）
            if (row && doneCount >= limitCount) {
                lines.push(`${def.name}：本周期已完成（${doneCount}/${limitCount}）`);
                continue;
            }
            try {
                const recv = await this.api({
                    method: "POST",
                    path: "/c/activity/todo/receive",
                    data: { activityId: def.id, mockTime: Date.now() },
                    allowFail: true,
                });
                if (!(recv.ok || String(recv.data?.code) === "000000")) {
                    lines.push(`${def.name}：领取资格失败（${short(recv.data, 80)}）`);
                    continue;
                }
                if (POINTS_TASKS_WAIT > 0) await sleep(POINTS_TASKS_WAIT * 1000);
                const done = await this.api({
                    method: "POST",
                    path: "/c/activity/todo/complete",
                    data: { activityId: def.id, mockTime: Date.now() },
                    allowFail: true,
                });
                const okDone = done.ok || String(done.data?.code) === "000000";
                lines.push(`${def.name}：${okDone ? `完成 +${credits} 分` : `上报失败（${short(done.data, 80)}）`}`);
            } catch (e) {
                lines.push(`${def.name}：异常（${brief(e && e.message ? e.message : String(e))}）`);
            }
        }
        return { text: lines.join("；"), lines };
    }

    /** rrx 侧鉴权：ca.rrx.cn 由服务端下发签名 SSO 跳转，跟随后即可拿到 JWT Cookie */
    async rrxAuth() {
        const url = `${RRX_CA}/v/${RRX_SITE}?token=${encodeURIComponent(this.token)}&v=1&mwa=1`;
        const res = await axios.get(url, {
            headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
            maxRedirects: 6,
            validateStatus: () => true,
            proxy: false,
            timeout: 30000,
        });
        if (res.status !== 200) throw new Error(`rrx 授权跳转 HTTP ${res.status}`);
        const cookies = res.headers["set-cookie"] || [];
        let jwt = "", day = "";
        for (const raw of cookies) {
            const pair = String(raw).split(";")[0];
            const idx = pair.indexOf("=");
            if (idx === -1) continue;
            const name = pair.slice(0, idx).trim();
            const value = pair.slice(idx + 1).trim();
            if (value.startsWith("eyJ") && value.split(".").length === 3) jwt = value;
            else if (name.startsWith("authByDayWith")) day = pair;
        }
        if (!jwt) throw new Error("rrx 授权未返回 JWT");
        const headers = {
            authorization: `Bearer ${jwt}`,
            cookie: day,
            origin: RRX_CA,
            referer: `${RRX_CA}/`,
            "user-agent": UA,
        };
        const info = await axios.get(`${RRX_INFO}/m/auth/checkIsLogin?${this.rrxQuery()}`, { headers, proxy: false, validateStatus: () => true, timeout: 25000 });
        const data = info.data?.data || {};
        if (info.status !== 200 || info.data?.result !== 0 || !data.guid) {
            throw new Error(`rrx 登录态校验失败：${brief(info.data?.msg || info.data?.message || `HTTP ${info.status}`, 60)}`);
        }
        return { jwt, headers, guid: String(data.guid), name: String(data.name || ""), openId: String(data.openId || "") };
    }

    rrxQuery() {
        return `channel=${RRX_CHANNEL}&mallGuid=${RRX_MALL}&wsiteGuid=${RRX_SITE}`;
    }

    /** 从榜单条目里取总分，字段名做容错 */
    static scoreOfRow(row) {
        if (!row || typeof row !== "object") return 0;
        for (const key of ["totalScore", "score", "integral", "totalIntegral", "points", "gameScore"]) {
            if (row[key] !== undefined && row[key] !== null && Number.isFinite(Number(row[key]))) return Number(row[key]);
        }
        const nested = findFirst(row, (item) => item && typeof item === "object" && Number.isFinite(Number(item.totalScore)) && Number(item.totalScore) > 0, 2);
        return nested ? Number(nested.totalScore) : 0;
    }

    /** 排行榜：myself.rankNum 即当前名次；上游偶发 503，重试 3 次
     *  附带 targetScore = 第 RANK_LABEL 名区间的门槛（第 RANK_TARGET 名）总分，取不到则为 0 */
    async getRankInfo(auth) {
        const url = `${RRX_GAME_BASE}/getRankList?${this.rrxQuery()}&activityGuid=${RRX_ACT}&activityType=702`;
        for (let i = 0; i < 3; i++) {
            const res = await axios.get(url, { headers: auth.headers, proxy: false, validateStatus: () => true, timeout: 20000 });
            const body = res.data || {};
            if (res.status === 200 && body.result === 0) {
                const d = body.data || {};
                const me = d.myself || {};
                const list = Array.isArray(d.list) ? d.list : [];
                // 定位区间门槛名次（第 RANK_TARGET 名）那一行：优先按 rankNum 精确匹配，否则按数组下标兜底
                let targetScore = 0;
                let targetRow = list.find(row => Number(row && (row.rankNum ?? row.rank ?? row.ranking)) === RANK_TARGET);
                if (!targetRow) {
                    const sorted = list.slice().sort((a, b) =>
                        Number(a && (a.rankNum ?? a.rank ?? 9999)) - Number(b && (b.rankNum ?? b.rank ?? 9999)));
                    targetRow = sorted[RANK_TARGET - 1];
                }
                if (targetRow) targetScore = FeiheMom.scoreOfRow(targetRow);
                return {
                    rank: Number(me.rankNum || 0),
                    totalScore: Number(me.totalScore || 0),
                    playCount: Number(me.playCount || 0),
                    isCheat: String(me.isCheat || "0"),
                    total: list.length,
                    targetScore,
                    targetRank: RANK_TARGET,
                };
            }
            if (i < 2) await sleep(3000);
        }
        console.log("   ⚠️ [游戏] 排行榜查询失败，按未上榜处理");
        return { rank: 0, totalScore: 0, playCount: 0, isCheat: "0", total: 0, targetScore: 0, targetRank: RANK_TARGET };
    }

    /** 冲榜模式：查排名 → 算与第 RANK_TARGET 名（区间门槛）的分差 → 只提交一局，使总分进入 RANK_LABEL 名区间
     *  @param auth rrx 鉴权；@param maxData getPlayMaxLevel 返回；@param rank getRankInfo 返回 */
    async pushToTop(auth, maxData, rank) {
        try {
            if (rank.rank > 0 && rank.rank <= RANK_TARGET) {
                return { ok: true, skipped: true, text: `已在目标 ${RANK_LABEL} 名区间（第 ${rank.rank} 名），无需冲榜` };
            }
            // 读取门槛名次（第 RANK_TARGET 名）的总分作为要超越的分数
            const topScore = Number(rank.targetScore || 0);
            if (!topScore) {
                return {
                    ok: false,
                    text: `未能读取第 ${RANK_LABEL} 名的分数（榜单可能不足 ${RANK_TARGET} 人），本次不提交`,
                };
            }
            const myScore = Number(rank.totalScore || 0);
            const gap = Math.max(0, topScore - myScore);
            // 提交后要让累计总分至少超过目标一名：本局分数 = 落后分 + 余量（至少 1 分）
            let forceScore = gap + RANK_BUFFER;
            if (forceScore < 1) forceScore = 1;
            console.log(`   🎯 [冲榜] 目标 ${RANK_LABEL} 名（门槛第 ${RANK_TARGET} 名 ${topScore} 分），当前 ${myScore} 分，落后 ${gap} 分`);
            console.log(`   🎯 [冲榜] 本轮只提交 1 局，强制分数 ${forceScore}（含余量 ${RANK_BUFFER}），提交后预计总分 ${myScore + forceScore}`);

            const played = Number(maxData.playMaxLevel || 0);
            if (Number.isFinite(played) && played >= 100) return { ok: true, skipped: true, text: "100 关已全部通关" };
            const level = GAME_LEVEL_WANT > 0 ? GAME_LEVEL_WANT : Math.max(1, played + 1);

            const one = await this.playOneGame(auth, level, forceScore);
            if (!one.ok) return { ok: false, text: `冲榜提交失败（${one.error}）` };

            // 提交后再查一次排名，确认是否进入 RANK_LABEL 名区间
            let after = null;
            try { after = await this.getRankInfo(auth); } catch (e) { /* 排名复查失败不影响提交结果 */ }
            const reached = after && after.rank > 0 && after.rank <= RANK_TARGET;
            const rankText = after
                ? (after.rank > 0 ? `提交后第 ${after.rank} 名，总分 ${after.totalScore}` : "提交后未上榜")
                : "提交后排名复查失败";
            return {
                ok: true,
                text: `冲榜提交 ${forceScore} 分（第 ${level} 关${one.pass ? "通关" : "未通关"}）｜${rankText}${reached ? ` ✅已进入 ${RANK_LABEL} 名` : ` ⚠️未进入 ${RANK_LABEL} 名`}`,
            };
        } catch (e) {
            const msg = e && e.message ? e.message : String(e);
            return { ok: false, text: `冲榜失败（${brief(msg, 80)}）${dnsHint(msg)}` };
        }
    }

    /** 鹤小飞超级大闯关：取 JWT → 查可玩关卡 → 开局 → 提交成绩 → 领奖机会
     *  rankPush=true 时走冲榜模式（只提交一局，分数按与区间门槛第 RANK_TARGET 名的分差计算） */
    async playGame(profile, rankPush = false, rankOnly = false) {
        if (!GAME_ACTIVE || rankOnly) {
            // 只读模式：游戏关闭/未到日期，或该账号为非冲榜账号——只巡检排行榜，不提交成绩
            const skipReason = rankOnly ? "非冲榜账号，仅看排名" : (GAME_SKIP_REASON || "游戏未开启");
            try {
                const auth = await this.rrxAuth();
                const rank = await this.getRankInfo(auth);
                if (rank.rank > 0) {
                    return {
                        ok: true,
                        skipped: true,
                        text: `${skipReason}：第 ${rank.rank} 名${rank.totalScore ? `，总分 ${rank.totalScore}` : ""}，已玩 ${rank.playCount} 局`,
                    };
                }
                return { ok: true, skipped: true, text: `${skipReason}：当前未上榜` };
            } catch (e) {
                const msg = e && e.message ? e.message : String(e);
                return { ok: true, skipped: true, text: `${skipReason}，排名检测失败（${brief(msg, 60)}）` };
            }
        }
        try {
            let auth = await this.rrxAuth();
            const q = this.rrxQuery();
            const maxRes = await axios.get(`${RRX_GAME_BASE}/getPlayMaxLevel?${q}&activityGuid=${RRX_ACT}`, { headers: auth.headers, proxy: false, validateStatus: () => true, timeout: 25000 });
            const maxData = maxRes.data?.data || {};
            if (maxRes.data?.result !== 0) throw new Error(`查询关卡失败：${brief(maxRes.data?.msg || `HTTP ${maxRes.status}`, 60)}`);
            const rank = await this.getRankInfo(auth);
            if (rank.rank > 0) {
                console.log(`   🏅 [游戏] 当前排名第 ${rank.rank}${rank.totalScore ? `，总分 ${rank.totalScore}` : ""}，已玩 ${rank.playCount} 局`);
            }

            // ===== 冲榜模式：看排名 → 算落后分 → 只提交一局冲进 RANK_LABEL 名区间 =====
            if (rankPush) return await this.pushToTop(auth, maxData, rank);

            if (rank.rank > 0 && rank.rank <= GAME_TOP_SKIP) {
                return { ok: true, skipped: true, text: `已在前 ${GAME_TOP_SKIP} 名（第 ${rank.rank}），不再提交` };
            }
            const played = Number(maxData.playMaxLevel || 0);
            if (Number.isFinite(played) && played >= 100) return { ok: true, skipped: true, text: "100 关已全部通关" };
            let level = GAME_LEVEL_WANT > 0 ? GAME_LEVEL_WANT : Math.max(1, played + 1);
            const planPlays = GAME_PLAYS > 0
                ? GAME_PLAYS
                : GAME_PLAYS_MIN + Math.floor(Math.random() * (GAME_PLAYS_MAX - GAME_PLAYS_MIN + 1));
            console.log(`   🎮 [游戏] 已进入闯关（rrx ${auth.guid.slice(0, 8)}…），从第 ${level} 关开始，本次计划 ${planPlays} 局`);
            if (maxData.checkIntegralJoin) console.log("   ℹ️ [游戏] 接口标记需积分校验，按活动规则继续尝试");
            console.log("   ⚠️ [游戏] 脚本为模拟对局提交成绩，活动规则写明异常账号会封禁，风险自担");

            const parts = [];
            let passCount = 0, totalAfter = 0;
            for (let n = 1; n <= planPlays; n++) {
                // rrx JWT 有效期很短，多局时定期刷新，避免后半程 401
                if (n > 1 && (n - 1) % 4 === 0) {
                    try { auth = await this.rrxAuth(); } catch (e) { console.log(`   ⚠️ [游戏] JWT 刷新失败（${brief(e.message, 40)}），继续用旧凭证`); }
                }
                const one = await this.playOneGame(auth, level);
                if (!one.ok) {
                    parts.push(`第${n}局失败（${one.error}）`);
                    break;
                }
                parts.push(one.text);
                totalAfter = one.totalAfter || totalAfter;
                if (!one.pass) break;
                passCount++;
                level = one.nextLevel > level ? one.nextLevel : level + 1;
                if (one.rank > 0 && one.rank <= GAME_TOP_SKIP) {
                    parts.push(`已升至第 ${one.rank} 名，停止后续局数`);
                    break;
                }
            }
            const summary = `计划 ${planPlays} 局，成功 ${passCount} 局${totalAfter ? `，总分 ${totalAfter}` : ""}`;
            return { ok: true, text: `${summary}｜${parts.join("；")}` };
        } catch (e) {
            const msg = e && e.message ? e.message : String(e);
            return { ok: false, text: `闯关失败（${brief(msg, 80)}）${dnsHint(msg)}` };
        }
    }

    async playOneGame(auth, level, forceScore = 0) {
        const q = this.rrxQuery();
        const start = await axios.post(
            `${RRX_GAME_BASE}/startGame?${q}&activityGuid=${RRX_ACT}`,
            new URLSearchParams({ activityGuid: RRX_ACT, mallGuid: RRX_MALL, fmid: "", gameLevel: String(level) }).toString(),
            { headers: { ...auth.headers, "content-type": "application/x-www-form-urlencoded" }, proxy: false, validateStatus: () => true, timeout: 25000 }
        );
        const sd = start.data?.data || {};
        if (start.data?.result !== 0 || !sd.gameStartToken) {
            return { ok: false, error: brief(start.data?.msg || `HTTP ${start.status}`, 60) };
        }
        const need = Number(sd.targetScore || 60);
        const floor = Math.max(need, GAME_SCORE_MIN);
        const ceil = Math.max(floor, GAME_SCORE_MAX);
        // forceScore > 0 用于冲榜：直接采用算出的分数（不低于关卡目标分），不受随机区间/封顶限制
        const target = forceScore > 0
            ? Math.max(forceScore, need)
            : GAME_SCORE > 0
                ? Math.max(GAME_SCORE, floor)
                : floor + Math.floor(Math.random() * (ceil - floor + 1));
        const totalBefore = Number(sd.myRecord?.totalScore || 0);
        console.log(`   🎮 [游戏] 第 ${level} 关开局，目标 ${need} 分，本局提交 ${target}，累计 ${totalBefore}`);
        const waitSec = GAME_WAIT_MIN + Math.floor(Math.random() * (GAME_WAIT_MAX - GAME_WAIT_MIN + 1));
        console.log(`   ⏳ [游戏] 模拟对局中，本局随机等待 ${waitSec}s 后提交`);
        await sleep(waitSec * 1000);
        const now = Date.now();
        const isPass = target >= need ? 1 : 0;
        const plain = JSON.stringify({
            score: target,
            currentTime: waitSec * 1000 + 1200,
            microTime: now,
            activityGuid: RRX_ACT,
            memberGuid: auth.guid,
            gameLevel: level,
            isPass,
            gameGrade: 1,
        });
        const cipher = aesZeroPad(plain, RRX_PCS);
        const submitToken = now.toString(36) + "_" + randomGuid(16);
        const body = new URLSearchParams({
            activityGuid: RRX_ACT,
            fmid: "",
            currentScore: cipher,
            currentTime: String(waitSec * 1000 + 1200),
            isHelpStyle: "0",
            gameLevel: String(level),
            isPass: String(isPass),
            gameGrade: "1",
            gameMemo: "",
            gameStartToken: sd.gameStartToken,
            gameSubmitToken: submitToken,
            _t: String(now),
        }).toString();
        const save = await axios.post(`${RRX_GAME_BASE}/saveGame?${q}&activityGuid=${RRX_ACT}`, body, {
            headers: { ...auth.headers, "content-type": "application/x-www-form-urlencoded" },
            proxy: false, validateStatus: () => true, timeout: 25000,
        });
        const res = save.data || {};
        if (GAME_DEBUG) console.log(`   🔍 [游戏] saveGame 原始返回：${brief(JSON.stringify(res), 220)}`);
        if (res.result !== 0) return { ok: false, error: brief(res.msg || res.message || `HTTP ${save.status}`, 60) };
        const d = res.data || {};
        const pass = String(d.status || "").includes("Pass") || Number(d.isPass) === 1 || Number(d.currentGrade) > 0;
        const totalAfter = Number(d.totalScore || totalBefore);
        const delta = totalAfter - totalBefore;
        const ranking = Number(d.ranking || 0);
        const rankText = ranking > 0 ? `，当前排名第 ${ranking}` : "";
        return {
            ok: true,
            pass,
            totalAfter,
            nextLevel: Number(d.currentLevel || 0),
            rank: Number(d.ranking || 0),
            text: pass
                ? `第${level}关通关（${Number(d.lastScore || target)}分）${delta > 0 ? `，总分 ${totalBefore}→${totalAfter}（+${delta}）` : `，总分 ${totalAfter}`}${rankText}`
                : `第${level}关未通关（${Number(d.lastScore || target)}/${need}分）${rankText}`,
        };
    }
}

function pickScore(data) {
    if (!data || typeof data !== "object") return null;
    const keys = ["score", "points", "integral", "availableScore", "totalScore", "point", "scoreValue"];
    for (const key of keys) {
        if (data[key] !== undefined && data[key] !== null && Number.isFinite(Number(data[key]))) return Number(data[key]);
    }
    const found = findFirst(data, (item) => {
        if (!item || typeof item !== "object") return false;
        return keys.some((key) => item[key] !== undefined && Number.isFinite(Number(item[key])));
    });
    if (found) {
        const key = keys.find((k) => found[k] !== undefined && Number.isFinite(Number(found[k])));
        return Number(found[key]);
    }
    return null;
}

function nowText() {
    return new Date().toLocaleString("zh-CN", { hour12: false });
}

async function getCode(server, ref) {
    const url = `http://${server}/wxapp/getCode`;
    try {
        const { data } = await axios.post(url, { ref, app_id: APP.appid }, { timeout: 20000, proxy: false });
        const code = data && data.data && data.data.result && data.data.result.code;
        if (!data || data.code !== 0 || !code) {
            console.log(`   ❌ [取码] 失败：${short(data, 150)}`);
            return null;
        }
        return code;
    } catch (e) {
        console.log(`   ❌ [取码] 异常：${e.message}`);
        return null;
    }
}

async function runAccount(entry, index, rankPush = false, rankOnly = false) {
    const runner = new FeiheMom(entry);
    const result = {
        index, ref: runner.ref, note: runner.note,
        name: "", scoreBefore: null, scoreAfter: null, signText: "", gameText: "", pointsText: "", gameOk: true, partial: false, ok: true, error: "",
    };
    let usedCache = !!(readTokenCache()[runner.key] || {}).accessToken;

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const loginInfo = await runner.login();
            if (loginInfo.fromCache) {
                const verify = await runner.verifyToken();
                if (!verify.ok) {
                    if (verify.auth) {
                        console.log(`   ⚠️ [校验] 缓存 token 已失效（${brief(verify.msg)}），清除后重新登录`);
                        removeCacheKey(runner.key, runner.ref);
                        usedCache = false;
                        continue;
                    }
                    // 网络抖动 / 网关 5xx：不清缓存，避免白白消耗一次取码
                    console.log(`   ⚠️ [校验] 校验接口异常（${brief(verify.msg)}），先沿用缓存 token`);
                } else {
                    console.log("   ✅ [校验] 缓存 token 有效，直接复用");
                }
            }
            const profile = await runner.profile();
            result.name = profile.name;
            result.scoreBefore = profile.score;
            console.log(`   👤 [会员] ${profile.name}`);
            console.log(`   💰 [积分] ${profile.score === null ? "未知" : profile.score}`);

            const signInfo = await runner.sign(profile.score);
            result.signText = signInfo.text;
            result.scoreAfter = signInfo.scoreAfter;
            console.log(`   ${signInfo.ok ? "✅" : "❌"} [签到] ${signInfo.text}`);

            // 积分小任务：阅览北纬47° / 连连看（独立于签到与闯关，失败不影响账号成功）
            const pointsInfo = await runner.doPointsTasks();
            result.pointsText = pointsInfo.text || "";
            if (result.pointsText) console.log(`   🎁 [积分任务] ${result.pointsText}`);

            const game = await runner.playGame({ name: profile.name, memberId: profile.memberId, score: signInfo.scoreAfter }, rankPush, rankOnly);
            result.gameText = game.skipped && /当前无游戏任务/.test(game.text || "") ? "" : (game.text || "");
            result.gameOk = game.ok !== false;
            if (result.gameText) {
                const icon = game.skipped && !GAME_ACTIVE ? "🏅" : game.skipped ? "ℹ️" : result.gameOk ? "✅" : "❌";
                console.log(`   ${icon} [游戏] ${result.gameText}`);
            }
            if (game.ok !== false) {
                const after = await runner.profile();
                if (after.score !== null) result.scoreAfter = after.score;
            }

            // 账号成功只看签到：游戏失败记为“部分完成”，不把整号判死
            result.ok = signInfo.ok;
            result.partial = signInfo.ok && !result.gameOk;
            if (!result.ok) result.error = signInfo.text;
            else if (result.partial) result.error = result.gameText;
            return result;
        } catch (e) {
            const msg = e && e.message ? e.message : String(e);
            if (attempt === 0 && usedCache) {
                console.log(`   ⚠️ [校验] 缓存 token 使用失败（${brief(msg)}），清除后重新登录`);
                removeCacheKey(runner.key, runner.ref);
                usedCache = false;
                continue;
            }
            result.ok = false;
            result.error = msg;
            console.log(`   ❌ [异常] ${brief(msg)}`);
            return result;
        }
    }
    result.ok = false;
    result.error = result.error || "重登后仍失败";
    return result;
}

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
    const token = process.env.PUSHPLUS_TOKEN || process.env.PLUSPLUS_TOKEN || "";
    if (!token) return false;
    try {
        await axios.post("https://www.pushplus.plus/send", {
            token, title, content, template: "txt",
        }, { timeout: 10000, proxy: false });
        return true;
    } catch (e) {
        console.log(`   ⚠️ [通知] PushPlus 失败：${e.message}`);
        return false;
    }
}

function deltaText(before, after) {
    if (before === null || after === null) return "";
    const diff = after - before;
    if (diff === 0) return "";
    return `${before} → ${after}（${diff > 0 ? "+" : ""}${diff}）`;
}

(async () => {
    if (!SERVERS.length) {
        console.log("❌ 未配置环境变量 YYB_SERVER（格式：地址@微信账号标识[#备注]，多账号换行分隔）");
        return;
    }
    const valid = SERVERS.filter(item => item.includes("@"));
    if (!valid.length) {
        console.log("❌ YYB_SERVER 无有效账号（格式：地址@标识[#备注]）");
        return;
    }
    SERVERS.length = 0;
    SERVERS.push(...valid);

    const dnsBad = await checkRrxDns();

    // 解析“只跑第几个账号”
    const selection = parseAccountIndices(ACCOUNT_SPEC, SERVERS.length);
    if (!selection.all && !selection.indices.length) {
        console.log(`❌ FHXMH_ACCOUNT=${ACCOUNT_SPEC} 未匹配到有效账号（当前共 ${SERVERS.length} 个，序号从 1 开始）`);
        return;
    }
    if (selection.invalid.length) {
        console.log(`   ⚠️ [账号] 以下序号无效已忽略：${selection.invalid.join("、")}（有效范围 1~${SERVERS.length}）`);
    }

    // 解析“冲榜账号”：在这些账号上走冲 RANK_LABEL 名模式，其余账号照常闯关
    const rankSelection = parseAccountIndices(RANK_SPEC, SERVERS.length);
    const rankSet = new Set(RANK_SPEC ? rankSelection.indices : []);
    if (RANK_SPEC && rankSet.size === 0) {
        console.log(`   ⚠️ [冲榜] FHXMH_RANK_ACCOUNT=${RANK_SPEC} 未匹配到有效账号，本次无账号冲榜`);
    }
    if (rankSelection.invalid.length && RANK_SPEC) {
        console.log(`   ⚠️ [冲榜] 以下序号无效已忽略：${rankSelection.invalid.join("、")}`);
    }

    boxTop("🍼 飞鹤星妈会 每日任务");
    boxLine("🕒 启动时间", new Date().toLocaleString("zh-CN"));
    boxLine("🔢 账号总数", `${SERVERS.length} 个`);
    boxLine("🎯 本次运行", selection.all
        ? `全部 ${SERVERS.length} 个`
        : `第 ${selection.indices.join("、")} 个（共 ${SERVERS.length} 个，跳过 ${SERVERS.length - selection.indices.length} 个）`);
    boxLine("💾 缓存", "fhxmh_token_cache.json");
    boxLine("🎮 开关", GAME_ACTIVE ? "开启" : !GAME_ON ? "关闭（仍检测排名）" : !GAME_DATE_RULE.ok ? "日期配置无效（仅检测排名）" : "未到指定时间（仅检测排名）");
    boxLine("📅 时间窗", GAME_DATE_SPEC || "不限制");
    boxLine("🕒 当前", `${GAME_DATE_NOW}（北京时间）`);
    if (GAME_DATE_RULE.invalid && GAME_DATE_RULE.invalid.length) {
        boxLine("⚠️ 无效项", GAME_DATE_RULE.invalid.join("、"));
    }
    const rankMode = rankSet.size > 0; // 冲榜模式：分数/局数随机区间不再使用（冲榜自动算分差、固定 1 局）
    boxLine("🎮 分数", !GAME_ACTIVE ? "未开启"
        : rankMode ? "冲榜按分差自动算（不设上限）"
            : (GAME_SCORE > 0 ? `固定 ${GAME_SCORE}` : `${GAME_SCORE_MIN}~${GAME_SCORE_MAX} 随机/局`));
    boxLine("🎯 冲榜", rankMode
        ? `第 ${[...rankSet].join("、")} 个 → 冲 ${RANK_LABEL} 名（分差+${RANK_BUFFER}，1 局）；其余 ${SERVERS.length - rankSet.size} 个仅看排名`
        : "未指定（全部照常闯关）");
    boxLine("🎁 积分任务", POINTS_TASKS_ON ? `北纬47°/连连看（等待 ${POINTS_TASKS_WAIT}s）` : "未开启");
    boxLine("🎮 局数", !GAME_ACTIVE ? "未开启"
        : rankMode ? "冲榜 1 局/账号；其余不闯关"
            : (GAME_PLAYS > 0 ? `固定 ${GAME_PLAYS} 局/账号` : `${GAME_PLAYS_MIN}~${GAME_PLAYS_MAX} 局随机/账号`));
    boxLine("⏳ 等待", !GAME_ACTIVE ? "未开启"
        : rankMode ? `${GAME_WAIT_MIN}~${GAME_WAIT_MAX}s（仅冲榜那 1 局）`
            : `${GAME_WAIT_MIN}~${GAME_WAIT_MAX}s 随机/局`);
    boxLine("🌐 网络", "直连（未接代理）");
    boxLine("🔎 DNS", dnsBad.length ? `rrx 域名解析失败 ${dnsBad.length} 个` : "正常");
    boxBottom();
    if (dnsBad.length) {
        console.log(`   ⚠️ [DNS] 解析失败：${dnsBad.join("、")}`);
        console.log("   ⚠️ [DNS] 会导致闯关无法进行；给青龙容器配 DNS 223.5.5.5，或在 hosts 添加 118.178.33.1 open.rrx.cn");
    }

    const results = [];
    const targets = selection.indices;
    for (let k = 0; k < targets.length; k++) {
        const idx = targets[k];
        const entry = parseYybGoEntry(SERVERS[idx - 1]);
        const isRank = rankSet.has(idx);
        // 只有配置了冲榜账号时，其余账号才降级为“只看排名”；未配置则全部照常闯关
        const rankOnly = RANK_SPEC !== "" && !isRank;
        const roleTag = isRank ? ` [冲榜·冲${RANK_LABEL}名]` : rankOnly ? " [仅看排名]" : "";
        const label = `标识 ${entry.ref || "-"}` + (entry.note ? `（${entry.note}）` : "") + roleTag;
        accountFrame(idx, SERVERS.length, label, SERVERS[idx - 1]);
        const res = await runAccount(SERVERS[idx - 1], idx, isRank, rankOnly);
        results.push(res);
        console.log(res.ok ? "   ✅ [完成] 该账号任务执行完成" : "   ❌ [完成] 该账号存在失败项");
        hr();
        if (k < targets.length - 1) {
            console.log("   ⏳ 等待2秒后执行下一个账号...");
            await sleep(2000);
        }
    }

    console.log("");
    for (const r of results) {
        const title = `${r.ok ? "✅" : "❌"} 【账号 ${r.index} · 标识 ${r.ref || "-"}` + (r.note ? `（${r.note}）` : "") + "】";
        console.log(title);
        console.log(`   👤 [会员] ${r.name || "未知"}`);
        const scoreLine = deltaText(r.scoreBefore, r.scoreAfter) || `${r.scoreAfter ?? r.scoreBefore ?? "未知"}`;
        console.log(`   💰 [积分] ${scoreLine}`);
        console.log(`   📅 [签到] ${r.signText || (r.ok ? "已完成" : "未完成")}`);
        if (r.pointsText) console.log(`   🎁 [积分任务] ${r.pointsText}`);
        if (r.gameText) console.log(`   🎮 [游戏] ${r.gameText}`);
        if (!r.ok) console.log(`   ⚠️ [失败] ${brief(r.error)}`);
        else if (r.partial) console.log("   ℹ️ [备注] 签到已成功，闯关未完成（不影响本账号成功）");
    }

    const ok = results.filter(r => r.ok).length;
    const gameFail = results.filter(r => r.partial).length;
    console.log("");
    boxTop("🏁 飞鹤星妈会 执行汇总");
    boxLine("📊 执行结果", `成功 ${ok} / 失败 ${results.length - ok} / 共 ${results.length}`);
    if (gameFail) boxLine("🎮 游戏异常", `${gameFail} 个账号签到成功但闯关未完成`);
    if (!selection.all) {
        boxLine("🎯 运行范围", `第 ${selection.indices.join("、")} 个（账号总数 ${SERVERS.length}）`);
    }
    boxLine("🕒 结束时间", new Date().toLocaleString("zh-CN"));
    boxBottom();

    const content = results.map(r => `${r.ok ? "✅" : "❌"} 账号${r.index} ${r.ref || "-"}` + (r.note ? `（${r.note}）` : "") +
        `\n会员：${r.name || "未知"}\n积分：${deltaText(r.scoreBefore, r.scoreAfter) || (r.scoreAfter ?? r.scoreBefore ?? "未知")}\n签到：${r.signText || (r.ok ? "已完成" : "未完成")}${r.pointsText ? `\n积分任务：${brief(r.pointsText, 120)}` : ""}${r.gameText ? `\n游戏：${brief(r.gameText, 120)}` : ""}${r.partial ? "\n备注：签到成功，闯关未完成" : ""}` +
        (r.ok ? "" : `\n失败：${r.error}`)).join("\n\n");

    if (NOTIFY_ON) {
        const sent = await sendQingLongNotify("🍼 飞鹤星妈会任务完成", content);
        console.log(sent ? "   📮 [通知] 已通过青龙 notify 推送" : "   ℹ️ [通知] 未找到青龙 notify 脚本");
        if (await sendPushPlus("🍼 飞鹤星妈会任务完成", content)) console.log("   📨 [通知] PushPlus 推送成功");
    } else {
        console.log("   ℹ️ [通知] FHXMH_NOTIFY=0，已关闭通知");
    }
})().catch(e => console.log(`❌ [全局异常] ${e.message}`));
//（注：内容由AI生成）
