#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# version: 1.1.0
# name: DT生活
# cron: 48 15,3 * * *

"""
DT生活（ebeck）签到 · HXEK 输出模板版

流程：YYB_SERVER 取码 → userLogin 换 token → 用户积分接口（开跑前校验）
      → userSign 签到 → 查询总积分

输出：HXEK 风格边框 + 账号卡片 + 登录态 + 本次积分统计 + 执行汇总

环境变量：
- YYB_SERVER        必填；YYB Go 地址@微信账号标识，多账号每行一条，可带 #备注
- PROXY_API         品赞代理提取链接（可选）
- PROXY_TYPE        http / socks5，默认 http
- PLUSPLUS_TOKEN    PushPlus 推送（可选）
- DTSH_NOTIFY       默认 1；0=关闭通知

缓存：脚本目录 token_caches/dtsh_token_cache.json，按「地址|标识」隔离，不设固定过期
"""

import base64
import importlib.util
import json
import os
import random
import re
import time
from datetime import datetime
from urllib.parse import quote

import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

APP_NAME = "DT生活"
VERSION = "1.1.0"
APP_ID = "wx51a2021dd921f747"

LOGIN_URL = "https://ebeikeapi.ebeck.cn/api/v2/user/userLogin"
SIGN_URL = "https://ebeikeapi.ebeck.cn/api/v2/user/userSign"
TOTAL_POINTS_URL = "https://ebeikeapi.ebeck.cn/api/v2/user/userPointsGoldInfo"

PLUSPLUS_TOKEN = os.getenv("PLUSPLUS_TOKEN", "")
PROXY_API = os.getenv("PROXY_API", "")
PROXY_TYPE = os.getenv("PROXY_TYPE", "http").lower()
PROXY_RETRY_TIMES = 3
PROXY_VALIDATE_URL = "http://httpbin.org/ip"
ENABLE_DIRECT_FALLBACK = True
REQUEST_TIMEOUT = 20
NOTIFY_ENABLED = os.getenv("DTSH_NOTIFY", "1").strip() != "0"

USER_AGENT_LIST = [
    "Mozilla/5.0 (Linux; Android 14; 2512BPNDAC Build/UKQ1.230917.001; wv) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Version/4.0 Chrome/146.0.7680.153 Mobile Safari/537.36 XWEB/1460043 "
    "MMWEBSDK/20251006 MMWEBID/2089 MicroMessenger/8.0.66.2980(0x28004234) WeChat/arm64 "
    "Weixin NetType/WIFI Language/zh_CN ABI/arm64 MiniProgramEnv/android",
    "Mozilla/5.0 (Linux; Android 13; Redmi K60 Build/TKQ1.221114.001; wv) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.102 Mobile Safari/537.36 XWEB/1300003 "
    "MMWEBSDK/20250901 MiniProgramEnv/android",
    "Mozilla/5.0 (Linux; Android 12; MI 11 Build/SKQ1.211006.001; wv) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Version/4.0 Chrome/125.0.6422.111 Mobile Safari/537.36 XWEB/1250002 "
    "MMWEBSDK/20250801 MiniProgramEnv/android",
]

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
TOKEN_CACHE_FILE = os.path.join(SCRIPT_DIR, "token_caches", "dtsh_token_cache.json")

BOX_WIDTH = 48
BOX_INNER = 46

AUTH_PATTERN = re.compile(
    r"登录(态|状态)?\s*(已)?\s*(失效|过期|超时)|请重新登录|请先登录|未登录"
    r"|token\s*(已)?\s*(失效|过期|无效)|登录凭证\s*(已)?\s*(失效|过期|无效)"
    r"|授权\s*(已)?\s*(失效|过期)|身份验证失败|凭证失效|重新授权|\b401\b|\b403\b",
    re.I,
)


# ===================== 日志与边框 =====================
def log(*args):
    print(*args, flush=True)


def _display_width(text):
    width = 0
    for ch in str(text):
        code = ord(ch)
        if code in (0xfe0f, 0xfe0e, 0x200d):
            continue
        width += 2 if code > 0xff else 1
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
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def token_expire_ts(token):
    """尽力从 JWT 的 exp 字段读 token 到期时间；非 JWT 返回 0。"""
    parts = str(token or "").split(".")
    if len(parts) != 3:
        return 0
    try:
        seg = parts[1] + "=" * (-len(parts[1]) % 4)
        payload = json.loads(base64.urlsafe_b64decode(seg).decode("utf-8"))
        exp = int(payload.get("exp") or 0)
        return exp if exp > 0 else 0
    except Exception:
        return 0


def cache_expired(entry):
    exp = int((entry or {}).get("expiresAt") or 0)
    if exp:
        return exp <= int(time.time()) + 60
    exp = token_expire_ts((entry or {}).get("token"))
    return bool(exp and exp <= int(time.time()) + 60)


def mask(value):
    value = str(value or "")
    if len(value) <= 4:
        return "***"
    if len(value) <= 10:
        return f"{value[:2]}***{value[-2:]}"
    return f"{value[:5]}***{value[-3:]}"


def brief(value, limit=90):
    text = str(value or "").replace("\n", " ")
    return text[: limit - 1] + "…" if len(text) > limit else text


def login_text(item):
    source = item.get("loginSource") or ""
    state = item.get("loginState") or "未确认"
    return f"{source}（{state}）" if source else state


def to_number(value):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return -1


def to_int_or_none(value):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


# ===================== 账号解析 =====================
def parse_entry(raw):
    value = str(raw or "").strip()
    if not value or "@" not in value:
        return "", "", ""
    note = ""
    hash_pos = value.rfind("#")
    at_pos = value.rfind("@")
    if hash_pos > at_pos:
        note = value[hash_pos + 1:].strip()
        value = value[:hash_pos].strip()
    at_pos = value.rfind("@")
    server = re.sub(r"^https?://", "", value[:at_pos].strip()).rstrip("/")
    ref = value[at_pos + 1:].strip()
    return server, ref, note


def ckey(server, ref):
    return f"{server}|{ref}"


# ===================== 缓存 =====================
def read_token_cache():
    try:
        if not os.path.exists(TOKEN_CACHE_FILE):
            return {}
        with open(TOKEN_CACHE_FILE, "r", encoding="utf-8") as f:
            return json.load(f) or {}
    except Exception:
        return {}


def write_token_cache(cache):
    try:
        os.makedirs(os.path.dirname(TOKEN_CACHE_FILE), exist_ok=True)
        with open(TOKEN_CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False, indent=2)
    except Exception as exc:
        log(f"   ⚠️ [缓存] 写入失败：{exc}")


def load_cache_entry(cache, server, ref, raw):
    key = ckey(server, ref)
    entry = cache.get(key)
    if isinstance(entry, dict) and entry.get("token"):
        return entry
    for legacy in (ref, f"{server}@{ref}", str(raw).strip()):
        if not legacy:
            continue
        old = cache.get(legacy)
        if isinstance(old, dict) and old.get("token"):
            cache[key] = dict(old)
            cache[key].setdefault("updatedAt", now_text())
            cache.pop(legacy, None)
            write_token_cache(cache)
            log("   🗂️ [缓存] 已将旧缓存键迁移为「地址|标识」")
            return cache[key]
    return None


def save_cache_entry(server, ref, token, extra=None):
    cache = read_token_cache()
    data = {"token": token, "updatedAt": now_text()}
    if extra:
        data.update(extra)
    cache[ckey(server, ref)] = data
    write_token_cache(cache)


def drop_cache_entry(server, ref):
    cache = read_token_cache()
    cache.pop(ckey(server, ref), None)
    write_token_cache(cache)


# ===================== YYB 取码 =====================
def get_wx_code(server, ref):
    log(f"   🧾 [授权] 取码请求 http://{server}/wxapp/getCode")
    try:
        resp = requests.post(
            f"http://{server}/wxapp/getCode",
            json={"ref": ref, "app_id": APP_ID},
            timeout=20,
            proxies={"http": None, "https": None},
        )
        data = resp.json()
    except Exception as exc:
        log(f"   ❌ [取码] 请求异常：{brief(exc)}")
        return None

    payload = data.get("data") or {}
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except Exception:
            payload = {}
    result = payload.get("result")
    if isinstance(result, str):
        try:
            result = json.loads(result)
        except Exception:
            result = {}
    code = (result or {}).get("code")
    if to_number(data.get("code")) != 0 or not code:
        log(f"   ❌ [取码] 取码失败：{brief(data.get('message') or data.get('msg') or 'YYB 未返回 code')}")
        log(f"   💡 [提示] 请检查 YYB 服务地址 http://{server} 是否在线、{ref} 是否已登录")
        return None
    log("   ✅ [取码] 取码成功")
    return str(code)


# ===================== 代理 =====================
def direct_session():
    session = requests.Session()
    session.trust_env = False
    return session


def parse_proxy_response(text):
    if not isinstance(text, str):
        text = json.dumps(text, ensure_ascii=False)
    text = text.strip()
    if not text:
        return None
    try:
        data = json.loads(text)
        proxy_obj = None
        if isinstance(data.get("data"), list) and data["data"]:
            proxy_obj = data["data"][0]
        elif isinstance(data.get("data"), dict):
            proxy_obj = data["data"]
        elif data.get("ip") and data.get("port"):
            proxy_obj = data
        elif isinstance(data.get("result"), dict):
            proxy_obj = data["result"]
        if proxy_obj:
            host = proxy_obj.get("ip") or proxy_obj.get("host")
            port = proxy_obj.get("port")
            if host and port:
                return {
                    "host": str(host),
                    "port": int(port),
                    "username": proxy_obj.get("user") or proxy_obj.get("username") or "",
                    "password": proxy_obj.get("pass") or proxy_obj.get("password") or "",
                }
    except Exception:
        pass
    if ":" in text:
        parts = text.split(":")
        if len(parts) >= 2:
            try:
                return {
                    "host": parts[0],
                    "port": int(parts[1]),
                    "username": parts[2] if len(parts) > 2 else "",
                    "password": parts[3] if len(parts) > 3 else "",
                }
            except ValueError:
                return None
    return None


def build_proxy_dict(proxy_info):
    if not proxy_info:
        return None
    host = proxy_info["host"]
    port = proxy_info["port"]
    username = proxy_info.get("username", "")
    password = proxy_info.get("password", "")
    auth = f"{quote(username)}:{quote(password)}@" if username and password else ""
    scheme = "socks5" if PROXY_TYPE == "socks5" else "http"
    url = f"{scheme}://{auth}{host}:{port}"
    return {"http": url, "https": url}


def validate_proxy(proxies):
    if not proxies:
        return False, ""
    try:
        resp = requests.get(PROXY_VALIDATE_URL, proxies=proxies, timeout=15, verify=False)
        if resp.status_code == 200:
            try:
                ip = resp.json().get("origin", "未知")
            except Exception:
                ip = "未知"
            return True, ip
    except Exception:
        pass
    return False, ""


def get_valid_proxy():
    if not PROXY_API:
        return None, ""
    for index in range(1, PROXY_RETRY_TIMES + 1):
        try:
            resp = direct_session().get(PROXY_API, timeout=15, verify=False)
            info = parse_proxy_response(resp.text)
            if not info:
                log(f"   ⚠️ [代理] 第 {index} 次代理解析失败")
                continue
            proxies = build_proxy_dict(info)
            ok, ip = validate_proxy(proxies)
            if ok:
                log(f"   ✅ [代理] {info['host']}:{info['port']}，出口 IP {ip}")
                return proxies, ip
            log(f"   ⚠️ [代理] 第 {index} 次代理不可用")
        except Exception as exc:
            log(f"   ⚠️ [代理] 第 {index} 次获取异常：{brief(exc)}")
        if index < PROXY_RETRY_TIMES:
            time.sleep(2)
    log("   ⚠️ [代理] 获取失败，降级直连")
    return None, ""


def request_with_proxy(method, url, proxies=None, **kwargs):
    kwargs.setdefault("timeout", REQUEST_TIMEOUT)
    kwargs.setdefault("verify", False)
    if proxies:
        try:
            return requests.request(method, url, proxies=proxies, **kwargs)
        except Exception as exc:
            log(f"   ⚠️ [代理] 代理请求失败：{brief(exc)}")
            if not ENABLE_DIRECT_FALLBACK:
                raise
            log("   🔁 [兜底] 切换直连重试")
    session = direct_session()
    return session.request(method, url, **kwargs)


# ===================== 业务接口 =====================
def base_headers():
    return {
        "Content-Type": "application/json",
        "charset": "utf-8",
        "User-Agent": random.choice(USER_AGENT_LIST),
    }


def refresh_token(server, ref, proxies):
    code = get_wx_code(server, ref)
    if not code:
        return None, None

    headers = base_headers()
    payload = {"code": code, "appId": APP_ID, "client": "wxmp", "version": "251",
               "pid": "", "channeltype": ""}
    log("   🔐 [登录] 使用 code 换取 token...")
    try:
        resp = request_with_proxy("POST", LOGIN_URL, proxies=proxies, json=payload, headers=headers)
        data = resp.json()
    except Exception as exc:
        log(f"   ❌ [登录] 请求异常：{brief(exc)}")
        return None, None

    payload = data.get("data") or {}
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except Exception:
            payload = {}
    token = (payload or {}).get("token", "")
    if token:
        log(f"   ✅ [登录] 登录成功（token {mask(token)}，已写入缓存）")
        return token, headers
    log(f"   ❌ [登录] 登录失败：{brief(data.get('msg') or data.get('message') or data)}")
    return None, None


def get_user_info(token, headers, proxies):
    """用户信息 + 总积分，同时用作开跑前校验 → (昵称, 手机号, 总积分, 错误, 是否鉴权失败)"""
    req_headers = {**headers, "Authorization": f"Bearer {token}"}
    payload = {"version": "251", "client": "wxmp", "token": token}
    try:
        resp = request_with_proxy("POST", TOTAL_POINTS_URL, proxies=proxies, json=payload, headers=req_headers)
        data = resp.json()
    except Exception as exc:
        return "未知", "未知", None, brief(exc), False

    status = int(getattr(resp, "status_code", 0) or 0)
    code = to_number(data.get("code"))

    d = data.get("data")
    if isinstance(d, str):
        try:
            d = json.loads(d)
        except Exception:
            d = {}
    d = d or {}
    points = d.get("points")
    if to_number(data.get("code")) in (0, 200) or points is not None:
        return d.get("nickname", "未知"), d.get("mobile", "未知"), points, "", False
    msg = str(data.get("msg") or data.get("message") or data.get("error") or "").strip()
    auth = status in (401, 403) or code in (401, 403, 40101, 40102) or bool(AUTH_PATTERN.search(msg))
    return "未知", "未知", None, brief(msg or data, 60), auth


def do_sign(token, headers, proxies):
    payload = {"version": "251", "client": "wxmp", "token": token}
    try:
        resp = request_with_proxy("POST", SIGN_URL, proxies=proxies, json=payload, headers=headers)
        data = resp.json()
        status = int(getattr(resp, "status_code", 0) or 0)
    except Exception as exc:
        return None, f"请求异常：{brief(exc)}", False

    for _ in range(2):
        if not isinstance(data, str):
            break
        try:
            data = json.loads(data)
        except json.JSONDecodeError:
            return {"msg": data, "data": {}}, str(data), False
    if not isinstance(data, dict):
        return {"msg": str(data), "data": {}}, str(data), False
    msg = str(data.get("msg") or data.get("message") or "完成")
    auth = status in (401, 403) or to_number(data.get("code")) in (401, 403, 40101, 40102) or bool(AUTH_PATTERN.search(msg))
    return data, msg, auth


def judge_sign(msg, get_points, sign_num):
    if any(word in msg for word in ("已签", "重复")):
        return True
    if any(word in msg for word in ("失败", "错误", "异常", "不足", "未开始")):
        return False
    if to_number(get_points) > 0 or to_number(sign_num) > 0:
        return True
    return "成功" in msg


# ===================== 单账号流程 =====================
def run_account(index, total, raw_entry):
    server, ref, note = parse_entry(raw_entry)
    if not server or not ref:
        log(f"   ❌ [账号] 第 {index} 行格式无效，跳过：{brief(raw_entry)}")
        return {"index": index, "source": str(raw_entry).strip(), "name": str(raw_entry).strip(),
                "remark": str(raw_entry).strip(), "success": False, "loginSource": "",
                "loginState": "未取得", "nickname": "-", "signMsg": "", "getPoints": 0,
                "signNum": 0, "totalPoints": "未知", "pointsBefore": None,
                "pointsAfter": None, "gain": 0, "error": "账号格式无效"}

    title = f"标识 {ref}" + (f"（{note}）" if note else "")
    account_frame(index, total, title, f"{server}@{ref}")

    result = {"index": index, "source": f"{server}@{ref}", "name": title,
              "remark": note or ref or f"账号{index}", "success": False,
              "loginSource": "", "loginState": "未取得", "nickname": "-", "uid": "-",
              "signMsg": "", "getPoints": 0, "signNum": 0, "totalPoints": "未知",
              "pointsBefore": None, "pointsAfter": None, "gain": 0, "error": ""}

    proxies, proxy_ip = get_valid_proxy()
    if proxies:
        log(f"   🌐 [代理] 使用专属代理，出口 IP {proxy_ip}")
    else:
        log("   🌐 [代理] 未配置 PROXY_API，使用直连")
    time.sleep(random.randint(1, 2))

    cache = read_token_cache()
    entry = load_cache_entry(cache, server, ref, raw_entry)
    token = ""
    headers = base_headers()
    points = None

    for attempt in range(2):
        # ---------- ① 缓存 ----------
        if attempt == 0 and entry:
            if cache_expired(entry):
                log("   ⏰ [缓存] token 已到期或临近到期，清理后重新登录")
                drop_cache_entry(server, ref)
                entry = None
                result["loginState"] = "失效"
            else:
                token = entry["token"]
                log(f"   💾 [缓存] 复用已保存的 token（{mask(token)}）")
                nickname, uid, points, msg, auth = get_user_info(token, headers, proxies)
                points = to_int_or_none(points)
                if points is not None:
                    result["loginSource"] = "缓存"
                    result["loginState"] = "有效"
                    result["nickname"] = nickname
                    result["uid"] = str(uid)
                    result["pointsBefore"] = points
                    result["pointsAfter"] = points
                    result["totalPoints"] = points
                    log("   ✅ [校验] 登录凭证校验通过（用户积分接口）")
                    log(f"   👤 [账户] 昵称={nickname}")
                    log(f"   💰 [积分] 当前 {points} 分")
                else:
                    # 缓存失效不再直接判失败：清缓存后走一次重新登录，避免短 token 一过期就整号失败
                    reason = "登录凭证失效" if auth else "校验失败"
                    log(f"   ♻️ [缓存] {reason}（{brief(msg, 60)}），清理缓存后重新登录")
                    result["loginState"] = "失效"
                    drop_cache_entry(server, ref)
                    token = ""
                    entry = None

        # ---------- ② 登录 ----------
        if not token:
            if attempt == 1:
                log("   ♻️ [登录] 重新登录后再试一次")
            token, headers = refresh_token(server, ref, proxies)
            if not token:
                result["error"] = "Token 获取失败（检查 YYB 服务地址与账号标识）"
                return result
            save_cache_entry(server, ref, token, {"expiresAt": token_expire_ts(token)} if token_expire_ts(token) else None)
            result["loginSource"] = "重新登录" if result["loginState"] == "失效" else "新登录"
            result["loginState"] = "有效"
            nickname, uid, points, msg, auth = get_user_info(token, headers, proxies)
            points = to_int_or_none(points)
            if points is None:
                if auth and attempt == 0:
                    result["loginState"] = "失效"
                    log(f"   ♻️ [登录] 新 token 校验未通过（{brief(msg, 60)}），清理缓存后重登一次")
                    drop_cache_entry(server, ref)
                    token = ""
                    continue
                result["loginState"] = "校验失败"
                log(f"   ❌ [账户] 登录后用户信息查询失败：{brief(msg)}")
                result["error"] = f"登录后用户信息查询失败（{msg}）"
                return result
            result["nickname"] = nickname
            result["uid"] = str(uid)
            result["pointsBefore"] = points
            result["pointsAfter"] = points
            result["totalPoints"] = points
            log("   ✅ [校验] 登录凭证校验通过（用户积分接口）")
            log(f"   👤 [账户] 昵称={nickname}")
            log(f"   💰 [积分] 当前 {points} 分")

        # ---------- ③ 签到 ----------
        time.sleep(random.randint(3, 8))
        data, msg, auth = do_sign(token, headers, proxies)
        if data is None:
            result["error"] = msg
            log(f"   ❌ [签到] {msg}")
            return result
        if auth and attempt == 0:
            log(f"   ♻️ [签到] 鉴权失败（{brief(msg, 60)}），清理缓存后重登重跑")
            drop_cache_entry(server, ref)
            token = ""
            result["loginState"] = "失效"
            continue

        sign_data = data.get("data")
        if isinstance(sign_data, str):
            try:
                sign_data = json.loads(sign_data)
            except Exception:
                sign_data = {}
        sign_data = sign_data if isinstance(sign_data, dict) else {}
        get_points = sign_data.get("points", 0)
        sign_num = sign_data.get("sign_num", 0)
        result["signMsg"] = msg
        result["getPoints"] = get_points
        result["signNum"] = sign_num
        result["success"] = judge_sign(msg, get_points, sign_num)
        log(f"   {'✅' if result['success'] else '❌'} [签到] {msg}")
        log(f"   📅 [累计] 已签到 {sign_num} 次，本次获得 {get_points} 积分")

        # ---------- ④ 复查积分 ----------
        time.sleep(1)
        nickname2, uid2, points2, msg2, _ = get_user_info(token, headers, proxies)
        points2 = to_int_or_none(points2)
        if points2 is not None:
            result["pointsAfter"] = points2
            if isinstance(points, (int, float)):
                result["gain"] = int(points2) - int(points)
            elif to_number(get_points) > 0:
                result["gain"] = to_number(get_points)
            result["totalPoints"] = f"{points} → {points2}"
            log(f"   💰 [积分] {points} → {points2} 分")
        else:
            if to_number(get_points) > 0:
                result["gain"] = to_number(get_points)
            log(f"   ⚠️ [积分] 复查失败：{brief(msg2)}")

        if result["success"]:
            log("   ✅ [完成] 该账号任务执行完成")
        else:
            result["error"] = f"签到未成功：{msg}"
            log(f"   ⚠️ [完成] {result['error']}")
        return result

    result["error"] = result["error"] or "多次重试后仍失败"
    return result


# ===================== 统计 =====================
def print_point_summary(results):
    known = [r for r in results if isinstance(r.get("pointsAfter"), (int, float))]
    total = sum(int(r["pointsAfter"]) for r in known)
    changed = [r for r in results if int(r.get("gain") or 0) != 0]
    gained = sum(int(r.get("gain") or 0) for r in results)

    log("📊 本次积分统计")
    total_text = str(total) if known else "未知"
    log(f"💰 当前积分合计：{total_text}（{len(known)} 个账号）")
    log(f"📈 本次新增：{gained:+d}（{len(changed)} 个账号有变化）")
    log("🏅 账号明细：")
    for r in results:
        icon = "✅" if r.get("success") else "❌"
        name = r.get("remark") or r.get("nickname") or f"账号{r.get('index')}"
        current = r.get("pointsAfter")
        current_text = str(int(current)) if isinstance(current, (int, float)) else "未知"
        gain = int(r.get("gain") or 0)
        log(f"   {icon} 账号{r.get('index')}  {name}  登录态 {login_text(r)}  当前 {current_text} 今日 {gain:+d}")


# ===================== 通知 =====================
def send_qinglong_notify(title, content):
    for path in (
        "/ql/data/scripts/notify.py",
        "/ql/scripts/notify.py",
        "/ql/data/notify.py",
        os.path.join(SCRIPT_DIR, "notify.py"),
    ):
        if not os.path.exists(path):
            continue
        try:
            spec = importlib.util.spec_from_file_location("ql_notify", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            fn = getattr(mod, "send", None) or getattr(mod, "sendNotify", None)
            if fn:
                fn(title, content)
                return True
        except Exception:
            continue
    return False


def send_pushplus(title, content):
    if not PLUSPLUS_TOKEN:
        return False
    try:
        requests.post("https://www.pushplus.plus/send",
                      json={"token": PLUSPLUS_TOKEN, "title": title, "content": content, "template": "txt"},
                      timeout=15, verify=False)
        return True
    except Exception:
        return False


def build_notify(results):
    ok = sum(1 for r in results if r.get("success"))
    lines = [f"【{APP_NAME}】签到结果", f"成功 {ok} / 失败 {len(results) - ok} / 共 {len(results)}", ""]
    for r in results:
        flag = "✅" if r.get("success") else "❌"
        lines.append(f"{flag} 账号{r.get('index')} {r.get('remark') or r.get('name') or r.get('source')}")
        lines.append(f"   登录：{login_text(r)}")
        lines.append(f"   昵称：{r.get('nickname')}")
        lines.append(f"   签到：{r.get('signMsg') or '-'}")
        lines.append(f"   累计：{r.get('signNum') if r.get('signNum') is not None else '-'} 次，本次 {r.get('getPoints') if r.get('getPoints') is not None else '-'} 分")
        lines.append(f"   积分：{r.get('totalPoints')}")
        if not r.get("success"):
            lines.append(f"   失败：{r.get('error') or '-'}")
        lines.append("")
    return "\n".join(lines)


# ===================== 主流程 =====================
def main():
    entries = [line.strip() for line in os.getenv("YYB_SERVER", "").splitlines() if line.strip()]
    if not entries:
        log("❌ 未配置环境变量 YYB_SERVER")
        log("格式：YYB Go 服务地址@微信账号标识[#备注]，多账号换行分隔")
        return []
    valid = [e for e in entries if "@" in e]
    if not valid:
        log("❌ YYB_SERVER 无有效账号（格式：地址@标识[#备注]）")
        return []

    box_top(f"🛍️ {APP_NAME} 自动签到")
    box_line("🕒 启动时间", now_text())
    box_line("🔢 账号数量", f"{len(valid)} 个")
    box_line("💾 缓存", "token_caches/dtsh_token_cache.json")
    box_line("🌐 代理", "品赞代理" if PROXY_API else "直连")
    box_bottom()

    results = []
    for i, entry in enumerate(valid, 1):
        try:
            results.append(run_account(i, len(valid), entry))
        except Exception as exc:
            log(f"   ❌ [执行] 账号 {i} 未捕获异常：{brief(exc)}")
            results.append({"index": i, "source": entry, "name": entry, "remark": entry,
                            "success": False, "loginSource": "", "loginState": "未取得",
                            "nickname": "-", "signMsg": "", "getPoints": 0, "signNum": 0,
                            "totalPoints": "未知", "pointsBefore": None, "pointsAfter": None,
                            "gain": 0, "error": f"异常 {brief(exc)}"})
        hr()
        if i < len(valid):
            log("   ⏳ 等待2秒后执行下一个账号...")
            time.sleep(2)

    log()
    for r in results:
        title = r.get("remark") or r.get("name") or r.get("source") or "-"
        if r.get("success"):
            log(f"✅ 【账号 {r.get('index')} · {title}】")
            log(f"   🔐 [登录] {login_text(r)}")
            log(f"   👤 [账户] {r.get('nickname')}")
            log(f"   📅 [签到] {r.get('signMsg') or '-'}")
            log(f"   💰 [积分] {r.get('totalPoints')} 分（本次 {int(r.get('gain') or 0):+d}）")
        else:
            log(f"❌ 【账号 {r.get('index')} · {title}】")
            log(f"   🔐 [登录] {login_text(r)}")
            log(f"   📅 [签到] {r.get('signMsg') or '-'}")
            log(f"   💰 [积分] {r.get('totalPoints')}")
            log(f"   ⚠️ [失败] {r.get('error') or '未知错误'}")

    hr()
    print_point_summary(results)

    ok = sum(1 for r in results if r.get("success"))
    fail = len(results) - ok
    valid_login = sum(1 for r in results if r.get("loginState") == "有效")
    box_top(f"🏁 {APP_NAME} 执行汇总")
    box_line("📊 执行结果", f"成功 {ok} / 失败 {fail} / 共 {len(results)}")
    box_line("🔐 登录态", f"有效 {valid_login} / 共 {len(results)}")
    box_line("🕒 结束时间", now_text())
    box_bottom()

    if NOTIFY_ENABLED:
        content = build_notify(results)
        if send_qinglong_notify(f"{APP_NAME} 任务结果", content):
            log("   📮 [通知] 已调用青龙 notify.py")
        else:
            log("   ℹ️ [通知] 未找到青龙 notify.py")
        if send_pushplus(f"{APP_NAME} 任务结果", content):
            log("   📮 [推送] PushPlus 已发送")
    else:
        log("   ℹ️ [通知] DTSH_NOTIFY=0，已关闭通知")

    return results


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        log(f"❌ 程序异常: {exc}")
