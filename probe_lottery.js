/**
 * 海信爱家 jfsc 抽奖接口探测脚本（只读探针）
 *
 * 用法：放到 hxaj.js 同一目录，在青龙里执行 `node probe_lottery.js`
 * 原理：复用 hxaj.js 内嵌的签名模块与请求函数，读取 hsaj_cache.json 的缓存凭据，
 *       对候选的「网关入口 x 业务路径」组合逐个发起 detail（查详情）请求。
 *
 * 安全说明：
 *   - 只探测 detail 类查询接口，不调用 draw（抽奖动作），不会消耗抽奖次数。
 *   - 请求量约 12 次，间隔 400ms；如担心风控可自行调大间隔。
 *   - 不修改任何缓存与环境变量。
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const HERE = __dirname;
const MAIN = path.join(HERE, 'hxaj.js');

let source = fs.readFileSync(MAIN, 'utf8');
// 去掉主脚本末尾的自动执行入口，仅加载其函数与常量
source = source.replace(/main\(\)\.catch[\s\S]*$/, '');
source += [
  '',
  'module.exports.__probeApi = {',
  '  loadCache, refreshTokenIfPossible, getLotteryActivityList, getSceneParamByCode,',
  '  postSignedJson, aesCbcEncryptBase64, aesCbcDecryptBase64, nextSeq, safeJsonPreview,',
  '  HOSTS, API, CONSTS, CACHE_FILE,',
  '};',
  '',
].join('\n');

const ctx = {
  require,
  module: { exports: {} },
  exports: {},
  process,
  console,
  __dirname: HERE,
  __filename: MAIN,
  fetch,
  setTimeout,
  clearTimeout,
  Buffer,
  URL,
  URLSearchParams,
  AbortController,
  crypto: require('crypto'),
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(source, ctx, { filename: MAIN });
const api = ctx.module.exports.__probeApi;
if (!api) {
  console.error('加载 hxaj.js 失败，无法获取签名模块');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probeJfsacc(acc, gateway, bizUrl, paramObj) {
  const body = {
    accessToken: acc.token,
    messageId: `h5-mini-request${Date.now()}-${api.nextSeq()}`,
    sourceType: api.CONSTS.SOURCE_TYPE_MINIPROGRAM,
    method: 'POST',
    param: api.aesCbcEncryptBase64(
      JSON.stringify(paramObj || {}),
      api.CONSTS.LOTTERY_AES_KEY,
      api.CONSTS.LOTTERY_AES_IV,
    ),
    url: String(bizUrl || ''),
  };
  return api.postSignedJson(`${api.HOSTS.SERVICE}${gateway}`, body);
}

function fmtRes(data) {
  if (!data || typeof data !== 'object') return String(data);
  const parts = [
    `resultCode=${data.resultCode ?? '-'}`,
    `errorCode=${data.errorCode ?? '-'}`,
    `errorDesc=${data.errorDesc || data.msg || data.message || '-'}`,
  ];
  if (typeof data.data === 'string' && data.data) {
    try {
      const plain = api.aesCbcDecryptBase64(data.data, api.CONSTS.LOTTERY_AES_KEY, api.CONSTS.LOTTERY_AES_IV);
      parts.push(`data=${plain.slice(0, 180)}`);
    } catch {
      parts.push(`data=${data.data.slice(0, 100)}...`);
    }
  } else if (data.data && typeof data.data === 'object') {
    parts.push(`data=${JSON.stringify(data.data).slice(0, 180)}`);
  }
  return parts.join(' | ');
}

async function main() {
  console.log('===== jfsc 抽奖接口探测（只读，不实际抽奖）=====');

  const cache = api.loadCache();
  const accounts = Object.values(cache.accounts || {}).filter((a) => a && (a.refreshToken || a.token));
  if (!accounts.length) {
    console.log('缓存里没有可用账号，请先正常跑一次 hxaj.js 生成缓存');
    return;
  }
  const seed = accounts[0];
  console.log(`账号: ${seed.remark || '-'}  customerId=${seed.customerId || '-'}`);

  let acc = seed;
  if (seed.refreshToken) {
    const r = await api.refreshTokenIfPossible(seed);
    if (r.refreshed) {
      acc = r.account;
      console.log('token 续期成功');
    } else {
      console.log(`token 续期失败，改用旧 token: ${r.error && r.error.message}`);
    }
  }
  if (!acc.token) {
    console.log('无 token，探测终止');
    return;
  }

  let activities = [];
  try {
    activities = await api.getLotteryActivityList();
  } catch (e) {
    console.log(`活动列表获取失败: ${e.message}`);
    return;
  }
  console.log(`活动数: ${activities.length}`);
  activities.slice(0, 3).forEach((a) =>
    console.log(`  活动: ${a.activityName || a.name || '-'} id=${a.activityId || a.id || '-'}`),
  );
  if (!activities.length) return;
  const activityId = String(activities[0].activityId || activities[0].id || '');

  let rule = {};
  try {
    const hit = await api.getSceneParamByCode('STATIC_AILIFE_POINTS_MALL', {
      accessToken: String(acc.token || ''),
    });
    const params = Array.isArray(hit.params) ? hit.params : [];
    const mini = params.find((x) => x && x.scene && x.scene.id === 'miniapp') || params[0] || {};
    rule = {
      produceRuleCode: String((mini.lotteryNineCells || {}).produceRuleCode || ''),
      exchangeRuleCode: String((mini.lotteryNineCells || {}).exchangeRuleCode || ''),
    };
    console.log(`ruleCodes: produce=${rule.produceRuleCode || '-'} exchange=${rule.exchangeRuleCode || '-'}`);
  } catch (e) {
    console.log(`scene参数获取失败: ${e.message}`);
  }

  const gateways = [
    '/1.0/iot/vip/jfsc/actions',
    '/2.0/iot/vip/jfsc/actions',
    '/3.0/iot/vip/jfsc/actions',
  ];
  const bizPaths = [
    '/jfsc/openapi/activity-manage/outer/lottery/detail',
    '/jfsc/openapi/activity-manage/lottery/detail',
    '/jfsc/openapi/lottery/detail',
    '/jfsc/openapi/activity-manage/outer/lottery/getDetail',
  ];
  const param = { activityId };

  console.log('\n----- 探测矩阵：网关入口 x 业务路径 -----');
  const hits = [];
  for (const gw of gateways) {
    for (const biz of bizPaths) {
      const label = `${gw} | ${biz}`;
      try {
        const res = await probeJfsacc(acc, gw, biz, param);
        const line = fmtRes(res);
        console.log(`[${res?.resultCode ?? '?'}] ${label} -> ${line}`);
        if (Number(res?.resultCode) === 0) hits.push({ gw, biz });
      } catch (e) {
        console.log(`[ERR] ${label} -> ${String(e.message).slice(0, 160)}`);
      }
      await sleep(400);
    }
  }

  console.log('\n----- 结论 -----');
  if (hits.length) {
    hits.forEach((h) => console.log(`[可用] gateway=${h.gw}  biz=${h.biz}`));
  } else {
    console.log('[结论] 所有候选路径均不可用，jfsc 抽奖大概率已整体下线，建议关闭抽奖');
  }
}

main().catch((e) => {
  console.error('探测异常:', e && e.message ? e.message : e);
  process.exit(1);
});
