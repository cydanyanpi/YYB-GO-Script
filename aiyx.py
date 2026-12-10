#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# name: 爱隐形签到
# cron: 55 8 * * *
"""
爱隐形（微信小程序 wx0a7972d739462c46）· 每日签到 + 金币统计

版本：v3.2.0（支持 YYB-Go 取码）
  基准：原版 aiyx.py（3iXi，137 行）—— 明文请求，不依赖 md5 签名
  输出：按 HXEK.py 模板（边框 / 账号卡片 / 方括号标签 / 本次金币统计 / 执行汇总）
  新增：账号缓存、登录态、会员等级、连续签到奖励进度、青龙 notify + PushPlus

青龙环境变量：
  aiyx           必填，userid，每行一个账号（也支持用 # 分隔）
                 抓包方式：小程序"爱隐形"登录后，抓任意请求体里的 userid
  AIYX_USER      可选，同 aiyx（二选一，aiyx 优先）
  AIYX_SLEEP     可选，账号间隔秒数，默认 2
  YYB_SERVER     可选，YYB-Go 取码，格式 地址@标识[#备注]，多行
                 例：192.168.5.168:5703@1
                 填了这个就不用再抓 userid，脚本自动 取码 → 换 user_id
  AIYX_SIGN      可选，设为 1 才强制带 md5 签名头（默认不带）
  AIYX_NOTIFY    可选，设为 0 关闭通知
  PUSHPLUS_TOKEN 可选，配置后额外走 PushPlus

用法：
  python3 aiyx.py           # 登录 + 签到 + 金币统计
  python3 aiyx.py --dump    # 打印签到列表与资产原始返回（排查字段变化）

接口（japi.yinxingyanjing.com）：
  登录   POST /sso/login/baselogin          {sourceChannel, UserId, login_type}
  列表   POST /user/sigouser/getsignlist    {sourcechannel, user_id}
         -> data.todaySignInfo{isSign, continuouslyDays, allCount, msg}
            data.signRules[] 累计签到奖励（totalSignDays → gold/coupon）
  换号   POST /sso/login/minalogin          {sourceChannel, code}
         -> {user_id, open_id, union_id}   ← YYB 取码后走这一步
  签到   POST /user/sigouser/sign-in        {user_id, source_channel}
  资产   POST /user/user-info/getassetheaderinfo {user_id}
         -> data.gold 等（金币/等级以这里为准）
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import random
import string
import sys
import time
from typing import Any, Dict, List, Optional

import requests

if sys.platform == "win32":
    import io
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")

# ====================== 常量 ======================
VERSION = "v3.2.0"
APP_NAME = "爱隐形"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_URL = os.getenv("AIYX_API_BASE", "https://japi.yinxingyanjing.com").rstrip("/")
APP_VERSION = os.getenv("AIYX_VERSION", "2.0.1")
MINI_APP_ID = "wx0a7972d739462c46"
DEFAULT_SERVER = os.getenv("YYB_DEFAULT_SERVER", "192.168.5.168:5703")
TOKEN = "4224D9FF108FE2BAB4B6F30964839B94"   # 仅 AIYX_SIGN=1 或自动补签时使用
SIGN_ENABLED = str(os.getenv("AIYX_SIGN", "0")) == "1"
SIGN_REQUIRED = False   # 运行期学习：一旦被拒过，本轮后续请求都带签名
TIMEOUT = 25
NOTIFY_ENABLED = str(os.getenv("AIYX_NOTIFY", "1")) != "0"

try:
    SLEEP = max(1, int(os.getenv("AIYX_SLEEP", "2")))
except ValueError:
    SLEEP = 2

BOX_WIDTH = 48
BOX_INNER = 46

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/150.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) "
    "NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) "
    "UnifiedPCWindowsWechat(0xf2542134) XWEB/26535"
)

# 成功码：原版用 error_code=10001，部分接口还会给 code=0/200
OK_CODES = (10001, "10001", 0, "0", 1, "1", 200, "200")
LOGIN_GATE = ("不是最新版本", "请升级", "版本")
AUTH_HINTS = ("未登录", "登录失效", "登录已过期", "请重新登录", "用户不存在", "账号异常")
SIGN_HINTS = ("签名", "sign", "非法请求", "timestamp", "noncestr")


# ====================== 日志与边框 ======================
def log(*args):
    print(*args, flush=True)


def _display_width(text):
    width = 0
    for ch in str(text):
        code = ord(ch)
        if code in (0xFE0F, 0xFE0E, 0x200D):
            continue
        width += 2 if code > 0xFF else 1
    return width


def _pad(text, width):
    text = str(text)
    while _display_width(text) > width:
        text = text[:-1]
    return text + " " * max(0, width - _display_width(text))


def box_top(title):
    print()
    print("╔" + "═" * BOX_WIDTH + "╗")
    print("║  " + _pad(title, BOX_INNER) + "║")


def box_line(label, value):
    print("║  " + _pad(f"{label}: {value}", BOX_INNER) + "║")


def box_bottom():
    print("╚" + "═" * BOX_WIDTH + "╝")


def account_frame(index, total, title, source):
    print()
    print("┌" + "─" * BOX_WIDTH + "┐")
    print("│  " + _pad(f"🧩 账号 {index} / {total}　{title}", BOX_INNER) + "│")
    print("│  " + _pad(f"🔗 来源: {source}", BOX_INNER) + "│")
    print("└" + "─" * BOX_WIDTH + "┘")


def hr():
    print()
    print("-" * BOX_WIDTH)


def now_text():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def brief(text, limit=80):
    value = str(text if text is not None else "").replace("\n", " ")
    return value if len(value) <= limit else value[: limit - 1] + "…"


def mask_user_id(user_id: str) -> str:
    user_id = str(user_id)
    return f"{user_id[:6]}***{user_id[-4:]}" if len(user_id) > 10 else user_id


def to_int(value) -> Optional[int]:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def pick(data: Dict[str, Any], keys: List[str]):
    for key in keys:
        value = data.get(key)
        if value not in (None, ""):
            return value
    return None


# ====================== 账号 ======================
def clean_server(value: str) -> str:
    return value.strip().replace("http://", "").replace("https://", "").rstrip("/")


def parse_line(line: str) -> List[Dict[str, Any]]:
    """一行一条：
       服务地址@标识[#备注]  → YYB 取码模式
       userid[#备注]         → 直连模式
       多个 userid 用 # 分隔（老写法）时，短片段当备注处理
    """
    line = line.strip()
    if not line:
        return []
    if "@" in line:
        server, rest = line.split("@", 1)
        note = ""
        if "#" in rest:
            rest, note = rest.split("#", 1)
        return [{
            "server": clean_server(server) or DEFAULT_SERVER,
            "ref": rest.strip(),
            "user_id": "",
            "note": note.strip(),
        }]

    entries: List[Dict[str, Any]] = []
    for seg in line.split("#"):
        seg = seg.strip()
        if not seg:
            continue
        if len(seg) >= 16 or not entries:
            entries.append({"server": "", "ref": "", "user_id": seg, "note": ""})
        else:
            entries[-1]["note"] = seg
    return entries


def split_accounts() -> List[Dict[str, Any]]:
    accounts: List[Dict[str, Any]] = []
    raw = (os.getenv("aiyx") or os.getenv("AIYX_USER") or "").strip()
    for line in raw.splitlines():
        accounts.extend(parse_line(line))
    for line in (os.getenv("YYB_SERVER") or "").splitlines():
        if line.strip():
            accounts.extend(parse_line(line))
    for i, acc in enumerate(accounts, 1):
        acc["index"] = i
        if acc["ref"]:
            acc["remark"] = acc["note"] or f"{acc['ref']}@{acc['server']}"
        else:
            acc["remark"] = acc["note"] or mask_user_id(acc["user_id"])
    return accounts


# ====================== 缓存 ======================
CACHE_DIR = os.path.join(BASE_DIR, "token_caches")
CACHE_FILE = os.path.join(CACHE_DIR, "aiyx_account_cache.json")
CACHE_VERSION = 1


def load_cache() -> Dict[str, Any]:
    try:
        with open(CACHE_FILE, "r", encoding="utf-8") as fp:
            data = json.load(fp)
        if isinstance(data, dict) and data.get("_version") == CACHE_VERSION and isinstance(data.get("accounts"), dict):
            data.setdefault("refs", {})
            return data
    except (OSError, ValueError):
        pass
    return {"_version": CACHE_VERSION, "accounts": {}, "refs": {}}


def save_cache(cache: Dict[str, Any]) -> None:
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        tmp = CACHE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(cache, fp, ensure_ascii=False, indent=2)
        os.replace(tmp, CACHE_FILE)
    except OSError as exc:
        log(f"   ⚠️ [缓存] 写入失败：{brief(exc, 50)}")


def cache_once(cache: Dict[str, Any], user_id: str, **fields) -> None:
    entry = cache["accounts"].get(user_id) or {}
    entry.update({k: v for k, v in fields.items() if v not in (None, "")})
    entry["updated"] = now_text()
    cache["accounts"][user_id] = entry


# ====================== 请求（默认免签名） ======================
def make_nonce(length: int = 16) -> str:
    chars = string.digits + string.ascii_letters
    return "".join(random.choice(chars) for _ in range(length))


def build_headers(sign: bool) -> Dict[str, str]:
    timestamp = str(int(time.time()))
    noncestr = make_nonce()
    headers = {
        "timestamp": timestamp,
        "noncestr": noncestr,
        "sourcechannel": "Mina",
        "User-Agent": UA,
        "Content-Type": "application/json",
        "version": APP_VERSION,
        "Accept": "*/*",
        "Referer": "https://servicewechat.com/wx0a7972d739462c46/173/page-frame.html",
        "Accept-Language": "zh-CN,zh;q=0.9",
    }
    if sign:
        raw = f"noncestr={noncestr}&timestamp={timestamp}&token={TOKEN}"
        headers["signature"] = hashlib.md5(raw.encode("utf-8")).hexdigest().upper()
    return headers


def _looks_like_sign_error(res: Dict[str, Any], status: int) -> bool:
    if status in (401, 403):
        return True
    message = str(res.get("error_msg") or res.get("msg") or res.get("message") or "").lower()
    return any(k.lower() in message for k in SIGN_HINTS)


def request_api(path: str, payload: Dict[str, Any], retry: int = 2, sign: Optional[bool] = None) -> Dict[str, Any]:
    """明文 POST；若服务端要签名，自动补 md5 再重试一次（本轮记住）"""
    global SIGN_REQUIRED
    use_sign = SIGN_ENABLED or SIGN_REQUIRED if sign is None else sign
    last: Dict[str, Any] = {}
    attempt = 0
    while attempt < retry:
        attempt += 1
        headers = build_headers(use_sign)
        try:
            resp = requests.post(f"{BASE_URL}{path}", headers=headers, json=payload, timeout=TIMEOUT)
            text = resp.text or ""
            try:
                data = resp.json()
            except ValueError:
                data = {"code": resp.status_code, "error_msg": text[:120]}
            if not isinstance(data, dict):
                data = {"code": 0, "data": data}
            data.setdefault("_http", resp.status_code)
            if not use_sign and _looks_like_sign_error(data, resp.status_code) and attempt < retry:
                log("   ♻️ [签名] 服务端要求签名，后续请求统一切换 md5")
                SIGN_REQUIRED = True
                use_sign = True
                continue
            if resp.status_code >= 500 and attempt < retry:
                last = data
                time.sleep(1)
                continue
            return data
        except requests.RequestException as exc:
            last = {"code": -1, "error_msg": f"网络异常：{brief(exc, 70)}"}
            if attempt < retry:
                time.sleep(1)
    return last


def is_ok(res: Dict[str, Any]) -> bool:
    """原版用 error_code=10001；兼容 code / success 两种写法"""
    if not isinstance(res, dict):
        return False
    if "error_code" in res:
        code = res.get("error_code")
        if code in (None, ""):
            return True
        return code in OK_CODES
    if res.get("success") is True:
        return True
    if res.get("failed") is True:
        return False
    if res.get("code") is not None:
        return res["code"] in OK_CODES
    return False


def is_auth_error(res: Dict[str, Any]) -> bool:
    if res.get("_http") in (401, 403):
        return True
    message = msg_of(res)
    return any(k in message for k in AUTH_HINTS)


def msg_of(res: Dict[str, Any]) -> str:
    for key in ("error_msg", "msg", "message", "error"):
        value = res.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return json.dumps(res, ensure_ascii=False)[:100]


# ====================== 解析 ======================
def fmt_num(value: Any) -> str:
    try:
        return str(int(float(value)))
    except (TypeError, ValueError):
        return str(value if value is not None else 0)


def status_line(data: Dict[str, Any]) -> str:
    info = data.get("todaySignInfo") or {}
    signed = fmt_num(info.get("isSign")) == "1"
    parts = ["今日已签" if signed else "今日未签"]
    if info.get("continuouslyDays") is not None:
        parts.append(f"连续 {fmt_num(info['continuouslyDays'])} 天")
    if info.get("allCount") is not None:
        parts.append(f"累计 {fmt_num(info['allCount'])} 天")
    message = str(info.get("msg") or "").strip()
    if message:
        parts.append(brief(message, 24))
    return " · ".join(parts)


def is_signed(data: Dict[str, Any]) -> bool:
    info = data.get("todaySignInfo") or {}
    return fmt_num(info.get("isSign")) == "1"


def rule_progress(data: Dict[str, Any]) -> str:
    rules = data.get("signRules") or []
    total = to_int((data.get("todaySignInfo") or {}).get("allCount")) or 0
    candidates = []
    for rule in rules:
        need = to_int(rule.get("totalSignDays"))
        if not need or need <= 0:
            continue
        reward = rule.get("remark") or (
            f"{fmt_num(rule.get('gold'))} 金币" if fmt_num(rule.get("gold")) != "0" else "奖励"
        )
        candidates.append((need, reward))
    if not candidates:
        return ""
    candidates.sort()
    for need, reward in candidates:
        if total < need:
            return f"{need} 天 → {reward}（还差 {need - total} 天）"
    need, reward = candidates[-1]
    return f"{need} 天 → {reward}（已达成）"


LEVEL_KEYS = ["memberLevelName", "levelName", "gradeName", "vipLevelName",
              "member_level_name", "level_name", "grade_name", "memberLevel", "level", "grade"]
LEVEL_MAP = {
    "CommonLevel": "普通会员",
    "SilverLevel": "白银会员",
    "GoldLevel": "黄金会员",
    "PlatinumLevel": "铂金会员",
    "DiamondLevel": "钻石会员",
}
LEVEL_NAME = {0: "普通会员", 1: "白银会员", 2: "黄金会员", 3: "铂金会员", 4: "钻石会员"}


def describe_level(login_data: Dict[str, Any], asset_data: Dict[str, Any]) -> str:
    """等级：login 给 CommonLevel 这种枚举，资产接口给 level 数字 + exp/needExp"""
    raw = str(pick(login_data, ["level", "levelName", "grade"]) or "")
    name = LEVEL_MAP.get(raw, raw)
    level_no = to_int(asset_data.get("level"))
    if not name and level_no is not None:
        name = LEVEL_NAME.get(level_no, f"Lv.{level_no}")
    parts = [name] if name else []
    if level_no is not None:
        parts.append(f"Lv.{level_no}")
    exp = to_int(asset_data.get("exp"))
    if exp is None:
        exp = to_int(login_data.get("exp"))
    need = to_int(asset_data.get("needExp"))
    threshold = to_int(login_data.get("levelthreshold"))
    if need is None and threshold is not None and exp is not None:
        need = max(0, threshold - exp)
    if exp is not None and need is not None and need > 0:
        total = exp + need
        parts.append(f"exp {exp}/{total}（距下一级差 {need}）")
    return " ".join(parts)


# ====================== YYB 取码 / 换 user_id ======================
def yyb_get_code(server: str, ref: str) -> Optional[str]:
    """YYB 服务取码：POST http://{server}/wxapp/getCode {ref, app_id}"""
    url = f"http://{clean_server(server)}/wxapp/getCode"
    log(f"   🎫 [取码] {url} · ref={ref}")
    try:
        resp = requests.post(url, json={"ref": ref, "app_id": MINI_APP_ID}, timeout=20,
                             proxies={"http": None, "https": None})
        data = resp.json()
    except Exception as exc:
        log(f"   ❌ [取码] 请求异常：{brief(exc, 70)}")
        return None
    payload = data.get("data") if isinstance(data, dict) else {}
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except Exception:
            payload = {}
    result = (payload or {}).get("result")
    if isinstance(result, str):
        try:
            result = json.loads(result)
        except Exception:
            result = {}
    code = (result or {}).get("code") if isinstance(result, dict) else None
    if not code:
        message = (data.get("message") or data.get("msg")) if isinstance(data, dict) else ""
        log(f"   ❌ [取码] 失败：{brief(message or json.dumps(data, ensure_ascii=False), 80)}")
        log(f"   💡 [提示] 检查 YYB 服务 http://{clean_server(server)} 是否在线、ref「{ref}」是否已登录")
        return None
    log("   ✅ [取码] code 获取成功")
    return str(code)


def minalogin(code: str) -> Dict[str, Any]:
    """小程序登录：code → user_id / open_id"""
    return request_api("/sso/login/minalogin", {"sourceChannel": "Mina", "code": code})


def user_id_of(res: Dict[str, Any]) -> str:
    for key in ("user_id", "userid", "UserId"):
        value = res.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    data = res.get("data") if isinstance(res.get("data"), dict) else {}
    for key in ("user_id", "userid"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def resolve_identity(acc: Dict[str, Any], cache: Dict[str, Any]):
    """返回 (user_id, 登录态文本, login_res 或 None)"""
    # 直连模式：变量里直接填了 userid
    if not acc.get("ref"):
        return acc["user_id"], "待登录", None

    key = f"{acc['server']}|{acc['ref']}"
    hit = (cache.get("refs") or {}).get(key) or {}
    cached_uid = hit.get("user_id") or ""

    # 先用缓存里的 user_id 试登录，能过就不取码
    if cached_uid:
        log(f"   📦 [缓存] 复用 user_id {mask_user_id(cached_uid)}"
            + (f"（更新于 {hit.get('updated', '-')}）" if hit.get("updated") else ""))
        res = do_login(cached_uid)
        if is_ok(res):
            log("   ✅ [缓存] 登录态有效，跳过取码")
            return cached_uid, "缓存复用", res
        log(f"   ♻️ [缓存] user_id 失效（{brief(msg_of(res), 40)}），重新取码")
        cache.get("refs", {}).pop(key, None)

    code = yyb_get_code(acc["server"], acc["ref"])
    if not code:
        return "", "取码失败", None
    res = minalogin(code)
    new_uid = user_id_of(res)
    if not new_uid:
        log(f"   ❌ [登录] minalogin 未返回 user_id：{brief(json.dumps(res, ensure_ascii=False), 80)}")
        return "", "登录失败", None
    log(f"   🔑 [登录] code 换号成功　🪪 {mask_user_id(new_uid)}")
    cache.setdefault("refs", {})[key] = {
        "user_id": new_uid,
        "open_id": str(res.get("open_id") or ""),
        "union_id": str(res.get("union_id") or ""),
        "updated": now_text(),
    }
    return new_uid, "取码登录", None


# ====================== 单账号 ======================
def fetch_list(user_id: str) -> Dict[str, Any]:
    return request_api("/user/sigouser/getsignlist", {"sourcechannel": "Mina", "user_id": user_id})


def fetch_asset(user_id: str) -> Dict[str, Any]:
    return request_api("/user/user-info/getassetheaderinfo", {"user_id": user_id})


def do_login(user_id: str) -> Dict[str, Any]:
    return request_api(
        "/sso/login/baselogin",
        {"sourceChannel": "Mina", "UserId": user_id, "login_type": "MemberCenter"},
    )


def payload_of(res: Dict[str, Any]) -> Dict[str, Any]:
    data = res.get("data")
    return data if isinstance(data, dict) else {}


def process_account(acc: Dict[str, Any], cache: Dict[str, Any], dump: bool = False) -> Dict[str, Any]:
    user_id = acc["user_id"]
    cached = cache["accounts"].get(user_id) or {}
    result = {
        "index": acc["index"],
        "remark": acc["remark"],
        "ok": False,
        "loginText": "未登录",
        "name": "",
        "level": "",
        "signText": "",
        "before": None,
        "after": None,
        "todayGold": None,
        "monthlyGold": None,
        "rule": "",
        "error": "",
        "cacheHit": False,
    }

    # 1) 身份 + 登录态（YYB 模式先取码换 user_id）
    data_res: Dict[str, Any] = {}
    login_data: Dict[str, Any] = {}
    user_id, identity_text, login_res = resolve_identity(acc, cache)
    if not user_id:
        result["loginText"] = identity_text
        result["error"] = identity_text
        log(f"   ❌ [登录] {identity_text}")
        return result
    result["loginText"] = identity_text

    if login_res is None:
        login_res = do_login(user_id)
        if dump:
            log("   🧾 [登录] " + json.dumps(login_res, ensure_ascii=False)[:600])
    if not is_ok(login_res):
        message = msg_of(login_res)
        result["loginText"] = "版本校验失败" if any(k in message for k in LOGIN_GATE) else "登录失败"
        result["error"] = f"登录失败：{brief(message, 50)}"
        if identity_text in ("缓存复用", "取码登录"):
            result["loginText"] = f"{identity_text} · " + result["loginText"]
        log(f"   ❌ [登录] 失败：{brief(message, 60)}")
        if "版本校验失败" in result["loginText"]:
            log("   💡 版本校验未通过：重新抓包，用 headers 里的 version 与 Referer 页号替换脚本常量")
        cache["accounts"].pop(user_id, None)
        if acc.get("ref"):
            cache.get("refs", {}).pop(f"{acc['server']}|{acc['ref']}", None)
        return result

    login_data = payload_of(login_res)
    name = str(login_data.get("username") or login_data.get("nickname") or "").strip()
    result["name"] = name or result["name"]
    if identity_text == "待登录":
        result["loginText"] = "登录成功"
    log("   🔐 [登录态] " + result["loginText"] + (f"　🪪 {result['name']}" if result["name"] else ""))

    # 2) 会员信息：等级/经验以资产接口为准，登录返回兜底
    asset_res = fetch_asset(user_id)
    if dump:
        log("   🧾 [资产] " + json.dumps(asset_res, ensure_ascii=False)[:500])
    asset_data = payload_of(asset_res) if is_ok(asset_res) else {}
    if not is_ok(asset_res):
        log(f"   ℹ️ [资产] 未取到等级/经验：{brief(msg_of(asset_res), 40)}")
    described = describe_level(login_data, asset_data)
    if described:
        result["level"] = described
    if login_data.get("phone"):
        log(f"   📱 [手机] {login_data['phone']}")
    log(f"   👤 [会员] {result['name'] or acc['remark']}　🏅 [等级] {result['level'] or '未知'}")

    before_gold = to_int(login_data.get("gold"))
    if before_gold is None:
        before_gold = to_int(asset_data.get("gold"))
    result["before"] = before_gold

    # 3) 签到状态
    if not data_res:
        data_res = fetch_list(user_id)
    if dump:
        log("   🧾 [列表] " + json.dumps(data_res, ensure_ascii=False)[:900])
    if not is_ok(data_res):
        result["error"] = f"读取签到信息失败：{brief(msg_of(data_res), 50)}"
        log(f"   ❌ [查询] {result['error']}")
        return result

    data = payload_of(data_res)
    info = data.get("todaySignInfo") or {}
    if result["before"] is None:
        result["before"] = to_int(data.get("gold"))
    log(f"   💰 [金币] {fmt_num(data.get('gold') if data.get('gold') is not None else result['before'])}")
    log(f"   📅 [状态] {status_line(data)}")

    signed_before = is_signed(data)
    if signed_before:
        log("   ⏭️ [签到] 今日已签到，跳过签到请求")
        result["signText"] = "今日已签到"
        result["ok"] = True
    else:
        sign_res = request_api("/user/sigouser/sign-in", {"user_id": user_id, "source_channel": "Mina"})
        if dump:
            log("   🧾 [签到] " + json.dumps(sign_res, ensure_ascii=False)[:400])
        if is_ok(sign_res):
            result["signText"] = "签到成功"
            result["ok"] = True
            log("   ✅ [签到] 签到成功")
        elif any(k in msg_of(sign_res) for k in ("已签", "重复", "签过")):
            result["signText"] = "今日已签到"
            result["ok"] = True
            log(f"   ⏭️ [签到] {brief(msg_of(sign_res), 50)}")
        else:
            result["signText"] = f"签到失败：{brief(msg_of(sign_res), 40)}"
            result["error"] = result["signText"]
            log(f"   ❌ [签到] {result['signText']}")

    # 4) 签到后复查
    after_res = fetch_list(user_id)
    if is_ok(after_res):
        data = payload_of(after_res) or data
    gold_after = to_int(data.get("gold"))
    if gold_after is None and not signed_before:
        after_asset = payload_of(fetch_asset(user_id))
        gold_after = to_int(after_asset.get("gold"))
    result["after"] = gold_after if gold_after is not None else result["before"]
    result["todayGold"] = to_int(data.get("todayGold"))
    result["monthlyGold"] = to_int(data.get("monthlyGold"))
    result["rule"] = rule_progress(data)

    gained = None
    if result["before"] is not None and result["after"] is not None:
        gained = result["after"] - result["before"]
    detail = []
    if result["todayGold"]:
        detail.append(f"今日 +{result['todayGold']}")
    if result["monthlyGold"]:
        detail.append(f"本月 {result['monthlyGold']}")
    if gained:
        detail.append(f"本轮 +{gained}")
    if data.get("nextGold"):
        detail.append(f"明天 +{fmt_num(data['nextGold'])}")
    if data.get("maxGoldPerday"):
        detail.append(f"日上限 {fmt_num(data['maxGoldPerday'])}")
    if detail:
        log(f"   🪙 [金币] {fmt_num(result['after'])}（{' · '.join(detail)}）")
    if result["rule"]:
        log(f"   🎁 [奖励] {result['rule']}")

    cache_once(cache, user_id,
               name=result["name"],
               level=result["level"],
               gold=result["after"],
               sign_date=now_text()[:10] if result["ok"] else cached.get("sign_date"))

    result["ok"] = result["ok"] or bool(result["signText"])
    return result


# ====================== 统计输出 ======================
def delta_text(before, after) -> str:
    if before is None and after is None:
        return "未知"
    if before is None or after is None:
        return f"{after if after is not None else before}"
    diff = after - before
    if diff == 0:
        return f"{after} (+0)"
    return f"{after} ({'+' if diff > 0 else ''}{diff})"


def print_gold_summary(results: List[Dict[str, Any]]) -> None:
    known = [r for r in results if r["after"] is not None]
    gained = sum(max(0, (r["after"] or 0) - (r["before"] or r["after"] or 0)) for r in known)
    box_top("📈 本次金币统计")
    box_line("🎯 本轮新增", f"{gained} 金币")
    box_line("🏦 金币合计", f"{sum((r['after'] or 0) for r in known)}（{len(known)} 个账号）" if known else "接口未返回")
    box_bottom()
    for r in results:
        log(f"   💰 账号 {r['index']} · {r['remark']}")
        log(f"      金币：{delta_text(r['before'], r['after'])}"
            + (f"　今日 +{r['todayGold']}" if r["todayGold"] else "")
            + f"　🏅 等级：{r['level'] or '未知'}")
        if r["rule"]:
            log(f"      🎁 奖励：{r['rule']}")


# ====================== 通知 ======================
def build_notify(results: List[Dict[str, Any]]) -> str:
    lines = [f"【{APP_NAME}】每日签到 {VERSION}"]
    for r in results:
        lines.append("")
        lines.append(f"{'✅' if r['ok'] else '❌'} 账号{r['index']} {r['remark']}")
        lines.append(f"登录态：{r['loginText']}")
        lines.append(f"会员：{r['name'] or '未知'}　等级：{r['level'] or '未知'}")
        lines.append(f"金币：{delta_text(r['before'], r['after'])}")
        lines.append(f"签到：{r['signText'] or '未完成'}")
        if not r["ok"]:
            lines.append(f"失败：{brief(r['error'] or '未知', 80)}")
    return "\n".join(lines)


def send_qinglong_notify(title: str, content: str) -> bool:
    if not NOTIFY_ENABLED:
        log("   ℹ️ [通知] AIYX_NOTIFY=0，已关闭通知")
        return False
    for candidate in (
        "/ql/data/scripts/notify.py",
        "/ql/scripts/notify.py",
        "/ql/data/notify.py",
        "/ql/data/scripts/sendNotify.py",
        os.path.join(BASE_DIR, "notify.py"),
        os.path.join(BASE_DIR, "SendNotify.py"),
    ):
        if not os.path.exists(candidate):
            continue
        try:
            spec = importlib.util.spec_from_file_location("aiyx_ql_notify", candidate)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            sender = getattr(module, "send", None) or getattr(module, "sendNotify", None)
            if callable(sender):
                sender(title, content)
                log("   📨 [通知] 已通过青龙 notify.py 推送")
                return True
        except Exception as exc:
            log(f"   ⚠️ [通知] {brief(exc, 60)}")
    log("   ℹ️ [通知] 未找到青龙 notify 脚本")
    return False


def send_pushplus(title: str, content: str) -> bool:
    token = os.getenv("PUSHPLUS_TOKEN", "")
    if not token:
        return False
    try:
        resp = requests.post(
            "https://www.pushplus.plus/send",
            json={"token": token, "title": title, "content": content, "template": "txt"},
            timeout=15,
        )
        if (resp.json() or {}).get("code") == 200:
            log("   📮 [通知] PushPlus 推送成功")
            return True
        return False
    except Exception:
        return False


# ====================== 主流程 ======================
def main() -> int:
    accounts = split_accounts()
    cache = load_cache()

    # --dump：只打原始返回，用于排查字段变化
    if "--dump" in sys.argv:
        if not accounts:
            print("❌ 未配置 aiyx（userid），无法 dump")
            return 1
        for acc in accounts:
            account_frame(acc["index"], len(accounts), acc["remark"], acc["remark"])
            process_account(acc, cache, dump=True)
        save_cache(cache)
        return 0

    if not accounts:
        print("❌ 未配置环境变量 aiyx（userid，多账号换行或用 # 分隔）")
        return 1

    box_top(f"🎈 {APP_NAME} 每日签到 {VERSION}")
    box_line("🕒 启动时间", now_text())
    box_line("🔢 账号数量", f"{len(accounts)} 个")
    box_line("⏱️ 账号间隔", f"{SLEEP}s")
    box_line("📮 通知", "开启" if NOTIFY_ENABLED else "关闭")
    box_line("🗂️ 缓存", f"{len(cache['accounts'])} 条 · aiyx_account_cache.json")
    box_line("🔏 签名", "强制 md5" if SIGN_ENABLED else "免签名（被拒自动补签）")
    yyb_count = sum(1 for a in accounts if a.get("ref"))
    if yyb_count:
        box_line("🎫 取码", f"YYB 模式 {yyb_count} 个账号")
    box_bottom()

    results: List[Dict[str, Any]] = []
    for acc in accounts:
        source = (f"YYB {acc['server']}@{acc['ref']}" if acc.get("ref")
                  else f"userid {acc['remark']}")
        account_frame(acc["index"], len(accounts), f"标识 {acc['remark']}", source)
        try:
            result = process_account(acc, cache)
        except Exception as exc:
            result = {
                "index": acc["index"], "remark": acc["remark"], "ok": False,
                "loginText": "异常", "name": "", "level": "", "signText": "",
                "before": None, "after": None, "todayGold": None, "rule": "",
                "error": f"异常：{brief(exc, 60)}", "cacheHit": False,
            }
            log(f"   ❌ [异常] {result['error']}")
        results.append(result)
        log(f"   {'✅' if result['ok'] else '❌'} [完成] " +
            ("该账号任务执行完成" if result["ok"] else "该账号存在失败项"))
        hr()
        save_cache(cache)
        if acc["index"] < len(accounts):
            log(f"   ⏳ 等待 {SLEEP}s 后执行下一个账号...")
            time.sleep(SLEEP)

    # 明细
    log()
    for r in results:
        log(f"{'✅' if r['ok'] else '❌'} 【账号 {r['index']} · {r['remark']}】")
        log(f"   👤 [会员] {r['name'] or '未知'}　🏅 [等级] {r['level'] or '未知'}")
        log(f"   🔐 [登录态] {r['loginText']}")
        log(f"   💰 [金币] {delta_text(r['before'], r['after'])}")
        log(f"   📅 [签到] {r['signText'] or ('已完成' if r['ok'] else '未完成')}")
        if r["rule"]:
            log(f"   🎁 [奖励] {r['rule']}")
        if not r["ok"]:
            log(f"   ⚠️ [失败] {brief(r['error'] or '见上方日志', 80)}")

    # 本次金币统计（在"执行汇总"之前）
    log()
    print_gold_summary(results)

    success = sum(1 for r in results if r["ok"])
    login_bad = sum(1 for r in results
                    if "登录失败" in r["loginText"] or "版本校验失败" in r["loginText"])
    known = [r for r in results if r["after"] is not None]
    box_top(f"🏁 🎈 {APP_NAME} 执行汇总")
    box_line("📊 执行结果", f"成功 {success} / 失败 {len(results) - success} / 共 {len(results)}")
    box_line("🔐 登录态", f"异常 {login_bad} 个" if login_bad else "全部正常")
    box_line("🏦 金币合计", f"{sum((r['after'] or 0) for r in known)}" if known else "接口未返回")
    box_line("🗂️ 缓存写入", f"{len(cache['accounts'])} 条")
    box_line("🕒 结束时间", now_text())
    box_bottom()

    title = f"🎈 {APP_NAME} 签到完成"
    content = build_notify(results)
    if NOTIFY_ENABLED:
        send_qinglong_notify(title, content)
        send_pushplus(title, content)

    return 0 if success == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
