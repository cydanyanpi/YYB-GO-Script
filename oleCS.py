#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# name: OLE超市
# version: v1.0.0
# cron: 16 6,18 * * *

"""
OLE 超市小程序 自动签到（YYB-GO 版） v1.0.0

环境变量：
- YYB_SERVER        必填；YYB Go 地址@微信账号标识，多账号每行一条，可带 #备注
- OLE_NOTIFY        默认 1；0=关闭通知（青龙 notify.py 与 PushPlus 一起关）
- PLUSPLUS_TOKEN    可选；配置后额外走 PushPlus 推送（兼容 PUSHPLUS_TOKEN）
- OLE_LOCATION      可选；覆盖默认门店定位「经度,纬度」，用于自动匹配门店

缓存：脚本目录 token_caches/ole_token_cache.json，按「地址|标识」隔离，不设固定过期；
      开跑前只调只读签到状态接口校验登录态，失效才取码重新登录（attempt 上限 2）。
"""

import importlib.util
import json
import os
import random
import re
import time
from datetime import datetime

import requests

APP_NAME = "OLE超市"
APP_ID = "wx6c61aaeba1551439"
BASE_URL = "https://ole-app.crvole.com.cn"
UNIQUE = "weapp-cd343bf0-d546-ed7f-aace-59c826aed36b"

# 定位经纬度，用于自动匹配对应门店（可用 OLE_LOCATION 覆盖）
LOCATION = os.getenv("OLE_LOCATION", "119.17437689887153,26.149126519097223")

COMMON_HEADERS = {
    "appVersion": "1.10.32",
    "channel": "wxmini",
    "os": "android",
    "Tenant": "VGDT",
    "Tenant-Channel": "OLE",
    "content-type": "application/json",
}

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TOKEN_CACHE_FILE = os.path.join(BASE_DIR, "token_caches", "ole_token_cache.json")
NOTIFY_ENABLED = os.getenv("OLE_NOTIFY", "1") != "0"
PLUSPLUS_TOKEN = os.getenv("PLUSPLUS_TOKEN", "") or os.getenv("PUSHPLUS_TOKEN", "")

BOX_WIDTH = 48
BOX_INNER = 46

UA_POOL = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/144.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI "
    "MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) "
    "UnifiedPCWindowsWechat(0xf2541d41) XWEB/25560",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50 NetType/WIFI Language/zh_CN",
    "Mozilla/5.0 (Linux; Android 14; 23127PN0CC Build/UKQ1.230804.001) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.49",
]

# 登录态失效关键词（命中则清缓存重登）
AUTH_PATTERN = re.compile(
    r"未登录|登录失效|登录已过期|请重新登录|session\s*(无效|过期|失效)|token\s*(无效|过期|失效)"
    r"|未授权|unauthorized|-4011|\b401\b|\b403\b",
    re.I,
)


# ====================== 日志与边框 ======================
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


def mask_id(value):
    value = str(value or "")
    return value if len(value) <= 6 else f"{value[:3]}****{value[-3:]}"


def brief(value, limit=120):
    text = str(value or "").replace("\n", " ")
    return text[: limit - 1] + "…" if len(text) > limit else text


def pick_ua():
    return random.choice(UA_POOL)


# ====================== 解析与缓存 ======================
def parse_entry(raw):
    """解析 地址@标识[#备注]，返回 (server, ref, note)，server 不带协议"""
    value = str(raw or "").strip()
    note = ""
    hash_pos = value.rfind("#")
    at_pos = value.rfind("@")
    if hash_pos > at_pos:
        value = value[:hash_pos].strip()
        note = str(raw)[hash_pos + 1:].strip()
    if at_pos <= 0:
        return "", "", note
    server = value[:at_pos].strip()
    ref = value[at_pos + 1:].strip()
    server = re.sub(r"^https?://", "", server, flags=re.I).rstrip("/")
    return server, ref, note


def cache_key(server, ref):
    return f"{server}|{ref}"


def read_token_cache():
    try:
        if not os.path.exists(TOKEN_CACHE_FILE):
            return {}
        with open(TOKEN_CACHE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def write_token_cache(cache):
    try:
        os.makedirs(os.path.dirname(TOKEN_CACHE_FILE), exist_ok=True)
        with open(TOKEN_CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False, indent=2)
    except Exception as exc:
        log(f"   ⚠️ [缓存] 写入失败（不影响执行）：{exc}")


def read_cache_entry(ck, ref, raw):
    cache = read_token_cache()
    if (cache.get(ck) or {}).get("sessionId"):
        return cache[ck]
    # 兼容旧版仅按标识存的缓存：读到即迁移
    for key in (ref, raw):
        entry = cache.get(key) or {}
        if entry.get("sessionId"):
            cache[ck] = entry
            for old_key in (ref, raw):
                cache.pop(old_key, None)
            write_token_cache(cache)
            log("   🗂️ [缓存] 已将旧缓存键迁移为「地址|标识」")
            return entry
    return {}


def save_cache_entry(ck, cookie):
    cache = read_token_cache()
    cache[ck] = {**cookie, "updatedAt": now_text()}
    write_token_cache(cache)


def drop_cache_entry(ck):
    cache = read_token_cache()
    if ck in cache:
        cache.pop(ck, None)
        write_token_cache(cache)


# ====================== 取码 / 登录 ======================
def get_wx_code(server_entry):
    server, ref, _ = parse_entry(server_entry)
    if not server or not ref:
        log("   ❌ [配置] YYB_SERVER 格式应为 地址@微信账号标识[#备注]")
        return None
    try:
        resp = requests.post(
            f"http://{server}/wxapp/getCode",
            json={"ref": ref, "app_id": APP_ID},
            timeout=20, proxies={"http": None, "https": None},
        )
        data = resp.json()
        try:
            code_num = int(str(data.get("code")))
        except (TypeError, ValueError):
            code_num = -1
        payload = data.get("data") or {}
        result = payload.get("result")
        if isinstance(result, str):
            try:
                result = json.loads(result)
            except Exception:
                result = {}
        code = (result or {}).get("code")
        if code_num == 0 and code:
            log("   ✅ [取码] 取码成功")
            return str(code)
        log(f"   ❌ [取码] 取码失败：{brief(data)}")
        return None
    except Exception as exc:
        log(f"   ❌ [取码] 取码异常：{exc}")
        log(f"   💡 [提示] 请检查 YYB 服务地址 http://{server} 是否在线、{ref} 是否已登录")
        return None


def login_by_code(code):
    url = BASE_URL + "/vgdt_app_api/v1/vgdt-fea-app-member/front_api/wechat_auths/code/mini_program"
    headers = {
        **COMMON_HEADERS,
        "user-agent": pick_ua(),
        "unique": UNIQUE,
        "Device-Name": "666888",
        "traceId": str(int(time.time() * 1000000)),
    }
    try:
        log("   🔐 [登录] 正在用微信 code 换取 sessionId...")
        resp = requests.post(url, headers=headers, json={"code": code},
                             timeout=20, proxies={"http": None, "https": None})
        res = resp.json()
        if res.get("state_code") != 200:
            log(f"   ❌ [登录] 登录失败：{brief(res, 150)}")
            return None
        data = res.get("data") or {}
        session = data.get("user_session")
        openid = data.get("open_id")
        if not session or not openid:
            log("   ❌ [登录] 登录响应缺少 sessionId / openId")
            return None
        log(f"   ✅ [登录] 登录成功：{mask_id(openid)}")
        return {"sessionId": session, "oleWxOpenId": openid}
    except Exception as exc:
        log(f"   ❌ [登录] 登录异常：{exc}")
        return None


# ====================== 业务接口 ======================
def build_headers(cookie):
    return {
        **COMMON_HEADERS,
        "user-agent": pick_ua(),
        "unique": UNIQUE,
        "Device-Name": "666888",
        "sessionId": cookie.get("sessionId", ""),
        "oleWxOpenId": cookie.get("oleWxOpenId", ""),
        "traceId": str(int(time.time() * 1000000)),
    }


def get_shop_code(cookie):
    """调用门店接口自动获取 shop_code"""
    url = BASE_URL + "/vgdt_app_api/v1/vgdt-fea-app-entershop/front_api/enter_shops/shop"
    payload = {
        "location": LOCATION,
        "address_longitude": "",
        "location_name": "",
        "province": "",
        "city": "",
        "district": "",
        "address": "",
        "house_number": "",
        "receive_mobile": "",
        "receive_name": "",
        "region_name": "",
        "region_id": "",
        "select": False,
    }
    try:
        resp = requests.post(url, headers=build_headers(cookie), json=payload,
                             timeout=20, proxies={"http": None, "https": None})
        res = resp.json()
        if res.get("state_code") == 200:
            shop_code = (res.get("data") or {}).get("shop_code")
            if shop_code:
                log(f"   🏬 [门店] 匹配门店编码：{shop_code}")
                return str(shop_code)
        log(f"   ⚠️ [门店] 获取门店编码失败：{res.get('message') or brief(res, 100)}")
    except Exception as exc:
        log(f"   ⚠️ [门店] 获取门店编码异常：{exc}")
    return None


def check_sign(cookie):
    """只读查询签到状态：data.sign_of_day == 'Y' 表示今日已签到"""
    url = BASE_URL + "/vgdt_app_api/v1/vgdt-fea-app-member/front_api/member_sign"
    try:
        resp = requests.get(url, headers=build_headers(cookie),
                            timeout=20, proxies={"http": None, "https": None})
        return resp.json()
    except Exception as exc:
        return {"state_code": -1, "message": f"请求异常：{exc}"}


def probe_session(cookie):
    """开跑前只读校验：签到状态接口可用即视为登录态有效"""
    res = check_sign(cookie)
    if not isinstance(res, dict):
        return {"ok": False, "auth": False, "points": None, "msg": "返回非 JSON"}
    if res.get("state_code") == 200 and res.get("data"):
        return {"ok": True, "auth": False, "points": res["data"].get("total_integral"), "msg": ""}
    msg = str(res.get("message") or res.get("msg") or brief(res, 100))
    return {"ok": False, "auth": bool(AUTH_PATTERN.search(msg)) or res.get("state_code") != 200,
            "points": None, "msg": msg}


def do_sign(cookie):
    url = BASE_URL + "/vgdt_app_api/v1/vgdt-fea-app-member/front_api/member_sign"
    try:
        resp = requests.post(
            url, headers=build_headers(cookie),
            json={"enter_shop_code": cookie.get("shop_code", "")},
            timeout=20, proxies={"http": None, "https": None},
        )
        return resp.json()
    except Exception as exc:
        return {"state_code": -1, "message": str(exc)}


def _deep_points(data):
    """在签到响应里找本次奖励积分字段（不含累计余额 total_integral），找不到返回 None"""
    queue = [data]
    keys = ("integral", "reward_integral", "integralCount", "points", "rewardPoints")
    while queue:
        item = queue.pop(0)
        if isinstance(item, dict):
            for k in keys:
                v = item.get(k)
                if v not in (None, "", 0, -1, "-1"):
                    return v
            queue.extend(item.values())
        elif isinstance(item, list):
            queue.extend(item)
    return None


# ====================== 单账号 ======================
def run_account(idx, total, server_entry):
    server, ref, note = parse_entry(server_entry)
    title = f"标识 {ref}" + (f"（{note}）" if note else "")
    account_frame(idx, total, title or "标识 未解析", f"{server}@{ref}" if ref else server_entry)

    result = {
        "index": idx,
        "source": f"{server}@{ref}" if ref else server_entry,
        "name": note or ref or f"账号{idx}",
        "success": False,
        "loginSource": "",
        "member": "-",
        "shop": "-",
        "signMsg": "-",
        "points": "未知",
        "error": "",
    }

    if not server or not ref:
        result["error"] = "YYB_SERVER 格式错误（应为 地址@微信账号标识）"
        log(f"   ❌ [配置] {result['error']}")
        return result

    ck = cache_key(server, ref)
    cookie = {}

    for attempt in range(2):
        # ---------- ① 复用缓存 ----------
        if attempt == 0 and not cookie:
            entry = read_cache_entry(ck, ref, server_entry)
            if entry.get("sessionId"):
                cookie = {
                    "sessionId": entry["sessionId"],
                    "oleWxOpenId": entry.get("oleWxOpenId", ""),
                    "shop_code": entry.get("shop_code", ""),
                }
                result["loginSource"] = "缓存"
                result["member"] = mask_id(cookie["oleWxOpenId"])
                result["shop"] = cookie["shop_code"] or "-"
                log(f"   💾 [缓存] 复用已保存 sessionId {cookie['sessionId'][:8]}***")
                log("   🔐 [登录态] 缓存复用")

        # ---------- ② 开跑前只读校验（签到状态，不触发签到） ----------
        if cookie.get("sessionId"):
            info = probe_session(cookie)
            if info["ok"]:
                if info["points"] is not None:
                    result["points"] = str(info["points"])
                log(f"   ✅ [校验] 登录态有效（{result['loginSource']}） ｜ 积分 {result['points']}")
            else:
                log(f"   ⚠️ [校验] 只读接口未通过：{info.get('msg') or '未知'}")
                if info.get("auth") and attempt == 0:
                    log("   🔄 [重试] 会员凭证失效，清理缓存后重新登录")
                    drop_cache_entry(ck)
                    cookie = {}
                    continue

        # ---------- ③ 没有缓存/失效 → 取码登录 ----------
        if not cookie.get("sessionId"):
            code = get_wx_code(server_entry)
            if not code:
                result["error"] = "取码失败（检查 YYB 服务地址与账号标识）"
                log("   ❌ [登录] 取码失败，跳过该账号")
                return result
            login = login_by_code(code)
            if not login:
                result["error"] = "登录失败（mini_program 未返回 sessionId，见上方日志）"
                log("   ❌ [登录] 登录失败，跳过该账号")
                return result
            cookie = {**login, "shop_code": ""}
            shop_code = get_shop_code(cookie)
            if not shop_code:
                result["error"] = "门店编码获取失败，无法签到"
                log("   ❌ [门店] 未匹配到门店，跳过该账号")
                return result
            cookie["shop_code"] = shop_code
            save_cache_entry(ck, cookie)
            result["loginSource"] = "重新登录" if attempt == 1 else "新登录"
            result["member"] = mask_id(cookie["oleWxOpenId"])
            result["shop"] = shop_code
            log(f"   🔐 [登录态] {result['loginSource']}")
            info = probe_session(cookie)
            if info["ok"] and info["points"] is not None:
                result["points"] = str(info["points"])

        # ---------- ④ 查询签到状态 ----------
        status = check_sign(cookie)
        if status.get("state_code") != 200 or not status.get("data"):
            msg = str(status.get("message") or status.get("msg") or "账号状态异常")
            result["error"] = msg
            if AUTH_PATTERN.search(msg) and attempt == 0:
                log("   🔄 [重试] 登录态失效，清理缓存重登后重跑一次")
                drop_cache_entry(ck)
                cookie = {}
                continue
            log(f"   ❌ [签到] {msg}")
            return result

        data = status["data"]
        if data.get("sign_of_day") == "Y":
            result["signMsg"] = "今日已签到"
            result["success"] = True
            if data.get("total_integral") is not None:
                result["points"] = str(data["total_integral"])
            log(f"   ✅ [签到] 今日已签到　💰 积分 {result['points']}")
            log("   ✅ [完成] 该账号任务执行完成")
            return result

        # ---------- ⑤ 签到 ----------
        time.sleep(random.uniform(1, 2))
        res = do_sign(cookie)

        # 首次签到失败：刷新门店编码后重试 1 次
        if res.get("state_code") != 200 or "error" in res:
            log("   ♻️ [重试] 首次签到未成功，刷新门店编码后重试")
            new_shop = get_shop_code(cookie)
            if new_shop:
                cookie["shop_code"] = new_shop
                result["shop"] = new_shop
                res = do_sign(cookie)

        if res.get("state_code") == 200:
            result["success"] = True
            points = _deep_points(res)
            after = check_sign(cookie)
            if after.get("state_code") == 200 and after.get("data"):
                total = after["data"].get("total_integral")
                if total is not None:
                    result["points"] = str(total)
            if points is not None:
                result["signMsg"] = f"签到成功 +{points}积分"
            else:
                result["signMsg"] = "签到成功"
            save_cache_entry(ck, cookie)
            log(f"   ✅ [签到] {result['signMsg']}　💰 积分 {result['points']}")
            log("   ✅ [完成] 该账号任务执行完成")
            return result

        msg = str(res.get("message") or res.get("msg") or brief(res, 100))
        result["error"] = msg
        if AUTH_PATTERN.search(msg) and attempt == 0:
            log("   🔄 [重试] 登录态失效，清理缓存重登后重跑一次")
            drop_cache_entry(ck)
            cookie = {}
            continue
        log(f"   ❌ [签到] {msg}")
        log("   ⚠️ [完成] 签到未成功")
        return result

    result["error"] = result["error"] or "重试后仍未完成（详见上方日志）"
    return result


# ====================== 通知 ======================
def build_notify(results):
    lines = [f"### {APP_NAME} 每日签到"]
    for r in results:
        flag = "✅" if r["success"] else "❌"
        lines.append("")
        lines.append(f"#### {flag} 账号 {r['index']} · {r['source']}")
        if r["loginSource"]:
            lines.append(f"- 登录态：{r['loginSource']}")
            lines.append(f"- 会员：{r['member']}")
            if r["shop"] != "-":
                lines.append(f"- 门店：{r['shop']}")
            lines.append(f"- 签到：{r['signMsg'] or '无结果'}")
            lines.append(f"- 积分：{r['points']}")
        if not r["success"]:
            lines.append(f"- 失败原因：{r['error'] or '未知'}")
    return "\n".join(lines)


def send_qinglong_notify(title, content):
    if not NOTIFY_ENABLED:
        log("   ℹ️ [通知] OLE_NOTIFY=0，已关闭通知")
        return False
    for candidate in (
        "/ql/data/scripts/notify.py",
        "/ql/scripts/notify.py",
        "/ql/data/notify.py",
        os.path.join(BASE_DIR, "notify.py"),
    ):
        if not os.path.exists(candidate):
            continue
        try:
            spec = importlib.util.spec_from_file_location("ole_ql_notify", candidate)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            sender = getattr(module, "send", None) or getattr(module, "sendNotify", None)
            if callable(sender):
                sender(title, content)
                log("   📨 [通知] 已通过青龙 notify.py 推送")
                return True
        except Exception as exc:
            log(f"   ⚠️ [通知] 加载 {candidate} 失败：{exc}")
    return False


def send_pushplus(title, content):
    if not NOTIFY_ENABLED:
        return
    if not PLUSPLUS_TOKEN:
        log("   ℹ️ [推送] 未配置 PLUSPLUS_TOKEN，跳过 PushPlus")
        return
    try:
        requests.post("https://www.pushplus.plus/send", json={
            "token": PLUSPLUS_TOKEN, "title": title, "content": content, "template": "txt",
        }, timeout=10, proxies={"http": None, "https": None})
        log("   📨 [推送] PushPlus 推送成功")
    except Exception as exc:
        log(f"   ⚠️ [推送] PushPlus 推送失败：{exc}")


# ====================== 主入口 ======================
def main():
    servers = [line.strip() for line in os.getenv("YYB_SERVER", "").splitlines() if line.strip()]

    box_top(f"🛒 {APP_NAME} 自动签到")
    if not servers:
        box_line("⚠️ 状态", "未配置 YYB_SERVER")
        box_bottom()
        log("格式：YYB Go 地址@微信账号标识，多账号每行一条，可带 #备注")
        return []
    box_line("🕒 启动时间", now_text())
    box_line("🔢 账号数量", f"{len(servers)} 个")
    box_line("💾 缓存", "token_caches/ole_token_cache.json")
    box_bottom()

    results = []
    for idx, entry in enumerate(servers, 1):
        try:
            results.append(run_account(idx, len(servers), entry))
        except Exception as exc:
            server, ref, note = parse_entry(entry)
            log(f"   ❌ [异常] 该账号执行异常：{exc}")
            results.append({
                "index": idx,
                "source": f"{server}@{ref}" if ref else entry,
                "name": note or ref or f"账号{idx}",
                "success": False,
                "loginSource": "",
                "member": "-",
                "shop": "-",
                "signMsg": "-",
                "points": "未知",
                "error": f"执行异常：{exc}",
            })
        hr()
        if idx < len(servers):
            log("   ⏳ 等待2秒后执行下一个账号...")
            time.sleep(2)

    print()
    for r in results:
        icon = "✅" if r["success"] else "❌"
        title = f"【账号 {r['index']} · {r['source']}】"
        if r["name"] and r["name"] != r["source"]:
            title = f"【账号 {r['index']} · {r['source']}（{r['name']}）】"
        log(f"{icon} {title}")
        if r["loginSource"]:
            log(f"   🔐 [登录态] {r['loginSource']}")
            log(f"   🆔 [会员] {r['member']}")
            if r["shop"] != "-":
                log(f"   🏬 [门店] {r['shop']}")
            log(f"   📅 [签到] {r['signMsg'] or '-'}")
            log(f"   💰 [积分] {r['points']}")
        if not r["success"]:
            log(f"   ⚠️ [失败] {r['error'] or '未知原因'}")

    def _num(value):
        try:
            return int(float(str(value)))
        except (TypeError, ValueError):
            return None

    ok_count = sum(1 for r in results if r["success"])
    fail_count = len(results) - ok_count
    signed_new = sum(1 for r in results if r["success"] and "已签到" not in r["signMsg"])
    already = sum(1 for r in results if "已签到" in r["signMsg"])
    point_vals = [_num(r["points"]) for r in results]
    point_total = sum(v for v in point_vals if v is not None)
    point_n = sum(1 for v in point_vals if v is not None)

    cache_count = sum(1 for r in results if r["loginSource"] == "缓存")
    relogin_count = sum(1 for r in results if r["loginSource"] in ("重新登录", "新登录"))
    login_fail = sum(1 for r in results if not r["loginSource"])

    # ---------- 本次数据统计（放在执行汇总之前） ----------
    box_top("📈 本次数据统计")
    box_line("✅ 本次新签到", f"{signed_new} 个")
    box_line("⏭️ 今日已签到", f"{already} 个")
    box_line("💰 积分合计", f"{point_total}（{point_n} 个账号）" if point_n else "接口未返回")
    box_bottom()
    for r in results:
        log(f"   💰 账号 {r['index']} · {r['name']}")
        log(f"      签到：{r['signMsg'] or '未完成'}　💰 积分：{r['points']}")

    box_top(f"🏁 {APP_NAME} 执行汇总")
    box_line("📊 执行结果", f"成功 {ok_count} / 失败 {fail_count} / 共 {len(results)}")
    box_line("🔐 登录态", f"缓存 {cache_count} · 重登 {relogin_count} · 异常 {login_fail}")
    box_line("💰 积分合计", f"{point_total}" if point_n else "接口未返回")
    box_line("🕒 结束时间", now_text())
    box_bottom()

    content = build_notify(results)
    send_qinglong_notify(f"{APP_NAME}每日签到", content)
    send_pushplus(f"{APP_NAME}每日签到", content)
    return results


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"❌ 程序异常: {e}")
