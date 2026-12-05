// 联通话费券抢兑（Surge cron 脚本）
// 目标：年终大促每天 10:00 场次，50 元 → 10 元 → 2 元顺序抢，抢到一张即停。
// 凭据：读取联通 Cookie 获取模块（dompling 脚本）存在 Surge 本地的 YaYa_10010，
//      不含任何账号密码，Cookie 只留在手机本地。
// 接口复刻自 chinaUnicom.py v1.0.5 的 sign_grabCoupon / sign_grab_execute：
//   奖品列表 GET https://act.10010.com/SigninApp/new_convert/prizeList
//   抢兑 POST https://act.10010.com/SigninApp/convert/prizeConvert
//   查结果 POST https://act.10010.com/SigninApp/convert/prizeConvertResult
// 未实测：Cookie 对 act.10010.com 是否直接生效、查结果接口是 POST 还是 GET，
// 以 10:00 首跑的通知结果为准，失败按通知里的服务端原话再修。

const GRAB_URL = 'https://act.10010.com/SigninApp/convert/prizeConvert';
const CHECK_URL = 'https://act.10010.com/SigninApp/convert/prizeConvertResult';
const LIST_URL = 'https://act.10010.com/SigninApp/new_convert/prizeList';
const AMOUNTS = ['10'];
const MAX_ROUNDS = 5;
const RETRY_DELAY_MS = 300;
const DEADLINE_MS = 55000;

const COMMON_HEADERS = {
  'Origin': 'https://img.client.10010.com',
  'Referer': 'https://img.client.10010.com/',
  'X-Requested-With': 'com.sinovatech.unicom.ui',
  'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  'Accept': 'application/json'
};

function notify(title, subtitle, body) {
  try { $notification.post(title, subtitle, body); } catch (e) {}
}

function readCookie() {
  try {
    const raw = $persistentStore.read('YaYa_10010');
    if (!raw) return '';
    const obj = JSON.parse(raw);
    return obj.cookie || '';
  } catch (e) {
    return '';
  }
}

function httpGet(url, headers) {
  return new Promise((resolve) => {
    $httpClient.get({ url: url, headers: headers }, (err, resp, body) => {
      if (err) { resolve({ ok: false, error: String(err) }); return; }
      resolve({ ok: true, status: resp.status, body: body });
    });
  });
}

function httpPostForm(url, headers, formObj) {
  const body = Object.keys(formObj).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(formObj[k])).join('&');
  const h = Object.assign({}, headers, { 'Content-Type': 'application/x-www-form-urlencoded' });
  return new Promise((resolve) => {
    $httpClient.post({ url: url, headers: h, body: body }, (err, resp, respBody) => {
      if (err) { resolve({ ok: false, error: String(err) }); return; }
      resolve({ ok: true, status: resp.status, body: respBody });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJson(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

// 从奖品列表里按面额顺序挑候选：优先 time 含 10:00 的场次
function pickCandidates(listJson) {
  const out = {};
  try {
    const details = (((listJson || {}).data || {}).datails) || {};
    const tabs = details.tabItems || [];
    const scored = [];
    tabs.forEach((tab, tabIndex) => {
      const timeStr = tab.time || '';
      const prefer = (timeStr.indexOf('10:00') !== -1 || timeStr.indexOf('10点') !== -1) ? 0 : 1;
      (tab.timeLimitQuanListData || []).forEach((item) => {
        const name = item.product_name || '';
        AMOUNTS.forEach((amt) => {
          if (name.indexOf(amt) !== -1 && (name.indexOf('元') !== -1 || name.indexOf('话费') !== -1)) {
            scored.push({ amount: amt, prefer: prefer, tabIndex: tabIndex, id: item.product_id, typeCode: item.type_code || '0', name: name });
          }
        });
      });
    });
    scored.sort((a, b) => (a.prefer - b.prefer) || (a.tabIndex - b.tabIndex) || (AMOUNTS.indexOf(a.amount) - AMOUNTS.indexOf(b.amount)));
    AMOUNTS.forEach((amt) => {
      const hit = scored.find((s) => s.amount === amt);
      if (hit) out[amt] = hit;
    });
  } catch (e) {}
  return AMOUNTS.map((amt) => out[amt]).filter(Boolean);
}

async function tryGrab(cookie, cand, deadline) {
  const headers = Object.assign({}, COMMON_HEADERS, { 'Cookie': cookie });
  let lastMsg = '';
  for (let i = 1; i <= MAX_ROUNDS; i++) {
    if (Date.now() > deadline) break;
    const res = await httpPostForm(GRAB_URL, headers, { 'product_id': cand.id, 'typeCode': cand.typeCode });
    if (!res.ok) { lastMsg = '网络错误: ' + res.error; await sleep(RETRY_DELAY_MS); continue; }
    const result = parseJson(res.body);
    if (!result) { lastMsg = '抢兑返回非 JSON: ' + String(res.body).slice(0, 120); await sleep(RETRY_DELAY_MS); continue; }
    const uuid = ((result.data || {}).uuid) || '';
    if (result.status === '0000' && uuid) {
      const check = await httpPostForm(CHECK_URL, headers, { 'uuid': uuid });
      if (check.ok) {
        const finalRes = parseJson(check.body);
        if (finalRes) {
          if (finalRes.status === '0000') return { success: true, msg: cand.name };
          const errCode = ((finalRes.data || {}).errorCode) || '';
          lastMsg = '查结果 status=' + finalRes.status + (errCode ? ' 错误码=' + errCode : '') + ' 提示=' + (finalRes.msg || finalRes.message || '');
        } else {
          lastMsg = '查结果返回非 JSON: ' + String(check.body).slice(0, 120);
        }
      } else {
        lastMsg = '查结果网络错误: ' + check.error;
      }
    } else {
      lastMsg = '提交返回: ' + (result.msg || result.message || JSON.stringify(result).slice(0, 120));
    }
    await sleep(RETRY_DELAY_MS);
  }
  return { success: false, msg: lastMsg };
}

async function main() {
  // 活动仅 2026-12-05 一天：不是今天就静默退出，避免之后每天 10 点空跑弹通知
  const today = new Date();
  if (today.getFullYear() !== 2026 || today.getMonth() !== 11 || today.getDate() !== 5) { $done(); return; }
  const startedAt = Date.now();
  const deadline = startedAt + DEADLINE_MS;
  const cookie = readCookie();
  if (!cookie || cookie.indexOf('JSESSIONID') === -1) {
    notify('联通抢话费券', '未抓到 Cookie', '先装联通 Cookie 获取模块，打开联通 App 点流量查询，看到“cookie 写入成功”后再跑。');
    $done();
    return;
  }
  const headers = Object.assign({}, COMMON_HEADERS, { 'Cookie': cookie });
  let listRes = await httpGet(LIST_URL, headers);
  let listJson = listRes.ok ? parseJson(listRes.body) : null;
  if (!listJson || listJson.status !== '0000') {
    // 列表接口可能是 POST，GET 不通时改 POST 再试一次
    const postRes = await httpPostForm(LIST_URL, headers, {});
    if (postRes.ok) { listRes = postRes; listJson = parseJson(postRes.body); }
  }
  if (!listRes.ok) {
    notify('联通抢话费券', '奖品列表拉取失败', '网络错误: ' + listRes.error);
    $done();
    return;
  }
  if (!listJson || listJson.status !== '0000') {
    notify('联通抢话费券', '奖品列表返回异常', String(listRes.body).slice(0, 200));
    $done();
    return;
  }
  const candidates = pickCandidates(listJson);
  if (!candidates.length) {
    notify('联通抢话费券', '没找到目标奖品', '列表里没有 50/10/2 元话费券，可能是场次未开或活动已结束。');
    $done();
    return;
  }
  for (const cand of candidates) {
    const r = await tryGrab(cookie, cand, deadline);
    if (r.success) {
      notify('联通抢话费券', '抢到了', r.msg);
      $done();
      return;
    }
    var lastFail = cand.name + ': ' + r.msg;
    if (Date.now() > deadline) break;
  }
  notify('联通抢话费券', '没抢到', lastFail || '全部尝试失败');
  $done();
}

main();
