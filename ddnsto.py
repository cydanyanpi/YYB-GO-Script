#!/usr/bin/python3
# -- coding: utf-8 --
# -------------------------------
# @Author : github@wd210010 https://github.com/wd210010/just_for_happy
# @Time : 2023/2/27 13:23
# 修正 : 2026-12-11 —— 依据真实抓包(HAR)校正接口 + 支持多路由器续费
# cron "30 9 */6 * *" script-path=xxx.py,tag=匹配cron用（每6天运行一次）
# const $ = new Env('ddnsto七天续费');
# -------------------------------

import os
import re
import json
import time
import uuid
import random
import requests
from datetime import datetime, timedelta

# ==================== 配置参数 ====================
# 登录 https://web.ddnsto.com/app/#/devices 抓包获取完整 cookie
# 必需项：ksuser=xxx; csrftoken=xxx; sessionid=xxx（GA 统计类 cookie 可不要）
ddns_cookie = os.getenv("ddns_cookie", "").strip()
# 路由器 ID：来自 PATCH /api/user/routers/*****/ 路径里的数字
# 多个路由器用英文逗号分隔，例如：ddns_userid=835115,847911
ddns_userid = os.getenv("ddns_userid", "").strip()
# 推送加 token（可选）
plustoken = os.getenv("plustoken", "").strip()

# 【接口修正 1】官网已从 www.ddnsto.com 迁移到 web.ddnsto.com
# 若以后接口域名再次变化，只需改这里（或设置环境变量 ddns_host）
DDNS_HOST = os.getenv("ddns_host", "web.ddnsto.com").strip()
BASE_URL = f"https://{DDNS_HOST}/api/user"
# ==================================================

TIMEOUT = 20
# 多个路由器之间的请求间隔（秒），随机 50-60 秒，模拟人工操作、避免风控
INTERVAL_MIN = 50
INTERVAL_MAX = 60


def push(contents):
    """推送加（HTTPS），未配置 token 时跳过"""
    if not plustoken:
        print("[推送] 未配置 plustoken，跳过推送")
        return
    payload = {
        "token": plustoken,
        "title": "DDNS",
        "content": str(contents).replace("\n", "<br>"),
        "template": "json",
    }
    try:
        # 【修正】原脚本用 http 明文传输 token，改为 https
        resp = requests.post(
            "https://www.pushplus.plus/send", json=payload, timeout=TIMEOUT
        ).json()
        print("[推送] push+推送成功" if resp.get("code") == 200 else f"[推送] push+推送失败: {resp}")
    except Exception as e:
        print(f"[推送] push+推送异常: {e}")


def utc_to_beijing(utc_str):
    """UTC 时间字符串转北京时间，兼容带/不带小数秒的 ISO8601 格式"""
    for fmt in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ"):
        try:
            bjs = datetime.strptime(utc_str, fmt) + timedelta(hours=8)
            return bjs.strftime("%Y-%m-%d %H:%M:%S")
        except (ValueError, TypeError):
            continue
    return str(utc_str)  # 解析不了就原样返回，避免整个脚本崩溃


def parse_userids(raw):
    """解析路由器 ID：支持英文/中文逗号、分号、空格、换行分隔，去重保序"""
    parts = [x.strip() for x in re.split(r"[,，;；\s]+", raw) if x.strip()]
    seen, out = set(), []
    for p in parts:
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out


def build_headers(csrftoken):
    return {
        "accept": "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9",
        "cookie": ddns_cookie,
        # 【接口修正 2】referer 同步改为新域名，否则可能被 CSRF 校验拒绝
        "referer": f"https://{DDNS_HOST}/app/",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        # 【抓包校正】x-csrftoken 与 cookie 里的 csrftoken 值一致
        "x-csrftoken": csrftoken,
        # 【抓包校正】前端用 JSON 提交，必须带 content-type: application/json
        "content-type": "application/json",
    }


def api(method, url, headers, **kwargs):
    """统一请求：带超时、检查 HTTP 状态、解析 JSON"""
    r = requests.request(method, url, headers=headers, timeout=TIMEOUT, **kwargs)
    try:
        data = r.json()
    except ValueError:
        raise RuntimeError(f"接口返回非 JSON (HTTP {r.status_code}): {r.text[:300]}")
    if r.status_code >= 400:
        raise RuntimeError(f"接口 HTTP {r.status_code}: {data}")
    return data


def renew_one(router_id, headers):
    """给单个路由器续费，返回 (是否成功, 详情文本)"""
    # 1. 下单 7 天免费套餐（每个路由器都要单独下单）
    suuid = uuid.uuid4().hex
    order = api(
        "POST",
        f"{BASE_URL}/product/orders/",
        headers,
        json={"product_id": 2, "uuid_from_client": suuid},
    )
    err = order.get("application-error")
    if err:
        return False, f"路由器 {router_id}：{err}"
    order_id = order.get("id")
    if not order_id:
        return False, f"路由器 {router_id}：下单未返回订单号，响应: {order}"

    # 2. 提交订单（GET 订单详情）
    api("GET", f"{BASE_URL}/product/orders/{order_id}/", headers)

    # 3. 应用套餐到路由器（JSON 请求体；新版已无 server 字段）
    result = api(
        "PATCH",
        f"{BASE_URL}/routers/{router_id}/",
        headers,
        json={"plan_ids_to_add": [order_id]},
    )
    if result.get("uid"):
        name = result.get("name") or "未命名设备"
        uid = result.get("uid") or "未知"
        plan = result.get("active_plan") or {}
        expired = plan.get("product_expired_at")
        expired_str = utc_to_beijing(expired) if expired else "未知"
        detail = (f"设备名称：{name}\n"
                  f"设备UID：{uid}\n"
                  f"订单号：{order_id}\n"
                  f"到期时间：{expired_str}")
        return True, detail
    return False, f"路由器 {router_id}：应用套餐失败，响应: {result}"


def main():
    if not ddns_cookie or not ddns_userid:
        msg = "缺少环境变量 ddns_cookie 或 ddns_userid，请检查青龙面板配置"
        print(msg)
        push(msg)
        return

    m = re.search(r"csrftoken=([^;]+)", ddns_cookie)
    if not m:
        msg = "从 cookie 中未提取到 csrftoken，请重新抓包并更新 ddns_cookie"
        print(msg)
        push(msg)
        return
    headers = build_headers(m.group(1).strip())

    router_ids = parse_userids(ddns_userid)
    print(f"[配置] 共 {len(router_ids)} 个路由器待续费: {', '.join(router_ids)}")

    summary, ok_count, limited = [], 0, False
    total = len(router_ids)
    for idx, rid in enumerate(router_ids):
        if limited:
            summary.append(("跳过", f"路由器 {rid}：免费套餐次数已达上限，未尝试"))
            continue
        print(f"\n===== [{idx + 1}/{total}] 路由器 ID {rid} =====")
        try:
            ok, detail = renew_one(rid, headers)
            print(("[成功] " if ok else "[失败] ") + detail)
            summary.append(("成功" if ok else "失败", detail))
            if ok:
                ok_count += 1
            elif "超出本周" in detail:
                # 每周次数用完，后续路由器不必再试
                limited = True
        except Exception as e:
            detail = f"路由器 {rid} 异常: {e}"
            print("[失败] " + detail)
            summary.append(("失败", detail))
        if idx < total - 1:
            delay = random.uniform(INTERVAL_MIN, INTERVAL_MAX)
            print(f"[等待] 下一台路由器前休眠 {delay:.1f} 秒...")
            time.sleep(delay)

    lines = [f"ddnsto 续费汇总：成功 {ok_count}/{total}"]
    for status, detail in summary:
        lines.append(f"\n[{status}] {detail}")
    msg = "\n".join(lines)
    print("\n" + "=" * 40 + "\n" + msg)
    push(msg)


if __name__ == "__main__":
    main()
