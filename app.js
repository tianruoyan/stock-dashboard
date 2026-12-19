const FILES = [
  "config/cn-market-calendar.json",
  "config/watchlist.json",
  "data/alert.json",
  "data/intraday.json",
  "data/premarket.json",
  "data/midday.json",
  "data/postmarket.json",
  "data/watchlist-quotes.json",
  "data/evening-sentiment.json",
  "data/topics.json",
  "data/quality-report.json",
  "data/data-trust.json",
  "data/monitoring-coverage.json",
  "data/decision-feed.json",
  "data/theme-shifts.json",
  "data/opportunity-watch.json",
  "data/automation-health.json",
  "data/signal-review.json",
  "config/alert-config.json",
  "data/requirements.json",
  "data/source-health.json",
  "data/section-health.json"
];

let cache = {};
let refreshTimer = null;
let refreshInFlight = null;
let refreshRequested = false;
let liveMarket = null;
let fastBusy = false;

function liveSession() {
  const m = shanghaiClock().minute;
  return isMarketOpenDate() && ((m >= 570 && m < 690) || (m >= 780 && m < 900));
}
function recentLive() {
  const age = Date.now() - parseTimestampMs(liveMarket?.timestamp);
  return liveSession() && age >= 0 && age <= 15000 ? liveMarket : null;
}
function activePlan(item, now) {
  const p = item?.plan;
  if (!p || !Array.isArray(p.core) || p.core.length!==2) return null;
  const at = parseTimestampMs(p.ready_at);
  const clock = shanghaiClock(new Date(now));
  const ready = shanghaiClock(new Date(at));
  if (!at || at>now || ready.date!==clock.date || ready.minute>=570) return null;
  return p;
}

function currentComparison(check, now) {
  return check?.core?.length===2 && parseTimestampMs(check.valid_until)>=now &&
    check.core.every(q=>{
      const t = parseTimestampMs(q.quote_time);
      return t<=now && now-t<=30000 && q.source && q.code && q.name &&
        Number.isFinite(q.change_pct) && q.open>0 && q.price>0;
    });
}

function shortlineCards(live, alerts, now = Date.now()) {
  const valid = (q,ttl) => {
    const ms = parseTimestampMs(q.quote_time);
    return ms && ms <= now && now-ms <= ttl && q.source && q.name &&
      Number.isFinite(q.change_pct) && Number.isFinite(q.price) && q.price>0;
  };
  const cards = (live?.cards||[]).filter(q=>q.level && q.leaders?.length>=2 &&
    q.leaders.every(row=>valid(row, q.scope==="board"?60000:30000))).map(q=>({...q}));
  const used = new Set();
  const key = q => String(q.code||"").slice(-6);
  for (const a of alerts) {
    if (!isAlertFresh(a,now) || !hasUsablePrimaryAlert(a) || a._eventTime>now ||
        a._syntheticOpportunity || a._syntheticRisk) continue;
    const leaders = a.leaders.slice(0,2);
    if (leaders.length<2) continue;
    const conflict = a.quote_audit?.secondary_verification?.state==="mismatch";
    const risk = alertPurpose(a)==="risk";
    const sector = displayAlertSector(a);
    const same = cards.find(c=>c.sector===sector || leaders.every(q=>key(q) && c.leaders.some(v=>key(v)===key(q))));
    if (same) {
      same.conflict ||= conflict;
      if (risk && !same.risk) {
        same.level="pullback";
        same.phase="刚有下跌提醒，先等企稳";
      }
      used.add(a);
      continue;
    }
    const rows = leaders.map(q=>({...q,quote_time:q.quote_time && !/(Z|[+-]\d\d:\d\d)$/.test(q.quote_time)
      ? q.quote_time+"+08:00":q.quote_time,change_pct:q.metric_label==="日内"?q.change_pct:q.day_change_pct}));
    if (!rows.every(q=>valid(q,60000)&&Math.abs(parseTimestampMs(q.quote_time)-a._eventTime)<=60000)) continue;
    const time = new Date(a._eventTime+8*3600000).toISOString().slice(0,19)+"+08:00";
    cards.push({sector,started:time,time,level:risk?"risk":"watch",risk,
      phase:risk?"多股走低":"留意后续走势",conflict,leaders:rows,formal:true});
    used.add(a);
  }
  const book = live?.watch?.items ? live.watch : cached("data/opportunity-watch.json");
  for (const c of cards) {
    c.aligned=false;
    if (c.plan_check?.state==="failed" && !currentComparison(c.plan_check,now)) {
      c.level="watch";
      c.phase="等待核心股最新报价";
    }
  }
  if (book?.current_signal_date===shanghaiClock(new Date(now)).date && parseTimestampMs(book.timestamp)<=now) {
    const plans = (book.items||[]).filter(i=>activePlan(i,now));
    for (const c of cards) {
      const item = plans.find(i=>i.plan.sectors?.includes(c.sector));
      if (!item) continue;
      c.plan = item.plan;
      c.plan_theme = item.theme;
      const check = c.plan_time===item.plan.ready_at ? c.plan_check : item.plan_check;
      if (!currentComparison(check,now)) {
        c.comparison = {label:"等待确认",reason:"等"+c.plan.core.join("和")+"的最新报价。"};
        c.aligned = false;
        continue;
      }
      c.comparison = check;
      c.aligned = check.state==="match" && c.level==="focus" && c.plan_time===item.plan.ready_at;
      if (check.state==="failed") {
        c.level="risk";
        c.phase="核心股跌破开盘价";
      } else if (check.state==="match" && ["risk","late","pullback","pause"].includes(c.level)) {
        c.comparison = {...check,label:"核心股仍守住开盘价"};
      }
    }
  }
  return {cards,used};
}

function shortlineCard(e) {
  const esc=escapeHtml;
  const [a,b]=e.leaders;
  const name=e.sector==="光模块/CPO"?"光模块 / CPO":e.sector;
  const title = {focus:"重点关注",risk:"注意风险",late:"不追高",pullback:"先等企稳",watch:"先观察",pause:"等确认"}[e.level];
  const labels = {
    focus:["看"+a.name+"和"+b.name+"能否继续一起走高，其他股票是否跟涨。",
      "如果两只代表股冲高回落、跟涨股减少，不追高。"],
    risk:["看"+a.name+"能否先止跌，"+b.name+"是否跟着企稳。",
      "如果跌幅继续扩大，别急着接。"],
    pullback:["看"+a.name+"和"+b.name+"能否收复刚才的跌幅。",
      "若反弹后又创新低，先回避。"],
    late:["看"+a.name+"和"+b.name+"回落时能否稳住，别把又一次急拉当成刚启动。",
      "涨幅回吐、跟涨股变少时，不追高。"],
    watch:["先看"+a.name+"和"+b.name+"能否一起上涨，是否有更多股票跟上。",
      "只有一只冲高，或两只都还在下跌，先不追。"],
    pause:["看"+a.name+"和"+b.name+"能否再次同向走强。",
      "刚才的变化没有继续，别按上一次的方向追。"]
  };
  const check=e.comparison;
  const [watch,risk]=check?.state==="failed"
    ? ["先看"+e.plan.core.join("和")+"能否收复开盘价，再看有没有其他股票跟涨。","两只仍在开盘价下方时，不追板块内个别股票的急拉。"]
    : check?.state==="weak" && e.level==="watch"
      ? ["看"+e.plan.core.join("和")+"能否一起上涨并守住开盘价。",e.plan.stop]
    : check && e.aligned && e.level==="focus"
      ? ["看"+e.plan.core.join("和")+"能否继续守住开盘价，跟涨股有没有增加。",e.plan.stop]
    : labels[e.level] || labels.watch;
  const core = check?.core||[];
  const prices = core.map(q=>q.name+" "+formatPct(q.change_pct)+"（现价 "+q.price+"，开盘 "+q.open+"）").join("、");
  const plan = check ? '<div class="wave-plan"><b>'+esc(check.label)+'</b> · 盘前'+esc(e.plan.stance)+
    '<br>'+esc(e.plan.why)+'<br>'+esc(check.reason)+(prices?'<br>'+esc(prices):"")+'</div>'
    : e.outside && e.level==="focus" ? '<div class="wave-plan"><b>计划外机会</b> · 盘前未列入，盘中多股一起走强。</div>' : "";
  const breadth = e.count ? (e.scope==="board"?"板块内有涨跌的":"跟踪的") + e.count+"只股票中，"+e.rising+"只上涨。" : "";
  const change = n => (n>0?"+":"")+Number(n.toFixed(2))+"个百分点";
  const jumps = e.leaders.slice(0,2).every(q=>Number.isFinite(q.delta))
    ? "近3分钟涨跌幅分别"+(a.delta*b.delta>0
        ? (a.delta>0?"增加":"减少")+" "+Math.abs(a.delta)+"、"+Math.abs(b.delta)+" 个百分点。"
        : "变化 "+change(a.delta)+"、"+change(b.delta)+"。")
    : Number.isFinite(e.delta) ? e.seconds+"秒内板块涨跌幅变化 "+change(e.delta)+"。" : "";
  const quotes = e.leaders.slice(0,2).map(q=>'<span><strong>'+esc(q.name)+'</strong> <b class="'+pctClass(q.change_pct)+'">'+
    esc(formatPct(q.change_pct))+'</b></span>').join("");
  const ts = ((e.level==="focus" && !check ? e.focus_at : e.updated) || e.started || e.time).slice(11,16);
  const detail = e.leaders.slice(0,2).map(q=>esc(q.name+" "+String(q.code).slice(-6)+"　"+q.price+"元 · "+q.quote_time.slice(11,19)+" "+q.source.replace("HTTP",""))).join("<br>");
  return '<article class="wave wave-'+e.level+'"><header><b>'+esc(ts+"｜"+name+" "+e.phase)+'</b><span>'+esc(title)+'</span></header>'+
    plan+'<div class="wave-quotes">'+(check?"异动股今日涨跌":"今日")+quotes+'</div><div>'+esc(breadth+jumps)+'</div>'+
    '<p><b>接下来关注：</b>'+esc(watch)+'</p><p class="wave-risk"><b>风险：</b>'+esc(risk)+'</p>'+
    (e.conflict?'<p>报价有差异，下单前请查看交易软件确认。</p>':'')+
    '<details data-id="'+esc(e.sector+e.started)+'"><summary>'+esc(e.formal?"触发时报价":"本轮 "+e.started.slice(11,19)+" 开始 · "+e.updated.slice(11,19)+" 更新")+'</summary>'+detail+
    (check?'<br>'+esc("盘前 "+e.plan.ready_at.slice(11,16)+" · "+e.plan.watch+" "+e.plan.stop)+
      core.map(q=>'<br>'+esc(q.name+" "+q.code.slice(-6)+" · "+q.quote_time.slice(11,19)+" "+q.source.replace("HTTP",""))).join(""):"")+'</details></article>';
}

function quoteGaps(c) {
  if (!c || !(c.total>0 && c.total<=240)) return "";
  const gaps = [["跟踪股",c.stocks],["板块",c.boards]]
    .filter(([,n])=>Number.isInteger(n) && n>=0 && n<c.total)
    .map(([name,n])=>name+"缺"+(c.total-n)+"分钟");
  return gaps.length ? gaps.join("、")+"报价，部分异动可能漏报。" : "";
}

function renderWaves(el, cards, live) {
  const open = new Set(Array.from(el.querySelectorAll?.("details[open]")||[], d=>d.dataset.id));
  const focus = cards.filter(c=>c.level==="focus").sort((a,b)=>Number(!!b.aligned)-Number(!!a.aligned));
  const outside = focus.find(c=>c.outside);
  if (outside && focus.indexOf(outside)>1) focus.splice(1,0,...focus.splice(focus.indexOf(outside),1));
  const warnings = ["risk","pullback","late"].flatMap(level=>cards.filter(c=>c.level===level));
  const main = [...focus.slice(0,2),...warnings.slice(0,1)];
  for (const c of [...focus,...warnings,...cards]) if (main.length<3 && !main.includes(c)) main.push(c);
  const extra = cards.filter(c=>!main.includes(c));
  const warning = live && !live.count ? "个股报价未更新，暂不判断急涨急跌。" :
    live?.resumed ? "监测刚恢复，正在重新观察涨跌。" :
    !live && ["localhost","127.0.0.1"].includes(window.location?.hostname) ? "快速行情暂未更新，请先核对报价时间。" : "";
  const boards = live?.boards || [];
  const names = new Set(cards.map(c=>c.sector));
  const early = boards.filter(q=>q.move && !q.confirmed && !names.has(q.name))
    .sort((a,b)=>Math.abs(b.delta)-Math.abs(a.delta)).filter(q=>!names.has(q.name)&&names.add(q.name))
    .slice(0,3).map(q=>{
      const pair = (q.related||[]).filter(v=>Date.now()-parseTimestampMs(v.quote_time)<=30000);
      const note = pair.length ? "　相关跟踪股："+pair.map(v=>v.name+" "+formatPct(v.change_pct)).join("、") : "";
      return escapeHtml(q.name+" · "+q.move+"　今日 "+formatPct(q.pct)+" · "+formatUpdateTime(q.at)+note);
    }).join("<br>");
  const gap = quoteGaps(live?.coverage);
  el.innerHTML = (warning || gap ? '<p class="wave-risk">'+escapeHtml(warning+(gap?"今天累计"+gap:""))+'</p>':"")+
    (main.length?'<div class="waves">'+main.map(shortlineCard).join("")+'</div>':"")+
    (extra.length?'<details class="wave-more"><summary>其他变化 · '+extra.length+' 个方向</summary><div class="waves">'+extra.map(shortlineCard).join("")+'</div></details>':"")+
    (early?'<div class="wave-early"><b>板块先动 · 还要看有没有多只股票跟上</b><br>'+early+'</div>':"")+
    (live && !boards.length?'<p class="muted">行业榜暂未更新，目前只看跟踪股。</p>':"");
  for (const d of el.querySelectorAll?.("details")||[]) if (open.has(d.dataset.id)) d.open=true;
}

function showMovements(alerts) {
  const el = document.getElementById("live-moves");
  if (!el) return new Set();
  if (!liveSession()) { el.innerHTML=""; return new Set(); }
  const live = recentLive();
  const {cards,used} = shortlineCards(live,alerts||[]);
  renderWaves(el,cards,live);
  return used;
}
async function fastRefresh() {
  if (fastBusy || pageSuspended || document.hidden) return;
  if (!liveSession()) { showMovements(); return; }
  fastBusy = true;
  try {
    let rendered = false;
    const files = ["data/alert.json"];
    if (["localhost", "127.0.0.1"].includes(window.location?.hostname)) files.push("live-market.json");
    await Promise.allSettled(files.map(async file => {
      const data = await fetchDashboardJson(file, 4000);
      if (file === "live-market.json") liveMarket = data;
      else if (!(parseTimestampMs(data.timestamp) < parseTimestampMs(cache[file]?.timestamp))) cache[file] = data;
      if (cached("data/alert.json")) rerenderAlertsIfLoaded();
      else showMovements();
      rendered = true;
    }));
    if (!rendered) {
      if (cached("data/alert.json")) rerenderAlertsIfLoaded();
      else showMovements();
    }
  } finally { fastBusy = false; }
}
let pageSuspended = false;
let lastAlertTemporalKey = "";
const REQUEST_TIMEOUT_MS = 12000;
const loadFailures = new Map();

// Keep technical detail in the console and the collapsed diagnostics panel.
window.onerror = function(msg, url, line) {
  const status = document.getElementById('status');
  if (status) status.textContent = '页面显示遇到问题，请稍后刷新';
  console.error('Dashboard rendering error:', msg, url, line);
};

init();
setInterval(updateTime, 1000);
if (window.location?.hostname) {
  setInterval(fastRefresh, 5000);
  window.addEventListener("focus", fastRefresh);
}
window.addEventListener?.('pagehide', () => {
  pageSuspended = true;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
});
window.addEventListener?.('pageshow', () => {
  pageSuspended = false;
  updateAll({ scheduleNext: true });
});
document.addEventListener?.('visibilitychange', () => {
  if (!document.hidden && !pageSuspended) {
    refreshTimeSensitiveAlerts();
    fastRefresh();
    updateAll({ scheduleNext: true });
  }
});

function init() { updateAll({ scheduleNext: shouldAutoScheduleRefresh() }); }

/* =========================
   主更新：独立请求、有限等待、保留最后有效版本
========================= */
function validDashboardPayload(file, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (file==="live-market.json" && (!Array.isArray(data.cards) || !Array.isArray(data.boards) || !parseTimestampMs(data.timestamp))) return false;
  const required = {
    'live-market.json': ['cards', 'boards'],
    'data/alert.json': ['alerts'], 'data/intraday.json': ['indices', 'index', 'main_trends', 'themes', 'summary'],
    'data/premarket.json': ['summary', 'strategy', 'market_context', 'us_overnight'],
    'data/midday.json': ['morning_snapshot', 'morning_review', 'summary'],
    'data/postmarket.json': ['review', 'hotspots', 'summary'],
    'data/watchlist-quotes.json': ['stocks'], 'data/evening-sentiment.json': ['news', 'p0_alerts', 'summary'],
    'data/topics.json': ['topics'], 'data/signal-review.json': ['signals'],
    'data/quality-report.json': ['issues'], 'data/data-trust.json': ['files'],
    'data/monitoring-coverage.json': ['blind_spots'], 'data/decision-feed.json': ['opportunities', 'risks', 'verifications'],
    'data/theme-shifts.json': ['shifts'], 'data/opportunity-watch.json': ['items'],
    'data/automation-health.json': ['processes'], 'data/source-health.json': ['sources'],
    'data/section-health.json': ['sections'], 'data/requirements.json': ['requirements'],
    'config/watchlist.json': ['small_deng', 'old_deng', 'watch_only'],
    'config/alert-config.json': ['small_deng', 'old_deng', 'style_universe'],
    'config/cn-market-calendar.json': ['holidays']
  };
  const keys = required[file] || [];
  if (!keys.some(key => Object.prototype.hasOwnProperty.call(data, key))) return false;
  const arrays = ['indices', 'main_trends', 'themes', 'strong_lines', 'watch_lines', 'risk_lines', 'alerts', 'stocks', 'topics', 'signals', 'issues', 'files', 'blind_spots', 'opportunities', 'risks', 'verifications', 'shifts', 'items', 'processes', 'sections', 'requirements', 'holidays'];
  if (arrays.some(key => key in data && !Array.isArray(data[key]))) return false;
  if ('summary' in data && typeof data.summary !== 'string') return false;
  if ('timestamp' in data && !parseTimestampMs(data.timestamp)) return false;
  return true;
}

async function fetchDashboardJson(file, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  // Promise.race also bounds the body read and providers that ignore abort.
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error('request_timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([timeout, (async () => {
      const res = await fetch(file + '?t=' + Date.now(), { signal: controller?.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!validDashboardPayload(file, data)) throw new Error('invalid_payload');
      return data;
    })()]);
  } finally {
    clearTimeout(timer);
  }
}

function updateAll(options = {}) {
  refreshRequested = refreshRequested || !!options.scheduleNext;
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      await Promise.all(FILES.map(async file => {
        try {
          const data = await fetchDashboardJson(file);
          if (file === "data/alert.json" && parseTimestampMs(data.timestamp) < parseTimestampMs(cache[file]?.timestamp)) return;
          const dataKey = JSON.stringify(data);
          if (!cache[file] || cache[file]._cacheKey !== dataKey) {
            Object.defineProperty(data, '_cacheKey', { value: dataKey, enumerable: false });
            const previous = cache[file];
            cache[file] = data;
            try { render(file, data); } catch (error) { cache[file] = previous; throw error; }
          }
          loadFailures.delete(file);
          if (["data/intraday.json","data/postmarket.json","data/signal-review.json","config/cn-market-calendar.json"].includes(file)) {
            renderMarketGlance();
          }
        } catch (error) {
          loadFailures.set(file, { reason: String(error.message || error), at: new Date().toISOString(), retained: !!cache[file] });
          console.error('load failed:', file, error);
        }
      }));
      renderGlobalDecisionModules();
      if (window.location?.hostname) fastRefresh();
    } finally {
      renderRefreshStatus();
      renderMarketGlance(true);
      const lastUpdate = document.getElementById('lastUpdate');
      if (lastUpdate) lastUpdate.innerText = `页面检查 ${formatUpdateTime(new Date().toISOString())}`;
      refreshInFlight = null;
      const reschedule = refreshRequested;
      refreshRequested = false;
      if (reschedule && shouldAutoScheduleRefresh()) scheduleNextRefresh();
    }
  })();
  return refreshInFlight;
}

function renderMarketGlance(done = false) {
  const box = document.getElementById("market-glance");
  if (!box) return;
  const {date,minute} = shanghaiClock();
  const post = cached("data/postmarket.json");
  const intra = cached("data/intraday.json");
  const close = minute >= 900 && post?.trade_date === date;
  const market = close ? post : intra;
  const source = close ? post.index?.a_share_indices : intra?.indices;
  const rows = (Array.isArray(source) ? source : []).filter(q => {
    const ms = parseTimestampMs(q.quote_time);
    return ms && ms<=Date.now() && q.source && Number.isFinite(q.change_pct)
      && shanghaiClock(new Date(ms)).date === market.trade_date;
  });
  if (!rows.length) {
    if (done) box.innerHTML = '大盘报价尚未取到，<a href="#section-premarket">查看盘前消息</a> · <a href="./index.html">重新加载</a>';
    return;
  }
  const latest = Math.max(...rows.map(q=>parseTimestampMs(q.quote_time)));
  const title = close ? "A股收盘" : market.trade_date!==date || minute>=900 ? "上次盘面" : "盘面速览";
  const b = market.market_breadth || {};
  const stats = [["上涨",b.advance_count],["下跌",b.decline_count],["涨停",b.limit_up_count??b.limit_up],
    ["跌停",b.limit_down_count??b.limit_down],["炸板",b.broken_board_count??b.broken_board]]
    .filter(([,n])=>Number.isInteger(n)).map(([k,n])=>k+" "+n+" 家");
  const info = close && Number.isFinite(post.sentiment_indicator?.score) ? " · 情绪" + post.sentiment_indicator.level : "";
  box.innerHTML = '<b>' + escapeHtml(title+" · "+formatUpdateTime(new Date(latest).toISOString())+info) +
    '</b><div class="glance-prices">' + rows.slice(0,5).map(q=>'<div><span>'+escapeHtml(q.name)+'</span><b class="'+
    pctClass(q.change_pct)+'">'+escapeHtml(formatPct(q.change_pct))+'</b></div>').join("") + '</div>' + escapeHtml(stats.join("　"));
  const recap = document.getElementById("movement-recap");
  const review = cached("data/signal-review.json");
  if (!recap) return;
  recap.innerHTML = "";
  if (!close || review?.date!==date || !Array.isArray(review.industries)) return;
  const moves = review.industries.filter(q=>Number.isFinite(q.afternoon)).sort((a,b)=>b.afternoon-a.afternoon);
  const extremes = [...new Set([moves[0],moves[moves.length-1]])].filter(Boolean);
  const msg = extremes.map(q=>q.name+" 午后"+formatPct(q.afternoon)+
    (Number.isFinite(q.tail) ? "，最后半小时"+formatPct(q.tail) : "")).join("；");
  recap.innerHTML = '<b>收盘回看</b> · ' + (review.events===0 ? "今天没有留下短线提醒记录。 " : "") +
    escapeHtml(msg) + ' <a href="#section-postmarket">看全天走势和提醒结果 →</a>';
}

function renderRefreshStatus() {
  const notice = document.getElementById('refresh-notice');
  if (notice) {
    const retained = [...loadFailures.values()].some(item => item.retained);
    const hasContent = FILES.some(file => file.startsWith('data/') && cache[file]);
    notice.textContent = !loadFailures.size ? '' : retained
      ? '部分内容暂时无法更新，已保留上次有效结果。请核对各栏数据时间，页面会自动重试。'
      : hasContent ? '部分内容暂未获取到，已展示可用内容。请核对各栏数据时间，页面会自动重试。'
      : '暂未获取到数据，请稍后重试。页面会自动检查更新。';
  }
  const details = document.getElementById('refresh-diagnostics');
  if (details) details.textContent = [...loadFailures.entries()].map(([file, item]) => `${file} · ${item.reason} · ${item.at}`).join('\n') || '最近一次检查未发现加载问题。';
}

function scheduleNextRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => updateAll({ scheduleNext: true }), currentRefreshIntervalMs());
}

function currentRefreshIntervalMs(now = new Date()) {
  const clock = shanghaiClock(now);
  if (clock.weekday === 0 || clock.weekday === 6) return 5 * 60 * 1000;
  const minutes = clock.minute;
  if (minutes >= 9 * 60 + 15 && minutes <= 11 * 60 + 30) return 30 * 1000;
  if (minutes >= 13 * 60 && minutes <= 15 * 60) return 30 * 1000;
  if (minutes >= 8 * 60 + 30 && minutes < 9 * 60 + 15) return 60 * 1000;
  if (minutes > 11 * 60 + 30 && minutes < 13 * 60) return 2 * 60 * 1000;
  return 5 * 60 * 1000;
}

function shouldAutoScheduleRefresh() {
  return !pageSuspended && typeof window !== "undefined" && window.document === document;
}

/* =========================
   渲染路由
========================= */
function render(file, data) {
  if (file === "data/alert.json") renderAlerts(data);
  else if (file === "data/intraday.json") renderIntraday(data);
  else if (file === "data/premarket.json") renderPremarket(data);
  else if (file === "data/midday.json") renderMidday(data);
  else if (file === "data/postmarket.json") {
    renderPostmarket(data);
    if (cached('data/topics.json')) renderTopics(cached('data/topics.json'));
  }
  else if (file === "data/watchlist-quotes.json") {
    renderWatchlistDecision();
    rerenderAlertsIfLoaded();
  }
  else if (file === "data/evening-sentiment.json") renderEvening(data);
  else if (file === "data/topics.json") renderTopics(data);
  else if (file === "data/quality-report.json") renderDataQualityGate();
  else if (file === "data/data-trust.json") {
    renderDataQualityGate();
    rerenderAlertsIfLoaded();
  }
  else if (file === "data/monitoring-coverage.json") {
    renderDataQualityGate();
    rerenderAlertsIfLoaded();
  }
  else if (file === "data/decision-feed.json") renderOpportunityRiskRadar();
  else if (file === "data/theme-shifts.json") renderOpportunityRiskRadar();
  else if (file === "data/opportunity-watch.json") rerenderAlertsIfLoaded();
  else if (file === "data/automation-health.json") renderDataQualityGate();
  else if (file === "data/signal-review.json") {
    renderSignalReview(data);
    if (!liveSession()) rerenderAlertsIfLoaded();
  }
  else if (file === "config/watchlist.json") renderWatchlistDecision();
  else if (file === "config/alert-config.json") renderPortfolioRisk();
  else if (file === "data/requirements.json") renderRequirements(data);
  else if (file === "data/source-health.json") renderSourceHealth(data);
  else if (file === "data/section-health.json") {
    renderDataQualityGate();
    renderSectionHealthBadges();
  }
}

function rerenderAlertsIfLoaded() {
  const alertData = cached("data/alert.json");
  if (alertData) renderAlerts(alertData);
}

function formatUpdateTime(timestamp) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return String(timestamp);
  return date.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).replace(/\//g, "-");
}

function updatePanelMeta(targetId, timestamp) {
  const target = document.getElementById(targetId);
  const panel = target?.closest(".panel");
  if (!panel) return;
  let meta = panel.querySelector(".update-meta");
  if (!meta) {
    meta = document.createElement("div");
    meta.className = "update-meta";
    const heading = panel.querySelector("h2");
    heading?.insertAdjacentElement("afterend", meta);
  }
  const text = formatUpdateTime(timestamp);
  const day = String(timestamp || '').slice(0, 10);
  const today = new Date().toLocaleDateString('en-CA', {timeZone: 'Asia/Shanghai'});
  const labels = {alerts: '异动记录', midday: '午盘判断', postmarket: '收盘复盘', evening: '晚间舆情'};
  const historical = day && day < today && labels[targetId];
  meta.innerHTML = text ? `<span class="updated-dot"></span>${historical ? `上次${labels[targetId]}` : '已更新'} · ${text}${historical ? '；不是今天的结果' : ''}` : "";
}

function updateIntradayPanelMeta(data) {
  const target = document.getElementById("intraday-indices");
  const panel = target?.closest(".panel");
  if (!panel) return;
  let meta = panel.querySelector(".update-meta");
  if (!meta) {
    meta = document.createElement("div");
    meta.className = "update-meta";
    panel.querySelector("h2")?.insertAdjacentElement("afterend", meta);
  }
  const quoteTime = formatUpdateTime(data.market_data_as_of);
  const analysisTime = formatUpdateTime(data.timestamp);
  if (quoteTime && analysisTime && quoteTime !== analysisTime) {
    meta.innerHTML = `<span class="updated-dot"></span>行情更新 · ${quoteTime} ｜ 分析结论 · ${analysisTime}`;
    return;
  }
  const text = quoteTime || analysisTime;
  meta.innerHTML = text ? `<span class="updated-dot"></span>已更新 · ${text}` : "";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hasMojibake(value) {
  return /[�ÃÂ]|(?:æ|å|ç|è|é)[A-Za-z0-9_\- ]{0,8}/.test(String(value ?? ""));
}

function userFacingText(value) {
  let text = String(value ?? "");
  if (!text) return "";
  text = text
    .replace(/港股竞价、A股集合竞价、指数与观察池代表股的同向性。?/g, "开盘后观察大盘、相关板块和关注股票是否一起走强。")
    .replace(/竞价事实到位前禁止沿用旧值或把外盘叙事直接映射为A股结论。?/g, "竞价结果出来前先观察，不因外盘涨跌急于追买。")
    .replace(/只有当日行情时间、来源和代表股涨跌幅完整后，才形成方向性判断。?/g, "开盘后看相关板块和代表股是否一起走强；没有跟随时暂不追。")
    .replace(/任一行情日期不是当日，或报价仍停留在未开市状态。?/g, "尚未给出具体失效条件，先观察。")
    .replace(/09:00增量更新；09:15后按实际竞价验证；数据缺失时继续明确等待。?/g, "先看竞价，再看开盘后板块和代表股是否跟随。")
    .replace(/data\/quality-report\.json/g, "质量报告")
    .replace(/data\/source-health\.json/g, "数据源健康")
    .replace(/data\/data-trust\.json/g, "文件可信度")
    .replace(/data\/decision-feed\.json/g, "机会风险流")
    .replace(/data\/theme-shifts\.json/g, "主线变化")
    .replace(/data\/section-health\.json/g, "区块健康")
    .replace(/data\/质量报告/g, "质量报告")
    .replace(/data\/数据源健康/g, "数据源健康")
    .replace(/data\/机会风险流/g, "机会风险流")
    .replace(/\bths_sina_or_akshare_quote_decode\b/g, "A股行情源")
    .replace(/\btencent_hk_http\b/g, "港股腾讯报价")
    .replace(/\beastmoney_hk_akshare\b/g, "港股东方财富/akshare")
    .replace(/\bofficial_policy_global_web_scan\b/g, "政策与全球事件扫描")
    .replace(/\bsource-health\.json\b/g, "数据源健康")
    .replace(/\bsource-health\b/g, "数据源")
    .replace(/\bquality-report\.json\b/g, "质量报告")
    .replace(/\bdata-trust\.json\b/g, "文件可信度")
    .replace(/\bdata-trust\b/g, "数据状态")
    .replace(/\bdecision-feed\b/g, "机会风险")
    .replace(/\bquality-report\b/g, "数据提示");
  text = text
    .replace(/本地V2影子驾驶舱|本地V2/g, "补充市场观察")
    .replace(/\brisk_release\b/g, "风险释放")
    .replace(/(?:>=|≥)\s*(\d+(?:\.\d+)?)\s*x\b/gi, "至少$1倍")
    .replace(/(?:>=|≥)\s*(\d+(?:\.\d+)?%?)/g, "不低于$1")
    .replace(/降权观察/g, "谨慎观察")
    .replace(/降权参考/g, "谨慎参考")
    .replace(/降权/g, "谨慎参考")
    .replace(/机会候选/g, "可观察方向")
    .replace(/候选方向/g, "可观察方向")
    .replace(/下一步验证/g, "看什么会改变判断")
    .replace(/监测盲区/g, "实时提醒缺口")
    .replace(/信号可用性/g, "当前信号")
    .replace(/文件可信度/g, "数据状态")
    .replace(/自动化心跳/g, "更新时间")
    .replace(/区块健康/g, "区块状态");
  text = text
    .replace(/。+[；;]+/g, "。")
    .replace(/[；;]{2,}/g, "；")
    .replace(/[；;]\s*$/g, "")
    .trim();
  if (/Can not decode value starting with|JSON decode failed|proxy disconnect|decode failed|failed with/i.test(text)) {
    if (/hk|港股|Eastmoney|stock_hk/i.test(text)) {
      return "港股行情源连接/解码异常，港股与日韩映射需人工复核。";
    }
    if (/japan|korea|nikkei|kospi|日韩|日经|韩国/i.test(text)) {
      return "日韩早盘实时源异常，页面仅保留待复核清单，不展示未核实数值。";
    }
    return "行情源解码异常，相关行情与异动信号需二次复核。";
  }
  return text;
}

function userFacingList(items) {
  return (items || []).map(userFacingText).filter(Boolean);
}

function cached(path) {
  return cache[path] || null;
}

function renderGlobalDecisionModules() {
  // Move only once per session; background polling must not jump the reader.
  const head = document.getElementById("section-control");
  if (head?.after && isMarketOpenDate()) {
    const m = shanghaiClock().minute;
    const key = m < 570 ? "premarket" : liveSession() ? "alerts" : m < 780 ? "midday" : m < 1080 ? "postmarket" : "evening";
    if (head.dataset.focus !== key) {
      const panel = document.getElementById("section-" + key);
      if (panel) head.after(panel);
      head.dataset.focus = key;
    }
  }
  rerenderAlertsIfLoaded();
  renderDashboardControl();
  renderDataQualityGate();
  renderOpportunityRiskRadar();
  renderWatchlistDecision();
  renderPortfolioRisk();
  renderSectionHealthBadges();
}

function renderDashboardControl() {
  const el = document.getElementById("dashboard-control");
  if (!el) return;
  const intraday = cached("data/intraday.json") || {};
  const postmarket = cached("data/postmarket.json") || {};
  const evening = currentDayData(cached("data/evening-sentiment.json"));
  const alert = cached("data/alert.json") || {};
  const themes = getIntradayThemes(intraday);
  const strong = themes.filter(isPriorityTheme);
  const risks = themes.filter(t => isAvoidTheme(t) && !strong.some(s => trendName(s) === trendName(t)));
  const p0 = evening.p0_alerts || [];
  const alertStocks = (alert.alerts || []).flatMap(a => (a.leaders || []).map(l => l.name)).filter(Boolean);
  const eventWatch = uniqueList(p0.map(p => p.title || p.text || p.event)).slice(0, 5);
  const decisionGate = dashboardDecisionGate();
  const clock = shanghaiClock();
  const pre = cached("data/premarket.json");
  const brief = pre?.opening_brief;
  const ready = parseTimestampMs(brief?.ready_at);
  if (clock.minute<570 && isMarketOpenDate() && pre && !pre.historical_backfill &&
      premarketPlanState(pre).state==="pending" && !brief?.historical && ready<=Date.now() &&
      shanghaiClock(new Date(ready)).date===clock.date && brief.plans?.length) {
    const first=brief.plans[0];
    const times = (brief.quotes||[]).filter(q=>first.why.includes(q.name) && parseTimestampMs(q.at)<=ready)
      .map(q=>q.name+" "+formatUpdateTime(q.at));
    const avoid = first.stance==="先防低开" ? "低开后仍在下探的股票" : "只有一只冲高、同行没有跟涨的股票";
    el.innerHTML = `<div class="control-hero neutral"><div>
      <div class="control-eyebrow">盘前预案 · ${escapeHtml(brief.ready_at.slice(11,16))}</div>
      <div class="control-title">先看${escapeHtml(first.theme.replace("医药修复链","医药"))} · ${escapeHtml(first.stance)}</div>
      <div class="control-sub">判断依据：${escapeHtml(first.why)}</div>
      <div class="control-meta">行情时间：${escapeHtml(times.join("、") || "仅有消息，等开盘验证")}</div>
      <a href="#section-premarket">查看全部盘前预案 →</a></div></div>
      <div class="decision-strip control-strip">
        <div class="decision-card neutral"><span class="decision-label">当前关注方向</span><b>${escapeHtml(brief.plans.map(p=>p.theme.replace("医药修复链","医药")).join("、"))}</b></div>
        <div class="decision-card risk"><span class="decision-label">当前回避方向</span><b>${avoid}</b></div>
        <div class="decision-card neutral"><span class="decision-label">验证重点</span><b>${escapeHtml(first.watch)}</b></div>
        <div class="decision-card risk"><span class="decision-label">风险/失效</span><b>${escapeHtml(first.stop)}</b></div>
      </div>`;
    return;
  }
  const close = clock.minute >= 900 && clock.minute < 1080 && postmarket.trade_date === clock.date;
  const marketThemes = dashboardMarketThemeSummary(intraday, postmarket);
  const avoidNames = new Set(marketThemes.avoid.map(q => q.display));
  const strongWatch = decisionGate?.riskFirst
    ? buildRiskFirstVerificationPicks(avoidNames)
    : buildDashboardStockPicks(strong, risks, "strong", alertStocks);
  const riskWatch = buildDashboardStockPicks(strong, risks, "risk", []);
  let style = inferMarketStyle(intraday, postmarket, evening);
  if (decisionGate) {
    style = { title: decisionGate.title, cls: decisionGate.cls, reason: decisionGate.reason };
  }
  const latest = dashboardEffectiveTimestamp();
  const freshness = dataFreshness(latest);
  const staleConclusion = !latest || /历史|等待更新|待确认|超前/.test(freshness);
  if (staleConclusion) style = { title: "行情未更新，暂不形成新的操作结论", cls: "neutral", reason: "下方保留最近一次判断供回看，不能直接当作当前买卖依据。" };
  const position = staleConclusion ? {range: "暂不提供", note: "行情补齐前，不沿用旧仓位建议。"} : inferPositionRange(style, decisionGate);
  const conclusionMeta = dashboardConclusionMeta(latest);
  const priority = marketThemes.priority.filter(q => !avoidNames.has(q.display));
  const avoid = marketThemes.avoid.length ? marketThemes.avoid : normalizeDashboardThemeList(risks.slice(0, 3).map(themeDisplayName));
  const strongSector = postmarket.index?.industry_top5?.filter(q=>q.change_pct>0) || [];
  const weakSector = postmarket.index?.industry_bottom5?.filter(q=>q.change_pct<0) || [];
  const rankText = rows => rows.slice(0,3).map(q=>q.name+" "+formatPct(q.change_pct)).join("、");
  const focus = close ? rankText(strongSector) : dashboardThemeMain(priority,"暂时没有一起走强的方向");
  const warning = close ? rankText(weakSector) : dashboardThemeMain(avoid,"暂无明确方向");
  const after = close && !staleConclusion;
  if (after) {
    style.title = "收盘回看 · " + (decisionGate?.riskFirst ? "先防守，不追高" : "明早先看领涨方向能否延续");
    style.reason = postmarket.closing_auction_patch?.impact || postmarket.review?.summary || "";
  }

  el.innerHTML = `${renderUpcomingPlanLink()}<div class="control-hero ${style.cls}">
    <div>
      <div class="control-eyebrow">核心结论</div>
      <div class="control-title">${escapeHtml(style.title)}</div>
      <div class="control-sub">${escapeHtml(style.reason)}</div>
      <div class="control-meta">行情时间：${escapeHtml(latest ? formatUpdateTime(latest) : "待更新")} · ${escapeHtml(freshness)}</div>
      <div class="control-meta">判断依据：${escapeHtml(after ? "收盘复盘 " + formatUpdateTime(postmarket.timestamp) : conclusionMeta.basis)}</div>
    </div>
    ${after ? "" : `<div class="control-position">
      <span>原策略参考仓位</span>
      <b>${escapeHtml(position.range)}</b>
      <em>${escapeHtml(position.note)}</em>
    </div>`}
  </div>
  ${staleConclusion ? `<p class="history-label">上次观察记录（行情截至 ${escapeHtml(formatUpdateTime(latest) || "时间待确认")}），仅供回看</p>` : ""}
  <div class="decision-strip control-strip">
    <div class="decision-card neutral"><span class="decision-label">${staleConclusion ? "上次关注方向 · 仅回看" : "当前关注方向"}</span><b>${escapeHtml(focus || "没有上涨行业")}</b><span>${escapeHtml(after ? "收盘涨幅靠前" : dashboardThemeHint(priority, "先看多只股票能否一起走强"))}</span></div>
    <div class="decision-card risk"><span class="decision-label">${staleConclusion ? "上次风险提示 · 仅回看" : "当前回避方向"}</span><b>${escapeHtml(warning || "没有下跌行业")}</b><span>${escapeHtml(after ? "收盘跌幅靠前" : dashboardThemeHint(avoid, eventWatch[0] || "留意领跌股是否继续下探"))}</span></div>
    <div class="decision-card neutral"><span class="decision-label">${staleConclusion ? "上次验证条件 · 仅回看" : "验证重点 · 看什么"}</span><b>${escapeHtml(after ? "明早开盘" : dashboardPickMain(strongWatch,"看领涨股"))}</b><span>${escapeHtml(after ? "看领涨行业能否继续靠前，是否有多只股票跟涨。" : decisionGate?.riskFirst ? dashboardRiskFirstPickDetail(strongWatch) : dashboardPickDetail(strongWatch,"等行业里多只股票一起走强"))}</span></div>
    <div class="decision-card risk"><span class="decision-label">${staleConclusion ? "上次风险记录 · 仅回看" : "风险/失效"}</span><b>${escapeHtml(after ? "高开低走" : dashboardPickMain(riskWatch,"留意冲高回落"))}</b><span>${escapeHtml(after ? "若领涨股跌破开盘价，同行也转弱，就不追。" : dashboardPickDetail(riskWatch, "若同板块多只股票一起回落，先观望。"))}</span></div>
  </div>`;
}

function dashboardMarketThemeSummary(intraday, postmarket) {
  const rows = collectDashboardThemeRows(intraday, postmarket);
  const priorityRows = rows
    .filter(row => row.bucket !== "risk" && row.priorityEligible)
    .sort((a, b) => b.score - a.score);
  const priority = normalizeDashboardThemeList(priorityRows.map(row => row.display)).slice(0, 4);
  const avoid = normalizeDashboardThemeList(rows
    .filter(row => row.bucket === "risk")
    .sort((a, b) => b.score - a.score)
    .map(row => row.display))
    .slice(0, 4);
  const related = uniqueList(rows
    .filter(row => row.bucket !== "risk")
    .flatMap(row => row.related.length ? row.related : positiveRelatedTopicTags(row.text)))
    .filter(tag => !/风控|数据质量|仓位|回避/.test(tag))
    .slice(0, 5);
  const fallbackPriority = priority.length ? priority : normalizeDashboardThemeList(rows
    .filter(row => row.bucket !== "risk" && row.priorityEligible)
    .sort((a, b) => b.score - a.score)
    .map(row => row.display))
    .slice(0, 4);
  const semiconductorSubtheme = rows
    .map(row => row.display)
    .find(name => /半导体硅片|半导体封装|半导体设备|半导体材料\/零部件/.test(name))
    || (rows.some(row => /半导体/.test(row.text || row.display || "")) ? "半导体设备" : "");
  if (semiconductorSubtheme) {
    const renderedNames = [...fallbackPriority, ...avoid].map(item => item.display).join(" ");
    if (!/半导体硅片|半导体封装|半导体设备|半导体材料\/零部件/.test(renderedNames)) {
      avoid.unshift(...normalizeDashboardThemeList([semiconductorSubtheme]));
    }
  }
  return { priority: fallbackPriority, avoid: avoid.slice(0, 4), related };
}

function dashboardConclusionMeta(latest) {
  const phase = inferSessionPhaseByTime();
  const typeMap = {
    premarket: "盘前预案",
    opening: "开盘确认",
    morning: "盘中动态",
    midday: "盘中动态",
    afternoon: "盘中动态",
    postmarket: "盘后复盘",
    evening: "晚间舆情",
    overnight: "盘后/隔夜复盘"
  };
  const usable = dashboardEvidenceRows();
  const basis = usable.slice(0, 2).map(file => `${file.label} ${formatUpdateTime(file.timestamp)}`).join("；")
    || (latest ? formatUpdateTime(latest) : "待更新");
  return {
    type: !isMarketOpenDate() || /历史|等待更新/.test(dataFreshness(latest)) ? "最近行情回看" : (typeMap[phase] || "动态结论"),
    basis,
    refresh: `当前${formatRefreshInterval(currentRefreshIntervalMs())}`
  };
}

function inferSessionPhaseByTime(now = new Date()) {
  const minutes = shanghaiClock(now).minute;
  if (minutes >= 8 * 60 + 30 && minutes < 9 * 60 + 15) return "premarket";
  if (minutes >= 9 * 60 + 15 && minutes < 9 * 60 + 30) return "opening";
  if (minutes >= 9 * 60 + 30 && minutes <= 11 * 60 + 30) return "morning";
  if (minutes > 11 * 60 + 30 && minutes < 13 * 60) return "midday";
  if (minutes >= 13 * 60 && minutes <= 15 * 60) return "afternoon";
  if (minutes > 15 * 60 && minutes <= 18 * 60) return "postmarket";
  if (minutes > 18 * 60 && minutes <= 23 * 60) return "evening";
  return "overnight";
}

function formatRefreshInterval(ms) {
  if (ms <= 30 * 1000) return "30秒";
  return `${Math.round(ms / 60000)}分钟`;
}

function normalizeDashboardThemeList(names) {
  const mapped = uniqueList(names.map(normalizeDashboardThemeName).filter(Boolean))
    .map(display => ({ display, standard: dashboardStandardBoard(display) }));
  return mapped;
}

function normalizeDashboardThemeName(name) {
  const text = String(name || "");
  if (!text) return "";
  if (/医药修复链|化学制药|创新药|CRO/.test(text)) return "创新药/CRO";
  if (/老登风格切换|券商|证券|保险|白酒|畜牧|权重/.test(text)) return "金融/消费权重";
  return text;
}

function dashboardStandardBoard(display) {
  const text = String(display || "");
  const rules = [
    [/半导体硅片/, "半导体 / 硅片"],
    [/半导体封装/, "半导体 / 封测"],
    [/半导体设备/, "半导体 / 专用设备"],
    [/半导体材料|光刻胶|CMP|靶材/, "半导体 / 电子化学品"],
    [/PCB材料链/, "电子元件 / PCB / 玻纤"],
    [/CPO|光模块/, "通信设备 / 光模块"],
    [/存储|HBM/, "半导体 / 存储"],
    [/AI应用/, "软件服务 / 传媒互联网 / 人工智能"],
    [/机器人|工业自动化/, "通用设备 / 自动化设备 / 机器人"],
    [/汽车零部件/, "汽车零部件"],
    [/创新药|CRO/, "化学制药 / 创新药 / CRO"],
    [/金融\/消费权重/, "证券 / 保险 / 白酒 / 养殖"]
  ];
  return rules.find(([re]) => re.test(text))?.[1] || "待映射";
}

function dashboardThemeMain(items, fallback) {
  return items?.[0]?.display || fallback;
}

function dashboardThemeHint(items, fallback) {
  const first = items?.[0];
  if (!first) return fallback;
  const sector = first.standard === '待映射' ? '' : `所属方向：${first.standard}`;
  const others = (items || []).slice(1).map(item => item.display);
  return [sector, others.length ? `另看：${others.join(' / ')}` : ''].filter(Boolean).join('；') || fallback;
}

function collectDashboardThemeRows(intraday, postmarket) {
  const feed = currentDecisionFeed();
  const shifts = cached("data/theme-shifts.json");
  const phase = inferSessionPhaseByTime();
  const intradayIsCurrent = signalDate(intraday?.timestamp) === currentSignalDate();
  const usePostmarketThemes = !intradayIsCurrent || ["postmarket", "evening", "overnight"].includes(phase);
  const raw = [
    ...getIntradayThemes(intraday).map(item => ({ item, source: "盘中", base: 90 })),
    ...(usePostmarketThemes && Array.isArray(postmarket.hotspots) ? postmarket.hotspots : []).map(item => ({ item, source: "盘后", base: 75 })),
    ...(Array.isArray(feed?.opportunities) ? feed.opportunities : []).map(item => ({ item, source: "机会", base: 70 })),
    ...(Array.isArray(feed?.risks) ? feed.risks : []).map(item => ({ item, source: "风险", base: 64 })),
    ...(Array.isArray(shifts?.shifts) ? shifts.shifts : []).map(item => ({ item, source: "变化", base: 58 }))
  ];
  const systemNoise = /数据质量|全市场亏钱效应|仓位|风控|实时信号|盘中异动|替代观察|盘中市场状态|市场状态|事实摘要/;
  const rows = raw.flatMap(({ item, source, base }) => {
    const name = themeDisplayName(item);
    const status = trendStatus(item);
    const evidence = arrayTextItems(item?.evidence);
    const text = [trendName(item), name, status, item?.conclusion, item?.continuity, item?.risk, item?.reason, ...evidence].join(" ");
    if (!name || systemNoise.test(name)) return null;
    const positive = /观察线偏强|核心抱团|轮动增强|偏强|强|强化|主线|涨停|封板|扩散|承接/.test(text);
    const negative = /风险线|风险\/|弱化|退潮|压制|负反馈|反抽失败|证伪|明显弱/.test(text);
    const explicitStatusRisk = isExplicitRiskLine(item) || /风险线|弱化|退潮/.test(status);
    const riskConstrained = /不升级强主线|不能.*升级|风险.*未解除|只能.*观察线|不是强主线|未解除/.test(text);
    const bucket = source === "风险" || explicitStatusRisk || (negative && !positive) ? "risk" : "watch";
    let score = base;
    if (/强主线候选|强主线|核心抱团/.test(text)) score += 35;
    else if (/观察线偏强|轮动增强|偏强/.test(text)) score += 16;
    else if (/强|强化|主线|涨停|封板|扩散/.test(text)) score += 20;
    if (/观察|资金博弈|分歧/.test(text)) score += 4;
    if (riskConstrained) score -= 35;
    if (bucket === "risk") score += 6;
    const grade = String(item?.signal_grade || "").toUpperCase();
    const priorityEligible = !riskConstrained && bucket !== "risk" && (["盘中", "盘后"].includes(source) || (source === "机会" && !["D"].includes(grade) && !/^主线变化/.test(String(item?.title || ""))));
    const baseRow = {
      display: name,
      bucket,
      score,
      text,
      related: themeSubDirections(item),
      priorityEligible
    };
    return expandDashboardThemeRow(baseRow);
  }).filter(Boolean);
  return dedupeThemeRows(rows);
}

function expandDashboardThemeRow(row) {
  if (!/半导体/.test(row.text)) return [row];
  const subRows = semiconductorStandardRows(row);
  return subRows.length ? subRows : [row];
}

function semiconductorStandardRows(row) {
  const text = row.text;
  const rules = [
    {
      display: "半导体硅片",
      re: /硅片|有研硅|沪硅产业|TCL中环|上海合晶|中环/,
      add: 12
    },
    {
      display: "半导体封装",
      re: /封装|华天科技|长电科技|甬矽电子|通富微电|晶方科技/,
      add: 10
    },
    {
      display: "半导体设备",
      re: /半导体设备|设备平台|北方华创|中微公司|华海清科|盛美上海|长川科技|芯源微|拓荆科技|正帆科技/,
      add: /未形成一致抢筹|中军转弱|不强|分化/.test(text) ? -4 : 8
    },
    {
      display: "半导体材料/零部件",
      re: /材料|零部件|雅克科技|安集科技|江丰电子|富创精密|新莱应材|中巨芯|南大光电|晶瑞电材|先锋精科/,
      add: /中军转弱|分化/.test(text) ? -2 : 8
    }
  ];
  return rules
    .filter(rule => rule.re.test(text))
    .map(rule => ({
      ...row,
      display: rule.display,
      score: row.score + rule.add,
      related: uniqueList([rule.display, ...row.related.filter(tag => tag !== "半导体设备" && tag !== "半导体材料")])
    }));
}

function dedupeThemeRows(rows) {
  const byName = new Map();
  for (const row of rows) {
    const key = normalizeThemeName(row.display);
    const existing = byName.get(key);
    const normalized = { ...row, display: key };
    if (!existing || normalized.score > existing.score) byName.set(key, normalized);
  }
  return [...byName.values()];
}

function relatedTopicHint(tags) {
  const rows = uniqueList((tags || []).map(normalizeThemeName).filter(Boolean));
  if (rows.length <= 1) return "按当日板块和题材映射归类";
  return `相关分类：${rows.slice(1).join(" / ")}`;
}

function dashboardTrustGate() {
  const trust = cached("data/data-trust.json");
  if (!trust || !Array.isArray(trust.files) || trust.current_signal_date !== currentSignalDate()) return null;
  const items = [];
  for (const file of trust.files) {
    if (["invalidated", "missing"].includes(file.status)) {
      items.push(`${file.label}不可用`);
      continue;
    }
    if (file.freshness_status === "future") {
      items.push(`${file.label}超前`);
      continue;
    }
    if (file.session_relevance === "current" && file.freshness_status === "stale") {
      items.push(`${file.label}超时`);
      continue;
    }
    if (file.session_relevance === "current" && file.freshness_status === "aging") {
      items.push(`${file.label}临近超时`);
      continue;
    }
    if (file.session_relevance === "current" && file.status === "degraded") {
      items.push(`${file.label}降权`);
    }
  }
  if (!items.length) return null;
  return {
    cls: items.some(item => /不可用|超时|超前/.test(item)) ? "risk" : "warn",
    items: uniqueList(items).slice(0, 4)
  };
}

function dashboardEffectiveTimestamp() {
  return dashboardEvidenceRows()[0]?.timestamp || "";
}

function dashboardEvidenceRows() {
  // Rebuilding a derived report does not refresh its underlying market facts.
  return [["data/intraday.json", "盘中行情"], ["data/watchlist-quotes.json", "个股行情"], ["data/postmarket.json", "收盘行情"]]
    .map(([file, label]) => {
      const data = cached(file) || {};
      const rows = Array.isArray(data.indices) ? data.indices : (data.index?.a_share_indices || data.quotes || []);
      const stamps = (Array.isArray(rows) ? rows : []).map(row => row.quote_time || row.as_of).filter(Boolean);
      const raw = data.market_data_as_of || data.market_time || data.quote_as_of || stamps.sort((a,b) => parseTimestampMs(b)-parseTimestampMs(a))[0];
      return {label, timestamp: raw ? new Date(parseTimestampMs(raw)).toISOString() : ""};
    }).filter(row => row.timestamp && parseTimestampMs(row.timestamp) <= Date.now() + 120000)
    .sort((a,b) => parseTimestampMs(b.timestamp)-parseTimestampMs(a.timestamp));
}

function shanghaiClock(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Shanghai', year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now).map(p => [p.type,p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return {date, minute:Number(parts.hour)*60+Number(parts.minute), weekday:new Date(`${date}T12:00:00+08:00`).getUTCDay()};
}

function isMarketOpenDate(now = new Date()) {
  const clock = shanghaiClock(now), calendar = cached('config/cn-market-calendar.json') || {};
  if (calendar.verification_state !== 'verified' || clock.date < calendar.valid_from || clock.date > calendar.valid_to) return false;
  if ((calendar.extra_open_days || []).includes(clock.date)) return true;
  return ![0,6].includes(clock.weekday) && !(calendar.holidays || []).includes(clock.date);
}

// Only for display. Never promote the previous session into today's signal inputs.
function restDayReviewDate(now = new Date()) {
  const calendar = cached("config/cn-market-calendar.json");
  const {date} = shanghaiClock(now);
  if (calendar?.verification_state !== "verified" || !(calendar.valid_from <= date &&
      date <= calendar.valid_to) || isMarketOpenDate(now)) return "";
  for (let i=1; i<=31; i++) {
    const prior = new Date(now.getTime()-i*86400000);
    if (shanghaiClock(prior).date < calendar.valid_from) break;
    if (isMarketOpenDate(prior)) return shanghaiClock(prior).date;
  }
  return "";
}

function dashboardDecisionGate() {
  const feed = currentDecisionFeed();
  if (!feed) return null;
  const opportunities = (feed.opportunities || []).map(item => decisionFeedToRadarItem(item, "good"));
  const actionable = opportunities.filter(isActionableOpportunity);
  const downgraded = opportunities.filter(item => !isActionableOpportunity(item));
  const risks = (feed.risks || []).filter(item => ["A", "B"].includes(String(item.signal_grade || "").toUpperCase()));
  const riskFirstConflicts = (feed.conflicts || []).filter(item => item.severity === "risk_first");
  if (riskFirstConflicts.length) {
    const focus = riskFirstConflicts[0];
    return {
      riskFirst: true,
      cls: "warn",
      title: "先防守，不追新线",
      reason: plainConflictSummary(focus),
      avoid: uniqueList([
        ...riskFirstConflicts.map(item => item.theme).filter(Boolean),
        ...risks.slice(0, 3).map(item => item.title).filter(Boolean),
        "实时信号待确认"
      ])
    };
  }
  if (!actionable.length && downgraded.length) {
    return {
      riskFirst: true,
      cls: "warn",
      title: "先防守，等确认",
      reason: `现在看到的机会还缺少确认，不直接追高。${risks.length ? `先盯 ${risks.length} 条主要风险有没有收敛。` : "等核心股承接和板块扩散同时出现。"}`,
      avoid: uniqueList([
        ...risks.slice(0, 3).map(item => item.title).filter(Boolean),
        "实时信号待确认"
      ])
    };
  }
  if (/degraded|critical|blocked|invalidated/.test(String(feed.quality_gate?.status || ""))) {
    return {
      riskFirst: false,
      cls: "warn",
      title: "实时信号需确认",
      reason: userFacingText(feed.quality_gate?.summary || "核心数据需复核，机会只能按验证条件升级。"),
      avoid: []
    };
  }
  return null;
}

function plainConflictSummary(conflict) {
  const theme = conflict?.theme || "新方向";
  const evidence = Array.isArray(conflict?.evidence) ? conflict.evidence.join("；") : "";
  const isLowHardware = /低位硬件|消费电子|元件/.test(theme);
  const subject = isLowHardware ? "低位硬件、消费电子这些新线" : `${theme}`;
  const why = /轮动|首板|不能继续扩散|持续性弱|风险/.test(evidence)
    ? "有表现，但更像轮动试探，持续性还没确认"
    : "机会和风险同时出现，方向还没有走顺";
  return `${subject}${why}。先不追高。等跌停和冲板后回落的股票减少，再看领涨股能否稳住、同行能否跟涨。`;
}

function inferMarketStyle(intraday, postmarket, evening) {
  const text = [
    intraday.sentiment?.judgement,
    ...(getIntradayThemes(intraday).map(t => [trendStatus(t), t.risk, t.continuity].join(" "))),
    postmarket.review?.summary,
    postmarket.closing_auction_patch?.impact,
    ...(evening.p0_alerts || []).map(p => [p.title, p.why_p0].join(" "))
  ].filter(Boolean).join(" ");
  if (/风险|弱|退潮|压制|不支持|负反馈|下线|减持|分歧/.test(text)) {
    return { title: "分化偏防御", cls: "warn", reason: "风险词和尾盘/舆情压力占优，优先控制回撤。" };
  }
  if (/强主线|进攻|扩散|共振|修复/.test(text)) {
    return { title: "进攻观察", cls: "good", reason: "主线仍有扩散迹象，但需继续看前排承接。" };
  }
  return { title: "等待确认", cls: "neutral", reason: "缺少足够强的方向证据，降低操作频率。" };
}

function inferPositionRange(style, decisionGate = null) {
  const title = `${style?.title || ""} ${style?.reason || ""}`;
  if (decisionGate?.riskFirst || /先防守|风险优先|不追|暂无进攻|退潮|压制|负反馈/.test(title)) {
    return { range: "10%-30%", note: "跟随核心结论：先控回撤，只保留观察仓。" };
  }
  if (style?.cls === "warn" || /防御|分化|风险|弱/.test(title)) {
    return { range: "20%-40%", note: "跟随核心结论：少做弹性，等风险收敛。" };
  }
  if (style?.cls === "good" || /进攻|强主线|扩散|共振/.test(title)) {
    return { range: "50%-70%", note: "跟随核心结论：可提高参与，但仍看承接。" };
  }
  return { range: "30%-50%", note: "跟随核心结论：方向未明，保持机动。" };
}

function parseTimestampMs(value) {
  if (!value) return 0;
  const raw = String(value).trim();
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (compact) {
    const [, y, m, d, hh, mm, ss] = compact;
    return Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}+08:00`) || 0;
  }
  const slash = raw.match(/^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (slash) {
    const [, y, m, d, hh, mm, ss] = slash;
    return Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}+08:00`) || 0;
  }
  return Date.parse(raw) || 0;
}

function latestTimestamp(items) {
  return items.map(d => d?.timestamp).filter(Boolean).sort((a, b) => parseTimestampMs(b) - parseTimestampMs(a))[0] || "";
}

function currentDayData(data) {
  return data && signalDate(data.timestamp) === currentSignalDate() ? data : {};
}

function dataFreshness(timestamp) {
  if (!timestamp) return "暂无有效数据";
  const quote = parseTimestampMs(timestamp), now = new Date(), clock = shanghaiClock(now);
  if (!quote) return "时间格式待确认";
  const ms = now.getTime() - quote;
  if (ms < -120000) return "行情时间超前，待确认";
  if (shanghaiClock(new Date(quote)).date !== clock.date) return "历史行情，仅供回看";
  if (!isMarketOpenDate(now)) return "休市期间，仅供回看";
  if (clock.minute >= 900) return shanghaiClock(new Date(quote)).minute >= 900 ? "已收盘，仅供复盘" : "收盘行情等待更新";
  if (clock.minute >= 690 && clock.minute < 780 && shanghaiClock(new Date(quote)).minute >= 685) return "午间休市，上午行情";
  if (ms >= 0 && ms < 10 * 60 * 1000) return "行情已更新";
  if (ms >= 0 && ms < 20 * 60 * 1000) return "盘中行情，注意时差";
  return "行情等待更新";
}

function renderDataQualityGate() {
  const el = document.getElementById("data-quality-gate");
  if (!el) return;
  el.innerHTML = "";
}

function traderNoticeCards(report) {
  const blocked = /阻断|不可用/.test(`${report.impactTitle || ""} ${report.summary || ""} ${report.sectionDetail || ""}`);
  const stale = /上一阶段|待产出|超时|历史/.test(`${report.fileTrustDetail || ""} ${report.sectionDetail || ""} ${report.automationDetail || ""}`);
  const latest = formatUpdateTime(report.latest) || "待更新";
  if (blocked) {
    return [
      { label: "当前使用", title: "谨慎使用", detail: "盘中异动未恢复，不能作为买卖触发。", cls: "risk" },
      { label: "交易动作", title: "先控回撤", detail: "只看风险是否收敛；机会必须等核心承接和宽度确认。", cls: "risk" },
      { label: "更新时间", title: latest, detail: stale ? "部分内容是上一阶段材料" : dataFreshness(report.latest), cls: "neutral" }
    ];
  }
  if (report.cls === "neutral" || stale) {
    return [
      { label: "当前使用", title: "可看但要确认", detail: "结论可参考，动作必须等盘面验证。", cls: "neutral" },
      { label: "交易动作", title: "等确认", detail: "不追单点强势，只跟踪扩散、承接和风险收敛。", cls: "neutral" },
      { label: "更新时间", title: latest, detail: dataFreshness(report.latest), cls: "neutral" }
    ];
  }
  return [
    { label: "当前使用", title: "可正常参考", detail: "关键数据未发现阻断项。", cls: "good" },
    { label: "交易动作", title: "按信号执行", detail: "仍以验证和证伪条件控制节奏。", cls: "good" },
    { label: "更新时间", title: latest, detail: dataFreshness(report.latest), cls: "neutral" }
  ];
}

function buildDataQualityReport() {
  const audited = cached("data/quality-report.json");
  const sectionHealth = cached("data/section-health.json");
  const dataTrust = cached("data/data-trust.json");
  const coverage = cached("data/monitoring-coverage.json");
  const automation = cached("data/automation-health.json");
  if (audited?.status && audited.current_signal_date === currentSignalDate()) {
    const latest = latestTimestamp([
      cached("data/intraday.json"),
      cached("data/premarket.json"),
      cached("data/midday.json"),
      cached("data/postmarket.json"),
      cached("data/topics.json"),
      cached("data/alert.json")
    ].filter(Boolean));
    const statusMap = {
      ok: { level: "可用", cls: "good" },
      degraded: { level: "降级可用", cls: "neutral" },
      critical: { level: "谨慎使用", cls: "warn" }
    };
    const mapped = statusMap[audited.status] || statusMap.degraded;
    const issues = (audited.issues || []).map(item => userFacingText(item.message || item.code || "")).filter(Boolean);
    const impactSummary = summarizeQualityImpact(audited.counts || {});
    const degraded = (audited.issues || [])
      .filter(item => item.code === "source_degraded")
      .map(item => userFacingText(item.message || ""))
      .filter(Boolean);
    const sectionSummary = summarizeSectionHealth(sectionHealth);
    const trustSummary = summarizeDataTrust(dataTrust);
    const coverageSummary = summarizeMonitoringCoverage(coverage);
    const automationSummary = summarizeAutomationHealth(automation);
    return {
      level: mapped.level,
      cls: mapped.cls,
      latest,
      degraded,
      issues: [...automationSummary.issues, ...coverageSummary.issues, ...trustSummary.issues, ...sectionSummary.issues, ...issues],
      summary: userFacingText(audited.summary || "数据审计报告已接入"),
      impactTitle: impactSummary.title,
      impactDetail: impactSummary.detail,
      impactCls: impactSummary.cls,
      impactBadges: impactSummary.badges,
      actionPlan: audited.action_plan || [],
      sectionTitle: sectionSummary.title,
      sectionDetail: sectionSummary.detail,
      sectionCls: sectionSummary.cls,
      fileTrustTitle: trustSummary.title,
      fileTrustDetail: trustSummary.detail,
      fileTrustCls: trustSummary.cls,
      coverageTitle: coverageSummary.title,
      coverageDetail: coverageSummary.detail,
      coverageCls: coverageSummary.cls,
      automationTitle: automationSummary.title,
      automationDetail: automationSummary.detail,
      automationCls: automationSummary.cls
    };
  }
  const files = [
    ["盘中", cached("data/intraday.json")],
    ["盘前", cached("data/premarket.json")],
    ["午盘", cached("data/midday.json")],
    ["盘后", cached("data/postmarket.json")],
    ["专题", cached("data/topics.json")],
    ["异动", cached("data/alert.json")]
  ];
  const sourceHealth = cached("data/source-health.json") || {};
  const issues = [];
  const currentDate = currentSignalDate();
  files.forEach(([label, data]) => {
    if (!data) {
      issues.push(`${label}未接入`);
      return;
    }
    const ts = data.timestamp || "";
    if (!ts) issues.push(`${label}无时间戳`);
    else if (signalDate(ts) !== currentDate) issues.push(`${label}非当日数据`);
    const text = JSON.stringify(data);
    if (/\[object Object\]|undefined|None%|NaN|Infinity/.test(text)) issues.push(`${label}含异常文本`);
    if (data.source_status === "invalidated") issues.push(`${label}暂不作为触发依据`);
  });
  const degraded = Object.entries(sourceHealth.sources || {})
    .filter(([, src]) => src?.status === "degraded" || src?.status === "bad")
    .map(([name, src]) => userFacingText(src.usage || src.detail || src.note || name));
  if (sourceHealth.overall_status === "degraded" || sourceHealth.status === "degraded") {
    issues.push("数据源整体降级");
  }
  const latest = latestTimestamp(files.map(([, data]) => data).filter(Boolean));
  const critical = issues.filter(item => /异常文本|未接入/.test(item)).length;
  const stale = issues.filter(item => /非当日|无时间戳/.test(item)).length;
  if (critical) return { level: "谨慎使用", cls: "warn", latest, degraded, issues, summary: "存在异常数据，信号需二次确认" };
  if (stale || degraded.length) return { level: "谨慎使用", cls: "neutral", latest, degraded, issues, summary: "核心数据可看，但部分信号需要确认" };
  return { level: "可用", cls: "good", latest, degraded, issues, summary: "核心数据结构正常" };
}

function summarizeAutomationHealth(report) {
  if (!report || !Array.isArray(report.processes)) {
    return { title: "待接入", detail: "自动化产出心跳待生成", cls: "neutral", issues: [] };
  }
  const readiness = report.next_session_readiness;
  const bad = report.processes.filter(item => ["missing", "invalidated", "late"].includes(item.status));
  const blocking = bad.filter(item => item.blocking);
  const waiting = report.processes.filter(item => item.status === "waiting");
  const focus = [...blocking, ...bad, ...waiting].slice(0, 4);
  const readinessTitle = readiness?.status === "overdue"
    ? `${readiness.overdue_count || 0} 个跨日逾期`
    : (readiness?.status === "pending" ? "次日待产出" : "");
  const title = readinessTitle || (blocking.length
    ? `${blocking.length} 个阻断`
    : (bad.length ? `${bad.length} 个异常` : (waiting.length ? `${waiting.length} 个等待` : "产出正常")));
  const detail = readiness?.summary || report.summary || (focus.length ? focus.map(item => item.label).join(" / ") : "关键自动化产出均已到位");
  const issues = focus.map(item => {
    const action = Array.isArray(item.next_actions) && item.next_actions.length ? item.next_actions[0] : (item.action || item.status);
    return `${item.label}：${item.failure_type || item.status}，${action}`;
  });
  const readinessIssues = Array.isArray(readiness?.items)
    ? readiness.items
      .filter(item => ["pending", "overdue"].includes(item.status))
      .slice(0, 3)
      .map(item => `${item.label}：${item.action}，${item.reason}`)
    : [];
  return {
    title,
    detail,
    cls: readiness?.status === "overdue" || blocking.length ? "warn" : (readiness?.status === "pending" || bad.length || waiting.length ? "neutral" : "good"),
    issues: [...readinessIssues, ...issues]
  };
}

function summarizeQualityImpact(counts) {
  const blocking = Number(counts.blocking || 0);
  const priceReview = Number(counts.price_review || 0);
  const signalReview = Number(counts.signal_review || 0);
  const backgroundReview = Number(counts.background_review || 0);
  const reviewTotal = priceReview + signalReview;
  const badges = [
    { key: "blocking", label: "交易阻断", count: blocking, cls: blocking ? "risk" : "good" },
    { key: "price", label: "行情复核", count: priceReview, cls: priceReview ? "warn" : "good" },
    { key: "signal", label: "信号复核", count: signalReview, cls: signalReview ? "warn" : "good" },
    { key: "background", label: "背景复核", count: backgroundReview, cls: backgroundReview ? "neutral" : "good" }
  ].map(item => ({ ...item, text: `${item.label} ${item.count}` }));
  if (blocking) {
    return {
      title: `${blocking} 阻断 / ${reviewTotal} 复核`,
      detail: "阻断项不得用于交易触发；行情和信号需二次确认",
      cls: "warn",
      badges
    };
  }
  if (reviewTotal) {
    return {
      title: `${reviewTotal} 项需复核`,
      detail: "结论可看，但行情/信号需确认后升级",
      cls: "neutral",
      badges
    };
  }
  if (backgroundReview) {
    return {
      title: "仅背景复核",
      detail: `${backgroundReview} 项背景覆盖不足，不阻断交易触发`,
      cls: "good",
      badges
    };
  }
  return {
    title: "无阻断",
    detail: "未发现交易阻断或行情复核项",
    cls: "good",
    badges
  };
}

function summarizeMonitoringCoverage(report) {
  if (!report || !Array.isArray(report.blind_spots)) {
    return { title: "待接入", detail: "监测盲区待生成", cls: "neutral", issues: [] };
  }
  const critical = report.blind_spots.filter(item => item.severity === "critical");
  const warning = report.blind_spots.filter(item => item.severity === "warning");
  const info = report.blind_spots.filter(item => item.severity === "info");
  const focus = [...critical, ...warning, ...info].slice(0, 4);
  const title = critical.length ? `${critical.length} 个核心盲区` : (warning.length ? `${warning.length} 个降权盲区` : (info.length ? `${info.length} 个背景盲区` : "无明显盲区"));
  const detail = report.summary || (focus.length ? focus.map(item => item.title).join(" / ") : "核心监测链路可用");
  const issues = focus.map(item => `${item.title}：${item.fallback_action || item.conclusion}`);
  return {
    title,
    detail,
    cls: critical.length ? "warn" : (warning.length || info.length ? "neutral" : "good"),
    issues
  };
}

function summarizeDataTrust(report) {
  if (!report || !Array.isArray(report.files)) {
    return { title: "待接入", detail: "文件级可信度待生成", cls: "neutral", issues: [] };
  }
  const blocked = report.files.filter(item => ["invalidated", "missing"].includes(item.status));
  const stale = report.files.filter(item => item.status === "stale");
  const degraded = report.files.filter(item => item.status === "degraded");
  const historical = report.files.filter(item => item.session_relevance === "historical" && !["invalidated", "missing", "stale"].includes(item.status));
  const freshnessFuture = report.files.filter(item => item.freshness_status === "future");
  const freshnessBad = report.files.filter(item => item.freshness_status === "stale" && item.session_relevance === "current");
  const freshnessAging = report.files.filter(item => item.freshness_status === "aging" && item.session_relevance === "current");
  const focus = [...blocked, ...freshnessFuture, ...freshnessBad, ...degraded, ...stale, ...historical, ...freshnessAging].slice(0, 5);
  const title = blocked.length
    ? `${blocked.length} 个不可用`
    : (freshnessFuture.length ? `${freshnessFuture.length} 个时间超前 / ${degraded.length + stale.length} 个降权`
      : (freshnessBad.length ? `${freshnessBad.length} 个超时 / ${degraded.length + stale.length} 个降权`
        : (degraded.length || stale.length || historical.length || freshnessAging.length ? `${degraded.length + stale.length} 个降权 / ${historical.length} 个阶段回看` : "全部可信")));
  const detail = report.summary || (focus.length ? focus.map(item => `${item.label}:${item.use_action}`).join(" / ") : "核心数据文件可正常使用");
  const issues = focus.map(item => {
    const sessionText = item.session_action ? `；${item.session_action}` : "";
    const freshnessText = ["future", "stale", "aging"].includes(item.freshness_status) ? `；${item.freshness_action}` : "";
    const reason = ["future", "stale", "aging"].includes(item.freshness_status)
      ? item.freshness_reason
      : (item.session_relevance === "historical" && item.session_reason ? item.session_reason : (item.reason || item.status));
    return `${item.label}：${item.use_action}${sessionText}${freshnessText}，${reason}`;
  });
  return {
    title,
    detail,
    cls: blocked.length || freshnessFuture.length || freshnessBad.length ? "warn" : (degraded.length || stale.length || freshnessAging.length ? "neutral" : "good"),
    issues
  };
}

function summarizeSectionHealth(report) {
  if (!report || !Array.isArray(report.sections)) {
    return { title: "待接入", detail: "区块级健康矩阵待生成", cls: "neutral", issues: [] };
  }
  const bad = report.sections.filter(item => ["invalidated", "missing"].includes(item.status));
  const stale = report.sections.filter(item => item.status === "stale");
  const degraded = report.sections.filter(item => item.status === "degraded");
  const focus = [...bad, ...stale, ...degraded].slice(0, 4);
  const title = bad.length ? `${bad.length} 块不可用` : (stale.length || degraded.length ? `${stale.length + degraded.length} 块降权` : "全部可用");
  const detail = report.summary || (focus.length ? focus.map(item => `${item.label}:${item.action}`).join(" / ") : "核心区块可正常使用");
  const issues = focus.map(item => `${item.label}：${item.action}，${item.reason || item.status}`);
  return {
    title,
    detail,
    cls: bad.length ? "warn" : (stale.length || degraded.length ? "neutral" : "good"),
    issues
  };
}

function renderSectionHealthBadges() {
  const report = cached("data/section-health.json");
  if (!report || !Array.isArray(report.sections)) return;
  const trustBySection = sectionTrustRows();
  report.sections.forEach(section => {
    const panel = document.getElementById(`section-${section.id}`);
    if (!panel) return;
    let badge = panel.querySelector(".section-health-badge");
    if (!badge) {
      badge = document.createElement("div");
      badge.className = "section-health-badge";
      const heading = panel.querySelector("h2");
      heading?.insertAdjacentElement("afterend", badge);
    }
    const trust = trustBySection.get(section.id);
    const view = sectionBadgeView(section, trust);
    if (!view.visible) {
      badge.remove();
      return;
    }
    const cls = sectionHealthClass(view.status);
    badge.className = `section-health-badge ${cls}`;
    badge.innerHTML = `<span>${escapeHtml(view.action)}</span><b>${escapeHtml(userFacingText(view.reason))}</b>`;
  });
}

function sectionTrustRows() {
  const trust = cached("data/data-trust.json");
  const rows = Array.isArray(trust?.files) ? trust.files : [];
  const byFile = new Map(rows.map(row => [String(row.file || "").replace(/^data\//, ""), row]));
  const map = new Map();
  const sectionFiles = {
    alerts: "alert.json",
    intraday: "intraday.json",
    premarket: "premarket.json",
    midday: "midday.json",
    postmarket: "postmarket.json",
    evening: "evening-sentiment.json",
    topics: "topics.json"
  };
  Object.entries(sectionFiles).forEach(([section, file]) => {
    const row = byFile.get(file);
    if (row) map.set(section, row);
  });
  return map;
}

function sectionBadgeView(section, trust) {
  if (section.id === "alerts" && (trust?.session_relevance === "blocked" || ["invalidated", "missing"].includes(trust?.status))) {
    return {
      visible: false,
      status: trust.status || "invalidated",
      action: "等待有效异动",
      reason: "异动区只展示有效的题材/个股变化。"
    };
  }
  if (trust?.freshness_status === "future") {
    return {visible: true, status: 'degraded', action: '时间待核对', reason: '资料时间晚于当前时间，暂不作为已确认依据。'};
  }
  if (section.id === 'premarket' && trust?.freshness_status === 'pending') {
    return {visible: true, status: 'degraded', action: trust.session_action || '预案已备好，等待确认', reason: trust.session_reason || '预案仍需竞价和开盘验证。'};
  }
  if (trust?.session_relevance === "upcoming") {
    return {
      visible: true,
      status: "stale",
      action: "今日待更新",
      reason: `${trust.label || section.label || "该区块"}尚未到今日产出时间，先看上一阶段结论。`
    };
  }
  if (trust?.session_relevance === "blocked" || ["invalidated", "missing"].includes(trust?.status)) {
    return {
      visible: true,
      status: trust.status || "invalidated",
      action: "暂不触发",
      reason: traderBlockReason(trust.reason || section.reason || "该区块当前不可用")
    };
  }
  return {
    visible: false,
    status: section.status,
    action: section.action || section.status || "待确认",
    reason: section.reason || "区块状态待确认"
  };
}

function traderBlockReason(text) {
  const value = String(text || "");
  if (/盘中异动|alert|污染|行情源/.test(value)) {
    return "盘中异动提醒暂不可作为买卖触发，改看盘中全景、涨跌停宽度和观察池验证。";
  }
  return userFacingText(value);
}

function sectionHealthClass(status) {
  if (status === "ok") return "ok";
  if (status === "invalidated" || status === "missing") return "bad";
  if (status === "stale") return "stale";
  return "degraded";
}

function renderOpportunityRiskRadar() {
  const el = document.getElementById("opportunity-risk-radar");
  if (!el) return;
  const radar = buildOpportunityRiskRadar();
  const brief = renderDecisionBrief(radar.decisionBrief);
  el.innerHTML = `${brief}<div class="radar-grid">
    <div class="radar-column">
      <div class="radar-head"><b>可跟踪机会</b><span>${radar.opportunities.length ? "能改变结论的正向线索" : "暂无高置信机会"}</span></div>
      ${radar.opportunities.length ? radar.opportunities.map(renderRadarItem).join("") : '<div class="empty-sm">等待主线扩散或观察池个股确认</div>'}
    </div>
    <div class="radar-column">
      <div class="radar-head"><b>暂不碰原因</b><span>${radar.risks.length ? "解释为什么先回避" : "暂无新增风险"}</span></div>
      ${radar.risks.length ? radar.risks.map(renderRadarItem).join("") : '<div class="empty-sm">等待跌停/尾盘/舆情信号</div>'}
    </div>
    <div class="radar-column">
      <div class="radar-head"><b>改变判断的信号</b><span>满足后才调整今日结论</span></div>
      ${radar.verifications.length ? radar.verifications.map(renderRadarItem).join("") : '<div class="empty-sm">暂无验证条件</div>'}
    </div>
  </div>`;
}

function renderSignalQueue(queue) {
  if (!queue) return "";
  const groups = [
    ["可用机会", queue.active_opportunities || [], "good"],
    ["风险优先", queue.trackable_risks || [], "risk"],
    ["只做验证", queue.verification_queue || [], "watch"],
    ["禁用直用", queue.disabled_signals || [], "blocked"]
  ];
  const html = groups.map(([label, items, cls]) => {
    const body = items.length
      ? items.slice(0, 3).map(item => `<span><b>${escapeHtml(item.title || "未命名")}</b><em>${escapeHtml(item.grade || "-")}级 · ${escapeHtml(item.use_action || "")}</em></span>`).join("")
      : "<span><b>暂无</b><em>等待新信号</em></span>";
    return `<div class="signal-queue-group ${cls}"><label>${label}</label>${body}</div>`;
  }).join("");
  return `<div class="signal-queue">
    <div class="signal-queue-head"><b>信号可用性</b><span>${escapeHtml(queue.summary || "按可用性拆分信号队列")}</span></div>
    <div class="signal-queue-grid">${html}</div>
  </div>`;
}

function renderRadarItem(item) {
  const tone = item.tone || "neutral";
  const tags = (item.tags || []).slice(0, 4).map(tag => `<span>${escapeHtml(userFacingText(tag))}</span>`).join("");
  const gradeClass = `grade-${String(item.signalGrade || "C").toLowerCase()}`;
  const displayDetail = value => Array.isArray(value)
    ? userFacingList(value).join("；")
    : userFacingText(value);
  const details = [
    item.nextAction ? ["动作", item.nextAction] : null,
    item.evidence ? ["依据", item.evidence.slice(0, 2)] : null,
    item.watchNext ? ["盯盘", item.watchNext.slice(0, 2)] : null,
    item.invalidation ? ["作废", item.invalidation] : null
  ].filter(Boolean).map(([label, value]) => `<div class="radar-detail ${label === "动作" ? "action" : ""}"><span>${label}</span><b>${escapeHtml(displayDetail(value))}</b></div>`).join("");
  return `<div class="radar-item ${tone}">
    <div class="radar-item-head">
      <b>${escapeHtml(userFacingText(item.title))}</b>
      <em class="${gradeClass}">${escapeHtml(traderSignalLabel(item))}</em>
    </div>
    <div class="radar-reason">${escapeHtml(userFacingText(item.reason))}</div>
    ${details}
    ${tags ? `<div class="topic-related">${tags}</div>` : ""}
  </div>`;
}

function traderSignalLabel(item) {
  const text = `${item.useAction || ""} ${item.confidence || ""} ${item.tone || ""}`;
  if (/risk|风险|回撤|不可|禁用/.test(text)) return "风险";
  if (/仅复核|等待|验证|候选|low|低/.test(text)) return "待确认";
  if (/降权|谨慎/.test(text)) return "谨慎";
  if (/可跟踪|high|强/.test(text)) return "可跟踪";
  return item.confidence || "观察";
}

function buildOpportunityRiskRadar() {
  const feed = currentDecisionFeed();
  if (feed) {
    const coverage = monitoringCoverageRadarItems();
    const opportunityItems = (feed.opportunities || []).map(item => decisionFeedToRadarItem(item, "good"));
    const actionableOpportunities = opportunityItems.filter(isActionableOpportunity);
    const downgradedOpportunities = opportunityItems.filter(item => !isActionableOpportunity(item));
    return {
      gate: radarGateFromFeed(feed, actionableOpportunities, downgradedOpportunities),
      decisionBrief: feed.decision_brief,
      signalQueue: feed.signal_queue,
      observationCoverage: feed.observation_coverage,
      conflicts: (feed.conflicts || []).map(decisionConflictToRadarItem),
      opportunities: actionableOpportunities.slice(0, 6),
      risks: dedupeRadarItems([
        ...coverage.risks,
        ...(feed.risks || []).map(item => decisionFeedToRadarItem(item, "risk"))
      ]).slice(0, 8),
      verifications: dedupeRadarItems([
        ...coverage.verifications,
        ...downgradedOpportunities.map(downgradedOpportunityToVerification),
        ...(feed.verifications || []).map(item => decisionFeedToRadarItem(item, "neutral"))
      ]).slice(0, 7)
    };
  }
  const intraday = cached("data/intraday.json") || {};
  const postmarket = cached("data/postmarket.json") || {};
  const midday = cached("data/midday.json") || {};
  const topics = cached("data/topics.json") || {};
  const watchlistSignals = buildWatchlistSignalRows();
  const themes = [
    ...getIntradayThemes(intraday),
    ...(Array.isArray(postmarket.hotspots) ? postmarket.hotspots : []),
    ...(Array.isArray(topics.topics) ? topics.topics : [])
  ].filter(Boolean);
  const strongThemes = dedupeRadarItems(themes
    .filter(isPriorityTheme)
    .map(theme => ({
      title: themeDisplayName(theme),
      reason: radarThemeReason(theme),
      confidence: radarConfidence(theme, "opportunity"),
      tone: "good",
      tags: themeSubDirections(theme)
    })));
  const riskThemes = dedupeRadarItems(themes
    .filter(isAvoidTheme)
    .map(theme => ({
      title: themeDisplayName(theme),
      reason: radarThemeRisk(theme),
      confidence: radarConfidence(theme, "risk"),
      tone: "risk",
      tags: themeSubDirections(theme)
    })));
  const strongStocks = watchlistSignals
    .filter(item => item.signal.tone === "strong")
    .slice(0, 4)
    .map(item => ({
      title: displayStockName(item.name),
      reason: `${item.signal.reason}；${item.signal.badge || "强势待验证"}`,
      confidence: "观察池强信号",
      tone: "good",
      tags: [stockProfileLabel(item)].filter(Boolean)
    }));
  const weakStocks = watchlistSignals
    .filter(item => item.signal.tone === "weak")
    .slice(0, 4)
    .map(item => ({
      title: displayStockName(item.name),
      reason: `${item.signal.reason}；${item.signal.badge || "风险待验证"}`,
      confidence: "观察池风险",
      tone: "risk",
      tags: [stockProfileLabel(item)].filter(Boolean)
    }));
  const breadthRisk = marketBreadthRisk(intraday, postmarket);
  const verifications = [
    ...verificationItems(intraday, midday, postmarket),
    ...strongThemes.slice(0, 2).map(item => ({
      title: `${item.title}能否升级`,
      reason: "看核心个股是否同步强于ETF、后排是否扩散、尾盘是否承接。",
      confidence: "盘中验证",
      tone: "neutral",
      tags: item.tags
    }))
  ];
  return {
    gate: null,
    decisionBrief: null,
    observationCoverage: null,
    conflicts: [],
    opportunities: [...strongStocks, ...strongThemes].slice(0, 6),
    risks: [...(breadthRisk ? [breadthRisk] : []), ...weakStocks, ...riskThemes].slice(0, 7),
    verifications: dedupeRadarItems(verifications).slice(0, 6)
  };
}

function renderDecisionBrief(brief) {
  if (!brief) return "";
  const upgrades = (brief.upgrade_watch || []).slice(0, 2).map(item => `<em>${escapeHtml(item)}</em>`).join("");
  const risks = (brief.risk_focus || []).slice(0, 3).map(item => `<b>${escapeHtml(item)}</b>`).join("");
  const cls = /风险|回撤|无明确/.test(String(brief.stance || "")) ? "risk" : (/等待|验证/.test(String(brief.stance || "")) ? "watch" : "good");
  return `<div class="radar-brief ${cls}">
    <div class="radar-brief-main">
      <span>判断依据</span>
      <b>${escapeHtml(brief.stance || "等待确认")}</b>
      <p>${escapeHtml(brief.action || "只按验证条件跟踪，不生成交易指令。")}</p>
    </div>
    <div class="radar-brief-side">
      ${risks ? `<div><label>主要压力</label>${risks}</div>` : ""}
      ${upgrades ? `<div><label>会改变判断</label>${upgrades}</div>` : ""}
    </div>
  </div>`;
}

function renderObservationCoverage(coverage) {
  if (!coverage) return "";
  const statusClass = coverage.status === "active" ? "good" : (coverage.status === "independent" ? "watch" : "risk");
  const active = Number(coverage.active_market_count || 0);
  const independent = Number(coverage.independent_count || 0);
  const inherited = Number(coverage.topic_inherited_count || 0);
  const titles = Array.isArray(coverage.active_titles) && coverage.active_titles.length
    ? `<em>${coverage.active_titles.slice(0, 3).map(escapeHtml).join(" / ")}</em>`
    : "<em>暂无非预设新线，继续等待盘面扫描确认</em>";
  return `<div class="radar-observation ${statusClass}">
    <div><span>主动观察覆盖</span><b>${escapeHtml(coverage.summary || "主动观察覆盖待生成")}</b>${titles}</div>
    <p>主动扫描 ${active} · 独立观察 ${independent} · 专题继承 ${inherited}</p>
  </div>`;
}

function renderRadarConflicts(conflicts) {
  if (!conflicts.length) return "";
  return `<div class="radar-conflicts">
    <div class="radar-conflicts-head"><b>冲突校验</b><span>同一主线多空信号统一口径</span></div>
    ${conflicts.slice(0, 3).map(item => `<div class="radar-conflict ${escapeHtml(item.severity || "watch")}">
      <b>${escapeHtml(item.theme)}</b>
      <span>${escapeHtml(item.verdict)}</span>
      <em>${escapeHtml(item.action)}</em>
    </div>`).join("")}
  </div>`;
}

function decisionConflictToRadarItem(item) {
  return {
    theme: item.theme || "未命名主线",
    verdict: item.verdict || "等待确认",
    severity: item.severity || "watch",
    action: item.action || "只做验证，不直接升级。",
    evidence: item.evidence || []
  };
}

function radarGateFromFeed(feed, actionableOpportunities, downgradedOpportunities) {
  const risks = Array.isArray(feed.risks) ? feed.risks : [];
  const highRiskCount = risks.filter(item => ["A", "B"].includes(String(item.signal_grade || "").toUpperCase())).length;
  const qualityStatus = feed.quality_gate?.status || "";
  if (!actionableOpportunities.length && downgradedOpportunities.length) {
    return {
      cls: "risk",
      label: "当前判断",
      title: "先防守，等确认",
      detail: `当前机会只观察，不追高。${highRiskCount ? `先看 ${highRiskCount} 条主要风险是否收敛。` : "等核心股承接和板块扩散同时出现。"}`
    };
  }
  if (/degraded|critical|blocked|invalidated/.test(String(qualityStatus))) {
    return {
      cls: "warn",
      label: "当前判断",
      title: "信号需确认",
      detail: "部分实时信号暂不稳定，机会只按盘面验证条件升级。"
    };
  }
  return {
    cls: "good",
    label: "当前判断",
    title: "存在可跟踪机会",
    detail: "仍需按证据、验证和证伪条件执行。"
  };
}

function monitoringCoverageRadarItems() {
  const coverage = cached("data/monitoring-coverage.json");
  if (!coverage || !Array.isArray(coverage.blind_spots)) {
    return { risks: [], verifications: [] };
  }
  const currentDate = currentSignalDate();
  const coverageDate = coverage.current_signal_date || signalDate(coverage.timestamp);
  if (coverageDate && coverageDate !== currentDate) {
    return { risks: [], verifications: [] };
  }
  const important = coverage.blind_spots
    .filter(item => item && ["critical", "warning"].includes(item.severity))
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  const traderCoverageTitle = item => /异动|alert/i.test(`${item.title || ""} ${item.source_files || ""}`)
    ? "盘中异动提醒暂不可用"
    : (item.impact || item.title || "实时信号需确认");
  const risks = important.map(item => ({
    title: traderCoverageTitle(item),
    reason: item.conclusion || "",
    confidence: item.severity === "critical" ? "风险" : "待确认",
    tone: "risk",
    tags: uniqueList(["信号待确认", ...(item.impacted_decisions || []).slice(0, 2)]).slice(0, 5),
    evidence: (item.evidence || []).slice(0, 2),
    watchNext: (item.fallback_checks || item.impacted_decisions || []).slice(0, 3),
    invalidation: item.fallback_action,
    sources: (item.source_files || []).map(sourceShortName),
    signalGrade: item.severity === "critical" ? "A" : "B",
    signalScore: item.severity === "critical" ? 95 : 72,
    useAction: item.severity === "critical" ? "优先处理" : "谨慎观察",
    useReasons: ["自动监测断点", "影响盘中决策", "已给替代观察"]
  }));
  const verifications = important.slice(0, 3).map(item => ({
    title: `${traderCoverageTitle(item)}的替代观察`,
    reason: item.fallback_action || item.conclusion || "",
    confidence: "替代验证",
    tone: "neutral",
    tags: uniqueList(["替代观察", ...(item.impacted_decisions || []).slice(0, 2)]).slice(0, 5),
    evidence: (item.impacted_decisions || []).slice(0, 2),
    watchNext: (item.fallback_checks || (item.fallback_action ? [item.fallback_action] : [])).slice(0, 4),
    invalidation: "实时提醒恢复，且页面不再提示该风险。",
    sources: (item.source_files || []).map(sourceShortName),
    signalGrade: "B",
    signalScore: 70,
    useAction: "等待确认",
    useReasons: ["替代观察动作", "可证伪"]
  }));
  return { risks, verifications };
}

function severityRank(severity) {
  return { info: 1, warning: 2, critical: 3 }[severity] || 0;
}

function currentDecisionFeed() {
  const feed = cached("data/decision-feed.json");
  if (!feed || typeof feed !== "object") return null;
  const feedDate = feed.current_signal_date || signalDate(feed.timestamp);
  if (feedDate && feedDate !== currentSignalDate()) return null;
  if (!Array.isArray(feed.opportunities) && !Array.isArray(feed.risks) && !Array.isArray(feed.verifications)) return null;
  return feed;
}

function decisionFeedToRadarItem(item, fallbackTone) {
  const evidence = (item.evidence || []).filter(Boolean);
  const watchNext = (item.watch_next || []).filter(Boolean);
  const sources = (item.source_files || []).filter(Boolean);
  return {
    title: item.title || "未命名信号",
    reason: item.conclusion || "",
    confidence: confidenceLabel(item.confidence),
    tone: item.tone || fallbackTone || "neutral",
    tags: uniqueList([...(item.tags || []), ...sources.map(sourceShortName)]).slice(0, 5),
    evidence: evidence.slice(0, 2),
    watchNext: watchNext.slice(0, 1),
    invalidation: item.invalidation,
    sources: sources.map(sourceShortName),
    qualityFlags: (item.quality_flags || []).slice(0, 3),
    triggerReason: item.trigger_reason,
    signalGrade: item.signal_grade,
    signalScore: item.signal_score,
    useAction: item.use_action,
    useReasons: (item.use_reasons || []).slice(0, 4),
    discoveryType: item.discovery_type,
    evidenceScore: item.evidence_score,
    missingEvidence: (item.missing_evidence || []).slice(0, 4),
    nextAction: item.next_action,
    upgradeRank: item.upgrade_rank,
    upgradePriority: item.upgrade_priority,
    upgradeCondition: item.upgrade_condition,
    observationSource: item.observation_source,
    independentObservation: item.independent_observation,
    sourceTrust: radarSourceTrustSummary(sources)
  };
}

function radarSourceTrustSummary(sources) {
  if (!sources.length) return "";
  const trust = cached("data/data-trust.json");
  const rows = Array.isArray(trust?.files) ? trust.files : [];
  const byFile = new Map(rows.map(row => [String(row.file || "").replace(/^data\//, ""), row]));
  return sources.slice(0, 3).map(source => {
    const normalized = String(source || "").replace(/^data\//, "");
    const row = byFile.get(normalized);
    if (!row) return systemSourceTrustSummary(normalized);
    const action = trustActionShort(row.use_action || row.status);
    const phase = trustPhaseShort(row.session_relevance);
    return `${row.label || sourceShortName(source)}:${action}/${phase}`;
  }).join("；");
}

function systemSourceTrustSummary(source) {
  const normalized = String(source || "").replace(/^data\//, "");
  const systemSources = {
    "quality-report.json": ["质量报告", cached("data/quality-report.json")?.status],
    "source-health.json": ["数据源健康", cached("data/source-health.json")?.overall_status || cached("data/source-health.json")?.status],
    "build-report.json": ["构建报告", cached("data/build-report.json")?.status],
    "smoke-report.json": ["静态门禁", cached("data/smoke-report.json")?.status],
    "runtime-smoke-report.json": ["运行时门禁", cached("data/runtime-smoke-report.json")?.status],
    "automation-health.json": ["自动化心跳", cached("data/automation-health.json")?.overall_status || cached("data/automation-health.json")?.status],
    "monitoring-coverage.json": ["监测盲区", cached("data/monitoring-coverage.json")?.status],
    "section-health.json": ["区块健康", cached("data/section-health.json")?.overall_status || cached("data/section-health.json")?.status]
  };
  const row = systemSources[normalized];
  if (!row) return `${sourceShortName(source)}:未纳入可信矩阵`;
  return `${row[0]}:${systemStatusShort(row[1])}/当前`;
}

function systemStatusShort(value) {
  const text = String(value || "");
  if (/critical|blocked|invalidated|missing|blind_spot/.test(text)) return "不可用";
  if (/degraded|warning/.test(text)) return "降权";
  if (/ok|trusted/.test(text)) return "正常";
  return text || "待确认";
}

function trustActionShort(value) {
  const text = String(value || "");
  if (/仅作预案|预案已备好/.test(text)) return "预案待确认";
  if (/等待|不可|重产|修复/.test(text)) return "不可用";
  if (/降权/.test(text)) return "降权";
  if (/正常|trusted/.test(text)) return "正常";
  if (/stale|过期/.test(text)) return "过期";
  return text || "待确认";
}

function trustPhaseShort(value) {
  return {
    current: "当前",
    historical: "阶段回看",
    background: "背景",
    upcoming: "等待对应阶段",
    blocked: "阻断"
  }[value] || value || "未知";
}

function isActionableOpportunity(item) {
  const grade = String(item.signalGrade || "").toUpperCase();
  const action = String(item.useAction || "");
  const confidence = String(item.confidence || "");
  const blocked = /仅复核|降权|等待|低|low|不可|候选/.test(`${action} ${confidence}`);
  return ["A", "B"].includes(grade) && !blocked;
}

function downgradedOpportunityToVerification(item) {
  return {
    ...item,
    title: `${item.title}候选验证`,
    tone: "neutral",
    confidence: item.confidence || "候选待验证",
    reason: item.reason || "机会证据不足，先转入验证队列。",
    triggerReason: item.triggerReason || "降权候选触发：证据或数据质量不足，先转入验证队列。",
    watchNext: item.watchNext?.length ? item.watchNext : ["等待板块扩散、核心承接和数据质量恢复后再升级。"],
    nextAction: item.nextAction || (item.watchNext?.[0] || "等待板块扩散、核心承接和数据质量恢复后再升级。"),
    invalidation: item.invalidation || "风险项不收敛或核心股不放量承接，则不升级为机会。",
    useAction: "等待确认",
    useReasons: uniqueList([...(item.useReasons || []), "C/D级机会不进入机会栏", "先验证再升级"])
  };
}

function discoveryTypeLabel(value) {
  return {
    active_market_scan: "主动盘面扫描",
    active_stock_scan: "主动个股扫描",
    postmarket_theme_scan: "盘后主线扫描",
    postmarket_risk_scan: "盘后风险扫描",
    topic_watch_scan: "专题观察继承",
    risk_guardrail: "风控兜底",
    verification_queue: "待验证队列",
    theme_shift_scan: "主线变化扫描",
    derived_signal: "模型派生"
  }[value] || String(value || "模型派生");
}

function confidenceLabel(value) {
  const map = {
    high: "高置信",
    medium: "中置信",
    low: "低置信",
    actionable: "可验证"
  };
  return map[value] || value || "观察";
}

function sourceShortName(source) {
  const normalized = String(source || "").replace(/^data\//, "").replace(/\.json$/, "");
  const labels = {
    "source-health": "数据源",
    "quality-report": "数据提示",
    "data-trust": "数据状态",
    "decision-feed": "机会风险",
    "monitoring-coverage": "替代观察",
    "automation-health": "更新时间",
    "section-health": "区块状态"
  };
  return labels[normalized] || normalized;
}

function buildWatchlistSignalRows() {
  const wl = cached("config/watchlist.json") || {};
  const signals = collectSignalText();
  return (wl.watch_only?.stocks || [])
    .map(stock => ({ ...stock, signal: stockSignal(stock, signals, "watch_only") }))
    .sort((a, b) => (b.signal.score || 0) - (a.signal.score || 0));
}

function radarThemeReason(theme) {
  const parts = [
    trendStatus(theme),
    theme.continuity,
    theme.reason,
    ...(Array.isArray(theme.evidence) ? theme.evidence : []),
    theme.note
  ].filter(Boolean);
  return parts.join("；") || "主线强度有待盘中继续确认";
}

function radarThemeRisk(theme) {
  const parts = [
    trendStatus(theme),
    theme.risk,
    theme.continuity,
    theme.note,
    ...(Array.isArray(theme.evidence) ? theme.evidence : [])
  ].filter(Boolean);
  return parts.join("；") || "风险线需观察是否扩散";
}

function radarConfidence(theme, mode) {
  const text = JSON.stringify(theme);
  if (/涨停|封板|证据|evidence|尾盘|成交|放量/.test(text)) return mode === "risk" ? "证据风险" : "证据支持";
  if (/观察|待验证|分化/.test(text)) return "待验证";
  return "模型推断";
}

function marketBreadthRisk(intraday, postmarket) {
  const s = intraday.sentiment || {};
  const idx = postmarket.index || {};
  const down5 = Number(idx["跌幅5%以上"] || postmarket.market_breadth?.down5_count || 0);
  const limitDown = Number(s.limit_down_count || idx["跌停"] || 0);
  const broken = Number(s.broken_limit_count || idx["炸板"] || 0);
  if (down5 >= 500 || limitDown >= 20 || broken >= 25) {
    return {
      title: "全市场亏钱效应",
      reason: `跌5%以上${down5 || "-"}只，跌停${limitDown || "-"}只，炸板${broken || "-"}只；强线不能外推成全面进攻。`,
      confidence: "高优先级风险",
      tone: "risk",
      tags: ["仓位", "回撤"]
    };
  }
  return null;
}

function verificationItems(intraday, midday, postmarket) {
  return uniqueList([
    ...arrayTextItems(intraday.actions),
    ...arrayTextItems(midday.afternoon_watch),
    ...arrayTextItems(postmarket.next_day_watch),
    ...arrayTextItems(postmarket.closing_auction_patch?.watch_next_day)
  ]).slice(0, 5).map(text => ({
    title: "验证条件",
    reason: text,
    confidence: "可证伪",
    tone: /风险|跌停|弱|回落|低开/.test(text) ? "risk" : "neutral",
    tags: positiveRelatedTopicTags(text)
  }));
}

function dedupeRadarItems(items) {
  const seen = new Set();
  return (items || []).filter(item => {
    const key = item.title;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function uniqueList(items) {
  return Array.from(new Set((items || []).filter(Boolean).map(v => String(v).trim()).filter(Boolean)));
}

function relatedTopicTags(...parts) {
  const text = parts.flat().filter(Boolean).join(" ");
  const groups = [
    { name: "科技硬件链", re: /半导体|设备|材料|CPO|光模块|存储|HBM|PCB|电子布|封装|硅片|算力|芯片|北方|中微|华海|安集|雅克|澜起|兆易|中际|新易盛|沪电|胜宏/ },
    { name: "机器人/工业自动化", re: /机器人|工业自动化|通用设备|自动化设备|减速器|伺服|控制器|机器视觉|步科|绿的|埃斯顿|中大力德|双环|拓斯达|汇川|奥普特/ },
    { name: "创新药/CRO", re: /医药|化学制药|创新药|原料药|制剂|CRO|恒瑞|科伦|普洛|九典|金城|赛托|共同药业|广生堂|艾力斯|百济|诺诚|荣昌/ },
    { name: "金融/消费权重", re: /券商|证券|保险|白酒|酒|畜牧|银行|地产|中字头|权重|中信证券|国泰海通|东方财富|平安|茅台|五粮液|牧原|温氏/ },
    { name: "回避/降级集合", re: /风险|回避|降级|光伏|逆变器|功率半导体|SiC|第三代半导体|新能源出海|AIDC电源|暴跌|减持|监管|澄清/ }
  ];
  const matched = groups.filter(g => g.re.test(text)).map(g => g.name);
  return uniqueList(matched).slice(0, 5);
}

function positiveRelatedTopicTags(...parts) {
  return relatedTopicTags(...parts).filter(tag => tag !== "回避/降级集合");
}

function extractStocks(item) {
  if (!item || typeof item === "string") return [];
  return (item.stocks || item.leaders || item.representatives || [])
    .map(s => typeof s === "string" ? s : s.name || s.symbol)
    .filter(Boolean);
}

function allWatchlistStocks() {
  const wl = cached("config/watchlist.json") || {};
  return ["small_deng", "old_deng", "watch_only"].flatMap(key =>
    (wl[key]?.stocks || []).map(stock => ({ ...stock, pool: key }))
  );
}

function buildPersonalWatchTargets(theme, alertStocks = []) {
  if (!theme) return { stocks: [], source: "待确认", note: "等待强主线出现" };
  const themeName = trendName(theme);
  const themeStocks = extractStocks(theme);
  const keywords = uniqueList([
    themeName,
    ...themeName.split(/[\\/、,，\s-]+/),
    ...themeStocks
  ]).filter(k => k.length >= 2);
  const poolHits = allWatchlistStocks().filter(stock => {
    const tags = stock.tags || [];
    const hay = [stock.name, stock.code, stock.source, ...tags].filter(Boolean).join(" ");
    return keywords.some(k => hay.includes(k)) || themeStocks.includes(stock.name);
  });
  const personal = uniqueList(poolHits.map(s => s.name)).slice(0, 5);
  if (personal.length) {
    return { stocks: personal, source: "个人池", note: `匹配${themeName}` };
  }
  const market = uniqueList([...themeStocks, ...alertStocks]).slice(0, 5);
  return { stocks: market, source: "市场样本", note: "未命中个人池，只作强线样本观察" };
}

function buildDashboardStockPicks(strongThemes, riskThemes, mode, alertStocks = []) {
  const wl = cached("config/watchlist.json") || {};
  const personalStocks = wl.watch_only?.stocks || [];
  const signals = collectSignalText();
  const themes = mode === "risk" ? riskThemes : strongThemes;
  const rows = personalStocks
    .map(stock => {
      const signal = stockSignal(stock, signals, "watch_only");
      const theme = bestMatchedThemeForStock(stock, themes);
      return { stock, signal, theme, reason: dashboardStockPickReason(stock, signal, theme, mode) };
    })
    .filter(row => mode === "risk" ? isDashboardRiskPick(row) : isDashboardStrongPick(row))
    .sort((a, b) => (b.signal.score || 0) - (a.signal.score || 0))
    .slice(0, 5)
    .map(row => ({ name: `${displayStockName(row.stock.name || row.stock.code)}${row.stock.code ? ` ${String(row.stock.code).toUpperCase()}` : ''}`, reason: row.reason }));

  if (rows.length) return { rows, source: "个人池" };

  if (mode === "strong" && strongThemes.length) {
    const theme = strongThemes[0];
    const themeName = themeDisplayName(theme);
    const marketRows = uniqueList([...extractStocks(theme), ...alertStocks])
      .slice(0, 5)
      .map(name => ({ name: displayStockName(name), reason: `${themeName}强线样本` }));
    if (marketRows.length) return { rows: marketRows, source: "市场样本" };
  }

  return { rows: [], source: mode === "risk" ? "个人池" : "待确认" };
}

function buildRiskFirstVerificationPicks(avoid = new Set()) {
  const feed = currentDecisionFeed() || {};
  const brief = feed.decision_brief || {};
  const queue = feed.signal_queue || {};
  const candidates = [
    ...arrayTextItems((queue.verification_queue || []).map(item => `${item.title || item.name || ""}：${item.reason || item.next_action || item.use_action || ""}`)),
    ...arrayTextItems(brief.upgrade_watch),
    ...arrayTextItems(brief.verification_focus)
  ];
  const rows = groupedVerificationRows(candidates.map(text => verificationRowFromText(text)))
    .filter(q => !avoid.has(q.name) && !/验证条件|核验|数据源|行情时间/.test(q.name)).slice(0, 2);
  return { rows, source: "验证清单" };
}

function groupedVerificationRows(rows) {
  const byReason = new Map();
  const seenName = new Set();
  rows
    .filter(row => row.name && row.reason)
    .forEach(row => {
      const reasonKey = verificationReasonKey(row.reason);
      if (!reasonKey) return;
      if (!byReason.has(reasonKey)) {
        byReason.set(reasonKey, { names: [], reason: row.reason });
      }
      const group = byReason.get(reasonKey);
      if (!seenName.has(row.name)) {
        group.names.push(row.name);
        seenName.add(row.name);
      }
      if (row.reason.length < group.reason.length) group.reason = row.reason;
    });
  return Array.from(byReason.values())
    .map(group => ({
      name: group.names.slice(0, 3).join(" / "),
      reason: group.reason
    }))
    .filter(row => row.name && row.reason);
}

function verificationReasonKey(reason) {
  return String(reason || "")
    .replace(/数据质量恢复或二次行情源确认前，不升级为可用机会。?/g, "")
    .replace(/[。；;\s]/g, "")
    .trim();
}

function verificationRowFromText(text) {
  const cleaned = String(text || "")
    .replace(/^#\d+\s*/, "")
    .replace(/^主线变化[：:]/, "")
    .replace(/^新线观察[：:]/, "")
    .replace(/^(?:待触发|盘中追踪)[：:｜|\s]*/, "")
    .replace(/^(?:待触发|盘中追踪)[：:｜|\s]*/, "")
    .trim();
  const [namePart, ...rest] = cleaned.split(/[：:]/);
  const name = normalizeThemeName((namePart || "验证条件").split(" / ")[0]);
  const reason = cleanVerificationReason(rest.join("：") || cleaned);
  return { name, reason };
}

function cleanVerificationReason(text) {
  return String(text || "")
    .replace(/数据质量恢复或二次行情源确认前，不升级为可用机会。?/g, "")
    .replace(/。+[；;]+/g, "。")
    .replace(/[；;]{2,}/g, "；")
    .replace(/医药修复链/g, "创新药/CRO")
    .replace(/老登风格切换/g, "金融/消费权重")
    .replace(/[；;\s]+$/g, "")
    .trim() || "只验证，不直接追高";
}

function isDashboardStrongPick(row) {
  if (!row.theme) return false;
  return row.signal?.tone === "strong" && (row.signal.score || 0) >= 70;
}

function isDashboardRiskPick(row) {
  const signal = row.signal || {};
  const text = [signal.reason, signal.badge, signal.volumeBadge].join(" ");
  if (signal.tone !== "weak") return false;
  if (/事件风险|硬风险|跌停|大跌|破位|降级/.test(text)) return true;
  return Boolean(row.theme) && (signal.score || 0) >= 85;
}

function bestMatchedThemeForStock(stock, themes) {
  return (themes || []).find(theme => stockMatchesTheme(stock, theme)) || null;
}

function stockMatchesTheme(stock, theme) {
  if (!stock || !theme) return false;
  const stockName = displayStockName(stock.name || "");
  const themeStocks = extractStocks(theme).map(displayStockName);
  if (stockName && themeStocks.includes(stockName)) return true;
  const keywords = uniqueList([
    trendName(theme),
    themeDisplayName(theme),
    ...themeSubDirections(theme),
    ...themeStocks
  ]
    .flatMap(value => String(value || "").split(/[\\/、,，\s-]+/))
    .filter(value => value.length >= 2));
  const stockText = [
    stockName,
    stock.code,
    stock.source,
    stockProfileLabel(stock),
    ...(stock.tags || []),
    ...inferredStockTags(stock)
  ].filter(Boolean).join(" ");
  return keywords.some(keyword => stockText.includes(keyword));
}

function dashboardStockPickReason(stock, signal, theme, mode) {
  const themeLabel = dashboardStockThemeLabel(stock, theme);
  const signalLabel = signal?.badge || signal?.reason || pctBadge(signal?.changePct);
  if (mode === "risk") {
    return `${themeLabel}，${signalLabel || "风险信号"}`;
  }
  return `${themeLabel}，${signalLabel || "个股走强"}`;
}

function dashboardStockThemeLabel(stock, theme) {
  const profile = stockProfileLabel(stock);
  const themeLabel = theme ? themeDisplayName(theme) : "";
  if (/半导体/.test(themeLabel) && /封装|封测/.test(profile)) return profile;
  if (/半导体/.test(themeLabel) && /硅片|硅材料/.test(profile)) return profile;
  if (/半导体/.test(themeLabel) && /设备/.test(profile)) return profile;
  return themeLabel || profile || "待确认方向";
}

function dashboardPickMain(picks, fallback) {
  const first = picks?.rows?.[0];
  if (!first) return fallback;
  return userFacingText(first.name);
}

function dashboardPickDetail(picks, fallback) {
  const rows = (picks?.rows || []);
  if (!rows.length) return fallback;
  return rows.map((row, index) => userFacingText(index ? `${row.name}：${row.reason}` : row.reason)).filter(Boolean).join("；");
}

function dashboardRiskFirstPickDetail(picks) {
  return userFacingText(picks?.rows?.[0]?.reason || "看领涨股回落后能否守住开盘价，其他股票能否跟涨。");
}

function isPriorityTheme(item) {
  const status = trendStatus(item);
  return /强|强化|主线|资金/.test(status) && !/风险|弱|退潮|回避|降级/.test(status);
}

function isAvoidTheme(item) {
  const status = trendStatus(item);
  const fullText = [status, item?.risk, item?.continuity, item?.note].join(" ");
  if (/风险|弱|退潮|回避|降级/.test(status)) return true;
  return !isPriorityTheme(item) && /风险|弱|退潮|回落|分歧|压制|补跌/.test(fullText);
}

function renderWatchlistDecision() {
  const el = document.getElementById("watchlist-decision");
  if (!el) return;
  const wl = cached("config/watchlist.json");
  if (!wl) {
    el.innerHTML = '<div class="empty">观察池配置待接入</div>';
    return;
  }
  const reviewDate = restDayReviewDate();
  if (reviewDate) {
    const stocks = wl.watch_only?.stocks || [];
    el.innerHTML = '<div class="watch-pool-card"><div class="watch-pool-head"><b>观察池</b><span>'+
      reviewDate+' 收盘回看 · 非实时</span></div>'+renderNeutralWatchLine(stocks, false, reviewDate)+'</div>';
    return;
  }
  const signals = collectSignalText();
  const quoteAsOf = cached("data/watchlist-quotes.json")?.quote_as_of;
  const quoteCurrent = quoteAsOf && shanghaiClock(new Date(parseTimestampMs(quoteAsOf))).date === shanghaiClock().date && ["行情已更新", "盘中行情，注意时差", "午间休市，上午行情", "已收盘，仅供复盘"].includes(dataFreshness(quoteAsOf));
  const quoteLabel = quoteAsOf ? `行情 ${formatUpdateTime(quoteAsOf)}${quoteCurrent ? '' : ' · 今日行情待更新'}` : "行情待更新";
  const pools = [
    ["watch_only", "观察池", quoteLabel]
  ];
  el.innerHTML = `<div class="watchlist-grid">${pools.map(([key, title, desc]) => renderWatchPool(key, title, desc, wl[key]?.stocks || [], signals, quoteCurrent)).join("")}</div>`;
}

function renderWatchPool(key, title, desc, stocks, signals, quoteCurrent = true) {
  const hits = stocks
    .map(s => ({ ...s, signal: stockSignal(s, signals, key) }))
    .sort(sortWatchSignalRows);
  const displayLimit = key === "watch_only" ? Number.POSITIVE_INFINITY : 5;
  const strong = hits.filter(s => s.signal.tone === "strong").sort(sortWatchSignalRows).slice(0, displayLimit);
  const weak = hits.filter(s => s.signal.tone === "weak").sort(sortWatchSignalRows).slice(0, displayLimit);
  const event = hits.filter(s => s.signal.tone === "event").sort(sortWatchSignalRows).slice(0, displayLimit);
  const neutral = hits.filter(s => s.signal.tone === "neutral").sort(sortWatchSignalRows).slice(0, displayLimit);
  return `<div class="watch-pool-card ${weak.length > strong.length ? "risk" : strong.length ? "hot" : ""}">
    <div class="watch-pool-head"><b>${escapeHtml(title)}</b><span>${stocks.length} 只 · ${escapeHtml(desc)}</span></div>
    ${renderWatchLine("强势股", strong, { empty: quoteCurrent ? "暂无" : "行情待更新，暂不能判断" })}
    ${renderWatchLine("弱势股", weak, { empty: quoteCurrent ? "暂无" : "行情待更新，暂不能判断" })}
    ${renderWatchLine("消息风险", event, { empty: "未显示明确消息风险" })}
    ${renderNeutralWatchLine(neutral, quoteCurrent)}
  </div>`;
}

function sortWatchSignalRows(a, b) {
  const at = Date.parse(a.signal?.updatedAt || "") || 0;
  const bt = Date.parse(b.signal?.updatedAt || "") || 0;
  if (bt !== at) return bt - at;
  return (b.signal?.score || 0) - (a.signal?.score || 0);
}

function renderWatchLine(label, rows, options = {}) {
  if (!rows.length) return `<div class="watch-line"><span>${label}</span><b>${escapeHtml(options.empty || "暂无")}</b></div>`;
  return `<div class="watch-line"><span>${label}</span><b>${renderGroupedWatchStocks(rows)}</b></div>`;
}

function renderNeutralWatchLine(rows, quoteCurrent = true, reviewDate = "") {
  if (!rows.length) return `<div class="watch-line muted"><span>未触发</span><b>暂无</b></div>`;
  const book = cached("data/watchlist-quotes.json");
  const quotes = reviewDate && signalDate(book?.quote_as_of) !== reviewDate ? [] : book?.stocks || [];
  const current = shanghaiClock();
  const list = rows.map(stock=>{
    const code = normalizeStockCodeForMatch(stock.code);
    const q = quotes.find(q=>code && normalizeStockCodeForMatch(q.code)===code);
    const ms = parseTimestampMs(q?.quote_time);
    const clock = ms && shanghaiClock(new Date(ms));
    const valid = ms && ms<=Date.now() && clock.date===(reviewDate || current.date) &&
      (!reviewDate || (q.status==="已收盘" && clock.minute >= (code.startsWith("hk") ? 960 : 900))) &&
      Number.isFinite(q.change_pct) && q.source && !/无成交|指示价|未成交|待成交/.test(q.status||"");
    return {stock, q, ms, valid};
  }).sort((a,b)=>(b.valid?b.q.change_pct:-Infinity)-(a.valid?a.q.change_pct:-Infinity));
  return '<b>'+(reviewDate ? "收盘涨跌" : "其他关注")+' · '+rows.length+' 只</b><div class="watch-prices">'+list.map(({stock,q,ms,valid})=>{
    const stale = valid && !/已收盘/.test(q.status||"") && Date.now()-ms>90000;
    const label = valid ? formatPct(q.change_pct) : reviewDate ? "缺收盘报价" : "待更新";
    const time = valid ? (stale ? "上次报价 " : "")+formatUpdateTime(new Date(ms).toISOString()).slice(-8) : "";
    return '<div><span>'+escapeHtml(watchStockDisplayName(stock))+'</span><b class="'+
      (valid && !stale ? pctClass(q.change_pct) : "muted")+'">'+escapeHtml(label)+'</b><small>'+
      escapeHtml(String(stock.code || "").replace(/^(sh|sz|bj)/,"")+" · "+time)+'</small></div>';
  }).join("")+'</div>';
}

function renderGroupedWatchStocks(rows) {
  const groups = new Map();
  rows.forEach(stock => {
    const label = stockProfileLabel(stock) || "待确认方向";
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(stock);
  });
  return Array.from(groups.entries()).map(([label, stocks]) =>
    `<span class="watch-reason-group"><em>${escapeHtml(label)}</em>${stocks.map(renderWatchStockName).join(" / ")}</span>`
  ).join("");
}

function renderWatchStock(stock) {
  const name = escapeHtml(stock.name || stock.code);
  const reason = stock.signal?.reason ? `<em>${escapeHtml(stock.signal.reason)}</em>` : "";
  return `<span class="watch-stock">${name}${reason}</span>`;
}

function renderWatchStockName(stock) {
  const label = watchSignalBadge(stock.signal);
  const tone = stock.signal?.tone || "neutral";
  return `<span class="watch-stock-name">${escapeHtml(watchStockDisplayName(stock))}${label ? `<small class="watch-signal-${tone}">${escapeHtml(label)}</small>` : ""}</span>`;
}

function watchStockDisplayName(stock) {
  const name = displayStockName(stock.name || stock.code);
  const rows = cached("config/watchlist.json")?.watch_only?.stocks || [];
  const duplicateCount = rows.filter(row => displayStockName(row.name || row.code) === name).length;
  if (duplicateCount < 2) return name;
  const code = normalizeStockCodeForMatch(stock.code);
  if (code.startsWith("hk")) return `${name}（H股）`;
  if (/^(sh|sz|bj)/.test(code)) return `${name}（A股）`;
  return name;
}

function watchSignalBadge(signal) {
  const base = {
    strong: "强势",
    weak: "弱势",
    event: "消息",
    neutral: "一般"
  }[signal?.tone] || "";
  return signal?.badge ? `${base} · ${signal.badge}` : base;
}

function stockSignal(stock, signals, pool) {
  const name = stock.name || "";
  const tags = signalTags([...(stock.tags || []), ...inferredStockTags(stock)]);
  const currentDate = currentSignalDate();
  const todaySignals = filterSignalsByDate(signals, currentDate)
    .filter(signal => !(hasCurrentPostmarket() && signal.source === "alert"));
  const context = stockContextText(name, todaySignals, { includeCurrentData: true });
  const contextAll = stockContextText(name, signals, { includeCurrentData: false });
  const latestChangePct = latestStockChangePct(stock);
  const changePct = latestChangePct;
  const hasVerifiedMove = Number.isFinite(latestChangePct);
  const volumeBadge = stockVolumeBadge(context);
  const hardEventRiskPattern = /减持|监管|问询|立案|处罚|澄清|业绩雷/;
  const priceRiskPattern = /跌停|接近跌停|暴跌|放量大跌|放量下跌|破位|跌破|降级|风险核心|负反馈核心/;
  const pressurePattern = /风险|弱|退潮|回落|下跌|压制|分歧|补跌/;
  const hardStrongPattern = /涨停|封板|急拉|大涨|放量上涨|放量走强|强势|领涨|突破|加速/;
  const watchPattern = /交易|强|主线|强化|修复|承接|高开|扩散/;
  const directSegments = todaySignals
    .flatMap(s => s.text.split(/[。；;，,\n]/))
    .filter(part => name && part.includes(name));
  const allDirectSegments = signals
    .flatMap(s => s.text.split(/[。；;，,\n]/))
    .filter(part => name && part.includes(name));
  const tagMatched = signals.filter(s => tags.some(t => t && s.text.includes(t)));
  const tagText = tagMatched.map(s => s.text).join(" ");
  const updatedAt = latestStockSignalTimestamp(name, todaySignals) || latestStockDataTimestamp(stock);
  const strongTag = matchedStrongThemeTag(tags);
  const pressureTag = matchedPressureThemeTag(tags, signals);
  const directEventRisk = allDirectSegments.some(part => hardEventRiskPattern.test(part));
  const directRisk = directSegments.some(part => priceRiskPattern.test(part) || hasLargeDrop(part, 7));
  const directPressure = directSegments.some(part => !isConditionalSignal(part) && (pressurePattern.test(part) || hasAnyDrop(part)));
  const directTrigger = directSegments.some(part => !isConditionalSignal(part) && (hardStrongPattern.test(part) || hasLargeGain(part, 5)));
  const contextStrong = namedContextHasPattern(name, context, hardStrongPattern);
  const contextRisk = namedContextHasPattern(name, context, priceRiskPattern);
  const contextPressure = namedContextHasPattern(name, context, pressurePattern);
  const positiveMove = Number.isFinite(changePct) && changePct >= 3;
  const strongMove = Number.isFinite(changePct) && changePct >= 5;
  const weakMove = Number.isFinite(changePct) && changePct <= -3;
  const hardWeakMove = Number.isFinite(changePct) && changePct <= -7;
  const currentNamedStrong = directTrigger || contextStrong;
  const currentStrong = strongMove || (!hasVerifiedMove && currentNamedStrong);
  const currentWeak = weakMove || (!hasVerifiedMove && (directRisk || contextRisk || directPressure || contextPressure));
  if (directEventRisk) return watchTone("event", "待盘面确认", eventRiskBadge(directSegments) || "消息风险", changePct, volumeBadge, 82, updatedAt);
  if (!hasVerifiedMove) return watchTone("neutral", "今日行情待补", "待更新", changePct, "", 0, updatedAt);
  if (currentStrong) {
    const badge = hasVerifiedMove
      ? pctBadge(changePct) || "走强"
      : currentNamedStrong
      ? strongSignalBadge([...strongSegments(directSegments), namedStrongContext(name, context)]) || pctBadge(changePct) || volumeBadge
      : [pctBadge(changePct), volumeBadge].filter(Boolean).join("/") || "走强";
    const reason = hasVerifiedMove
      ? "当日走强"
      : currentNamedStrong
        ? shortReason(strongSegments([...directSegments, namedStrongContext(name, context)]), "强信号")
        : "当日大涨";
    return watchTone("strong", reason, badge, changePct, volumeBadge, 90, updatedAt);
  }
  if (currentWeak) {
    const badge = hasVerifiedMove
      ? pctBadge(changePct) || "走弱"
      : priceRiskBadge([...directSegments, namedRiskContext(name, context)]) || pressureBadge([...directSegments, namedRiskContext(name, context)]) || pctBadge(changePct);
    return watchTone("weak", hasVerifiedMove ? "当日走弱" : directRisk || contextRisk ? "硬风险" : pressureReason(directSegments), badge, changePct, volumeBadge, 85, updatedAt);
  }
  if (strongTag && positiveMove) return watchTone("strong", `${strongTag}强线内走强`, pctBadge(changePct) || "强线走强", changePct, "", 72, updatedAt);
  if (pressureTag && weakMove) return watchTone("weak", `${pressureTag}承压`, pctBadge(changePct) || "方向承压", changePct, "", 70, updatedAt);
  if (positiveMove) return watchTone("strong", directSegments.length ? shortReason(directSegments, "个股走强") : "当日走强", pctBadge(changePct) || "上涨", changePct, "", 62, updatedAt);
  if (weakMove) return watchTone("weak", directSegments.length ? shortReason(directSegments, "个股转弱") : "当日转弱", pctBadge(changePct) || "下跌", changePct, "", 62, updatedAt);
  if (strongTag) return watchTone("neutral", `${strongTag}主线内待确认`, "主线待确认", changePct, volumeBadge, 50, updatedAt);
  if (pressureTag) return watchTone("neutral", `${pressureTag}方向待确认`, "方向待确认", changePct, volumeBadge, 48, updatedAt);
  if (watchPattern.test(tagText) || directSegments.some(part => hasAnyGain(part))) {
    return watchTone("neutral", directSegments.length ? shortReason(directSegments, "待确认") : matchedTagReason(tags, tagText, "方向观察"), pctBadge(changePct) || volumeBadge || "待确认", changePct, volumeBadge, 40, updatedAt);
  }
  if (directSegments.length || tagMatched.length || contextAll) return watchTone("neutral", directSegments.length ? "个股被提及" : matchedTagReason(tags, tagText, "标签命中"), pctBadge(changePct) || "待观察", changePct, volumeBadge, 30, updatedAt);
  return watchTone("neutral", "暂无信号", pctBadge(changePct), changePct, volumeBadge, 0, updatedAt);
}

function watchTone(tone, reason, badge, changePct, volumeBadge, score, updatedAt = "") {
  const moveScore = Number.isFinite(changePct) ? Math.min(Math.abs(changePct), 20) : 0;
  return { tone, reason, badge, changePct, volumeBadge, score: score + moveScore, updatedAt };
}

function stockContextText(name, signals, options = {}) {
  const cleanName = displayStockName(name);
  if (!cleanName) return "";
  const corpus = [
    ...(signals || []).map(s => s.text || ""),
    ...(options.includeCurrentData ? currentDayDataTexts() : [])
  ].join("\n");
  const windows = [];
  let start = 0;
  while (windows.length < 8) {
    const idx = corpus.indexOf(cleanName, start);
    if (idx < 0) break;
    windows.push(corpus.slice(Math.max(0, idx - 180), idx + 420));
    start = idx + cleanName.length;
  }
  return windows.join("\n");
}

function currentDayDataTexts() {
  const currentDate = currentSignalDate();
  const currentAlert = currentDateAlertData(cached("data/alert.json"), currentDate);
  return [
    ["data/intraday.json", cached("data/intraday.json")],
    ...(hasCurrentPostmarket() ? [] : [["data/alert.json", currentAlert]]),
    ["data/premarket.json", cached("data/premarket.json")],
    ["data/midday.json", cached("data/midday.json")],
    ["data/postmarket.json", cached("data/postmarket.json")]
  ]
    .filter(([, data]) => signalDate(data?.timestamp) === currentDate)
    .map(([, data]) => JSON.stringify(data || {}));
}

function latestStockChangePct(stock) {
  const currentDate = shanghaiClock().date;
  if (!isMarketOpenDate()) return NaN;
  const currentAlert = currentDateAlertData(cached("data/alert.json"), currentDate);
  const sources = [
    cached("data/watchlist-quotes.json"),
    cached("data/postmarket.json"),
    cached("data/intraday.json"),
    cached("data/midday.json"),
    cached("data/premarket.json"),
    ...(hasCurrentPostmarket() ? [] : [currentAlert])
  ];
  for (const data of sources) {
    if (signalDate(data?.timestamp) !== currentDate) continue;
    const quote = exactStockQuote(stock, data);
    const at = parseTimestampMs(quote?.quoteTime);
    if (at && at<=Date.now() && shanghaiClock(new Date(at)).date===currentDate) return quote.changePct;
  }
  return NaN;
}

function latestStockDataTimestamp(stock) {
  const currentDate = currentSignalDate();
  const currentAlert = currentDateAlertData(cached("data/alert.json"), currentDate);
  const sources = [
    cached("data/watchlist-quotes.json"),
    cached("data/postmarket.json"),
    cached("data/intraday.json"),
    cached("data/midday.json"),
    cached("data/premarket.json"),
    ...(hasCurrentPostmarket() ? [] : [currentAlert])
  ];
  const quoteTimes = sources
    .filter(data => signalDate(data?.timestamp) === currentDate)
    .map(data => exactStockQuote(stock, data))
    .filter(Boolean)
    .map(quote => ({ timestamp: quote.quoteTime }));
  if (quoteTimes.length) return latestTimestamp(quoteTimes);
  const cleanName = displayStockName(stock?.name || "");
  return latestTimestamp(sources
    .filter(data => signalDate(data?.timestamp) === currentDate && JSON.stringify(data || {}).includes(cleanName))
    .map(data => ({ timestamp: data.timestamp })));
}

function exactStockQuote(stock, data) {
  if (!stock || !data || typeof data !== "object") return null;
  const targetCode = normalizeStockCodeForMatch(stock.code);
  const targetName = normalizeQuoteStockName(stock.name);
  const matches = [];

  function visit(value, inheritedTime = "") {
    if (Array.isArray(value)) {
      value.forEach(item => visit(item, inheritedTime));
      return;
    }
    if (!value || typeof value !== "object") return;
    const rowTime = value.stock_quote_as_of || value.quote_time || value.as_of || value.timestamp || inheritedTime;
    const rowCode = normalizeStockCodeForMatch(value.code || value.stock_code || value.symbol);
    const rowName = normalizeQuoteStockName(value.name || value.stock_name || value.stock);
    const codeMatched = Boolean(targetCode && rowCode && targetCode === rowCode);
    const nameMatched = Boolean(targetName && rowName && targetName === rowName);
    const semantics = [value.status, value.state, value.quote_state, value.metric_state, value.source_note]
      .filter(Boolean).join(" ");
    const invalidIndicative = /无成交|指示价|未成交|待成交/.test(semantics);
    const rawPct = value.stock_change_pct ?? value.change_pct ?? value.pct;
    const changePct = Number(rawPct);
    if ((targetCode ? codeMatched : nameMatched) && rawPct!=null && String(rawPct).trim() &&
        Number.isFinite(changePct) && !invalidIndicative) {
      matches.push({ changePct, quoteTime: rowTime || "", codeMatched });
    }
    Object.values(value).forEach(item => visit(item, rowTime));
  }

  visit(data, data.timestamp || "");
  matches.sort((a, b) => {
    if (a.codeMatched !== b.codeMatched) return a.codeMatched ? -1 : 1;
    return parseTimestampMs(b.quoteTime) - parseTimestampMs(a.quoteTime);
  });
  return matches[0] || null;
}

function normalizeQuoteStockName(name) {
  return displayStockName(name)
    .replace(/[（(](?:SH|SZ|BJ|HK)?\d+[）)]$/i, "")
    .trim();
}

function latestStockSignalTimestamp(name, signals) {
  const cleanName = displayStockName(name);
  return latestTimestamp((signals || [])
    .filter(signal => cleanName && signal.text.includes(cleanName))
    .map(signal => ({ timestamp: signal.timestamp })));
}

function stockChangePct(name, context) {
  const cleanName = escapeRegExp(displayStockName(name));
  const text = String(context || "");
  const objectMatches = [...text.matchAll(new RegExp(`\\{[^{}]{0,260}"name"\\s*:\\s*"${cleanName}"[^{}]{0,520}\\}`, "g"))];
  const objectValues = objectMatches.map(match => {
    const objectText = match[0] || "";
    if (/无成交|指示价|未成交|待成交/.test(objectText)) return NaN;
    const dayPct = objectText.match(/日内(?:涨跌幅|涨幅|跌幅)\s*(-?\d+(?:\.\d+)?)%/);
    if (dayPct) return Number(dayPct[1]);
    const exact = objectText.match(/"(?:stock_change_pct|change_pct|pct)"\s*:\s*(-?\d+(?:\.\d+)?)/);
    return exact ? Number(exact[1]) : NaN;
  }).filter(Number.isFinite);
  if (objectValues.length) return objectValues[objectValues.length - 1];

  const percentMatches = [...text.matchAll(new RegExp(`${cleanName}\\s*[:：]?\\s*([+-]?\\d+(?:\\.\\d+)?)%`, "g"))]
    .map(match => Number(match[1]))
    .filter(Number.isFinite);
  if (percentMatches.length) return percentMatches[percentMatches.length - 1];
  return NaN;
}

function stockVolumeBadge(context) {
  const text = String(context || "");
  if (/放量走强|放量上涨/.test(text)) return "放量走强";
  if (/放量大跌|放量下跌/.test(text)) return "放量走弱";
  const match = text.match(/(?:成交放大|较昨同期|3分钟放大)(?:至|约)?\s*(\d+(?:\.\d+)?)x/i);
  if (match && Number(match[1]) >= 2) return `${match[1]}x放量`;
  return "";
}

function namedContextHasPattern(name, context, pattern) {
  const cleanName = escapeRegExp(displayStockName(name));
  const text = String(context || "");
  const clauses = text.split(/[。；;\n]/).filter(part => part.includes(displayStockName(name)));
  return clauses.some(part => {
    if (isConditionalSignal(part)) return false;
    const afterName = part.match(new RegExp(`${cleanName}([^。；;\\n]{0,80})`));
    return afterName ? pattern.test(afterName[1]) : false;
  });
}

function namedStrongContext(name, context) {
  const cleanName = escapeRegExp(displayStockName(name));
  const text = String(context || "");
  const clauses = text.split(/[。；;\n]/).filter(part => part.includes(displayStockName(name)));
  return clauses.filter(part => {
    if (isConditionalSignal(part)) return false;
    const afterName = part.match(new RegExp(`${cleanName}([^。；;\\n]{0,80})`));
    return afterName ? /涨停|封板|急拉|大涨|放量上涨|放量走强|强势|领涨|突破|加速/.test(afterName[1]) : false;
  }).join(" ");
}

function namedRiskContext(name, context) {
  const cleanName = escapeRegExp(displayStockName(name));
  const text = String(context || "");
  const clauses = text.split(/[。；;\n]/).filter(part => part.includes(displayStockName(name)));
  return clauses.filter(part => {
    if (isConditionalSignal(part)) return false;
    const afterName = part.match(new RegExp(`${cleanName}([^。；;\\n]{0,80})`));
    return afterName ? /跌停|接近跌停|暴跌|放量大跌|放量下跌|破位|跌破|降级|风险核心|负反馈核心|-\d+(?:\.\d+)?%/.test(afterName[1]) : false;
  }).join(" ");
}

function pctBadge(changePct) {
  if (!Number.isFinite(changePct)) return "";
  return `${changePct > 0 ? "+" : ""}${Number(changePct).toFixed(2).replace(/\.?0+$/, "")}%`;
}

function escapeRegExp(text) {
  return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function signalTags(tags) {
  const management = /^(观察池|个人跟踪|观察仓|小登池|中登池|老登池|风格切换|科技题材|A股|同花顺自选|设置页新增|同花顺自选导入|待标注方向)$/;
  return (tags || []).filter(tag => tag && !management.test(tag));
}

function stockProfileLabel(stock) {
  const code = normalizeStockCodeForMatch(stock.code);
  const name = String(stock.name || "").replace(/^XD/, "");
  const precise = {
    sh603650: "光刻胶",
    sz301526: "电子布/玻纤",
    sz300033: "金融科技",
    sh688160: "工业自动化",
    sh688017: "机器人减速器",
    sz002747: "工业机器人",
    sz300536: "待确认方向",
    sh688777: "工业自动化",
    sz300418: "AI应用",
    sz002261: "华为算力",
    sh688111: "AI办公",
    sh688549: "半导体材料",
    sz300346: "光刻胶",
    sh603078: "湿电子化学品",
    sz002409: "半导体材料",
    sh688019: "CMP抛光液",
    sh688120: "CMP设备",
    sz002371: "半导体设备",
    sh688012: "半导体设备",
    sh688432: "硅材料",
    sh688126: "半导体硅片",
    sh688362: "半导体封装/封测",
    sh688795: "国产GPU",
    sh603986: "存储/MCU",
    sh688008: "存储/HBM",
    sh588170: "半导体ETF",
    sh515230: "软件ETF",
    sh515120: "创新药ETF",
    sz159530: "机器人ETF",
    hk2513: "AI应用",
    hk9880: "人形机器人"
  };
  const byName = {
    金山办: "AI办公",
    中巨芯: "半导体材料",
    摩尔线程: "国产GPU",
    科创半导体: "半导体ETF",
    软件ETF: "软件ETF",
    创新药ETF: "创新药ETF",
    机器人ETF: "机器人ETF",
    优必选: "人形机器人",
    智谱: "AI应用"
  };
  const mapped = precise[code] || Object.entries(byName).find(([key]) => name.includes(key))?.[1];
  if (mapped) return mapped;
  const tags = signalTags([...(stock.tags || []), ...inferredStockTags(stock)]);
  return tags.find(tag => /半导体|封装|封测|设备|材料|光刻胶|机器人|自动化|AI|算力|软件|ETF|创新药|GPU|存储|硅|电子布|金融|医药|CPO|PCB/.test(tag)) || tags[0] || "待确认方向";
}

function displayStockName(name) {
  const text = String(name || "");
  if (text === "XD金山办") return "金山办公";
  return text.replace(/^XD/, "");
}

function inferredStockTags(stock) {
  const code = normalizeStockCodeForMatch(stock.code);
  const name = String(stock.name || "").replace(/^XD/, "");
  const map = {
    sz300536: ["待标注方向"],
    sh688777: ["工业自动化"],
    sz300418: ["AI应用"],
    sz002261: ["华为算力"],
    sh688111: ["AI办公"],
    sh688549: ["半导体材料"],
    sz300346: ["光刻胶"],
    sh603078: ["湿电子化学品"],
    sz002409: ["半导体材料"],
    sh688019: ["CMP抛光液"],
    sh688120: ["CMP设备"],
    sz002371: ["半导体设备"],
    sh688012: ["半导体设备"],
    sh688432: ["硅材料"],
    sh688126: ["硅片材料"],
    sh688362: ["先进封装", "半导体封测"],
    sh688795: ["国产GPU"],
    sh603986: ["存储/MCU"],
    sh688008: ["存储/HBM"],
    sh588170: ["半导体ETF"],
    sh515230: ["软件ETF"],
    sh515120: ["创新药ETF"],
    sz159530: ["机器人ETF"],
    hk2513: ["AI应用"],
    hk9880: ["机器人"]
  };
  const nameMap = {
    农尚环境: ["待标注方向"],
    中控技术: ["工业自动化"],
    昆仑万维: ["AI应用"],
    拓维信息: ["华为算力"],
    金山办公: ["AI办公"],
    中巨芯: ["半导体材料"],
    南大光电: ["光刻胶"],
    江化微: ["湿电子化学品"],
    雅克科技: ["半导体材料"],
    安集科技: ["CMP抛光液"],
    华海清科: ["CMP设备"],
    北方华创: ["半导体设备"],
    中微公司: ["半导体设备"],
    有研硅: ["硅材料"],
    沪硅产业: ["硅片材料"],
    甬矽电子: ["先进封装", "半导体封测"],
    摩尔线程: ["国产GPU"],
    兆易创新: ["存储/MCU"],
    澜起科技: ["存储/HBM"],
    智谱: ["AI应用"],
    优必选: ["机器人"]
  };
  return map[code] || Object.entries(nameMap).find(([key]) => name.includes(key))?.[1] || [];
}

function normalizeStockCodeForMatch(code) {
  const raw = String(code || "").toLowerCase();
  if (/^hk\d+/.test(raw)) return `hk${Number(raw.replace(/\D/g, ""))}`;
  if (/^(sh|sz|bj)\d{6}$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 6) return raw;
  if (/^[56]/.test(digits)) return `sh${digits}`;
  if (/^[013]/.test(digits)) return `sz${digits}`;
  if (/^[489]/.test(digits)) return `bj${digits}`;
  return raw;
}

function shortReason(segments, fallback) {
  const hit = (segments || []).find(Boolean) || "";
  const cleaned = hit
    .replace(/^[a-zA-Z0-9_]+[:：]/, "")
    .replace(/[{}"\\[\\]]/g, "")
    .replace(/\s+/g, "");
  if (!cleaned) return fallback;
  return truncateText(cleaned, 16);
}

function pressureReason(segments) {
  const text = (segments || []).join(" ");
  const drop = text.match(/-\d+(?:\.\d+)?%/);
  if (drop) return `${drop[0]}承压`;
  if (/回落/.test(text)) return "回落承压";
  if (/补跌/.test(text)) return "补跌承压";
  if (/压制/.test(text)) return "受压制";
  return "个股承压";
}

function eventRiskBadge(segments) {
  const text = (segments || []).join(" ");
  const labels = [
    ["减持", /减持/],
    ["监管", /监管|问询/],
    ["立案", /立案/],
    ["处罚", /处罚/],
    ["澄清", /澄清/],
    ["业绩雷", /业绩雷/]
  ].filter(([, re]) => re.test(text)).map(([label]) => label);
  return labels.slice(0, 2).join("/");
}

function strongSignalBadge(segments) {
  const text = (segments || []).join(" ");
  const labels = [
    ["涨停", /涨停|20cm|20CM/],
    ["封板", /封板/],
    ["大涨", /大涨|\+\d+(?:\.\d+)?%/],
    ["放量走强", /放量上涨|放量走强/],
    ["急拉", /急拉|加速/],
    ["突破", /突破/],
    ["领涨", /领涨|强势/]
  ].filter(([, re]) => re.test(text)).map(([label]) => label);
  return labels.slice(0, 2).join("/");
}

function priceRiskBadge(segments) {
  const text = (segments || []).join(" ");
  const labels = [
    ["跌停", /跌停|接近跌停/],
    ["大跌", /暴跌|放量大跌|放量下跌|-\d+(?:\.\d+)?%/],
    ["破位", /破位|跌破/],
    ["降级", /降级|风险核心|负反馈核心/]
  ].filter(([, re]) => re.test(text)).map(([label]) => label);
  return labels.slice(0, 2).join("/");
}

function pressureBadge(segments) {
  const text = (segments || []).join(" ");
  const labels = [
    ["回落", /回落/],
    ["分歧", /分歧/],
    ["下跌", /下跌|-\d+(?:\.\d+)?%/],
    ["压制", /压制/],
    ["补跌", /补跌/]
  ].filter(([, re]) => re.test(text)).map(([label]) => label);
  return labels.slice(0, 2).join("/");
}

function strongSegments(segments) {
  const pattern = /涨停|封板|急拉|大涨|放量上涨|放量走强|强势|领涨|突破|加速|\+\d+(\.\d+)?%/;
  const hits = (segments || []).filter(part => pattern.test(part) && !isConditionalSignal(part));
  return hits.length ? hits : segments;
}

function matchedTagReason(tags, text, fallback) {
  const tag = (tags || []).find(t => t && text.includes(t));
  return tag ? `${tag}${fallback.replace(/^方向/, "")}` : fallback;
}

function matchedStrongThemeTag(tags) {
  const intraday = cached("data/intraday.json") || {};
  const postmarket = cached("data/postmarket.json") || {};
  const themes = [
    ...getIntradayThemes(intraday),
    ...(postmarket.hotspots || []),
    ...(postmarket.strong_themes || [])
  ];
  const strongThemes = themes.filter(isPriorityTheme);
  return (tags || []).find(tag =>
    tag && strongThemes.some(theme => JSON.stringify(theme).includes(tag))
  ) || "";
}

function matchedPressureThemeTag(tags, signals) {
  const riskPattern = /退潮|回落|补跌|弱|压制|风险/;
  const conditionalPattern = /若|如果|是否|能否|等待|观察|看|需|需要|验证|不能|未|不构成|不升级/;
  const parts = (signals || []).flatMap(s => s.text.split(/[。；;\n]/));
  return (tags || []).find(tag => tag && parts.some(part =>
    part.includes(tag) && riskPattern.test(part) && !conditionalPattern.test(part)
  )) || "";
}

function hasAnyDrop(text) {
  return /-\d+(\.\d+)?%/.test(String(text || ""));
}

function hasLargeDrop(text, threshold) {
  const matches = String(text || "").matchAll(/-(\d+(?:\.\d+)?)%/g);
  for (const match of matches) {
    if (Number(match[1]) >= threshold) return true;
  }
  return false;
}

function hasAnyGain(text) {
  return /\+\d+(\.\d+)?%/.test(String(text || ""));
}

function hasLargeGain(text, threshold) {
  const matches = String(text || "").matchAll(/\+(\d+(?:\.\d+)?)%/g);
  for (const match of matches) {
    if (Number(match[1]) >= threshold) return true;
  }
  return false;
}

function isConditionalSignal(text) {
  return /若|如果|是否|能否|等待|观察|看|需|需要|验证|不能|未|不构成|不升级|无成交|指示价|待成交/.test(String(text || ""));
}

function collectSignalText() {
  const premarket = cached("data/premarket.json") || {};
  const intraday = cached("data/intraday.json") || {};
  const postmarket = cached("data/postmarket.json") || {};
  const evening = cached("data/evening-sentiment.json") || {};
  const topics = cached("data/topics.json") || {};
  const alert = cached("data/alert.json") || {};
  return [
    ...signalsFromItems(premarket.auction_summary?.watchlist_auction, premarket.timestamp, "premarket"),
    ...signalsFromItems(premarket.watchlist_auction, premarket.timestamp, "premarket"),
    ...signalsFromItems(alert.alerts, alert.timestamp, "alert"),
    ...signalsFromItems(intraday.main_trends, intraday.timestamp, "intraday"),
    ...signalsFromItems(themeGroupsToItems(intraday.themes), intraday.timestamp, "intraday"),
    ...signalsFromItems(postmarket.hotspots, postmarket.timestamp, "postmarket"),
    ...signalsFromItems(evening.p0_alerts, evening.timestamp, "evening"),
    ...signalsFromItems(topics.topics, topics.timestamp, "topics")
  ];
}

function signalsFromItems(items, fallbackTimestamp, source) {
  return asArray(items).map(item => {
    const timestamp = itemSignalTimestamp(item, fallbackTimestamp, source);
    return {
      text: JSON.stringify(item, null, 0),
      date: signalDate(timestamp),
      timestamp,
      source
    };
  });
}

function itemSignalTimestamp(item, fallbackTimestamp, source) {
  const explicit = item?.updated_at || item?.timestamp || "";
  if (explicit) return explicit;
  if (source !== "alert") return fallbackTimestamp || "";

  const rawTime = String(item?.time || "");
  if (/^\d{4}-\d{2}-\d{2}T/.test(rawTime)) return rawTime;

  const idDate = String(item?.id || "").match(/^(\d{4})(\d{2})(\d{2})/);
  if (!idDate) return fallbackTimestamp || "";
  const time = /^\d{2}:\d{2}:\d{2}$/.test(rawTime)
    ? rawTime
    : (/^\d{2}:\d{2}$/.test(rawTime) ? `${rawTime}:00` : "00:00:00");
  return `${idDate[1]}-${idDate[2]}-${idDate[3]}T${time}+08:00`;
}

function currentDateAlertData(alert, currentDate = currentSignalDate()) {
  if (!alert || typeof alert !== "object") return alert;
  const alerts = asArray(alert.alerts).filter(item =>
    signalDate(itemSignalTimestamp(item, alert.timestamp, "alert")) === currentDate
  );
  return { ...alert, alerts };
}

function currentSignalDate() {
  const dates = [
    cached("data/data-trust.json")?.current_signal_date,
    cached("data/opportunity-watch.json")?.current_signal_date,
    cached("data/watchlist-quotes.json")?.timestamp,
    cached("data/premarket.json")?.timestamp,
    cached("data/alert.json")?.timestamp,
    cached("data/intraday.json")?.timestamp,
    cached("data/midday.json")?.timestamp,
    cached("data/evening-sentiment.json")?.timestamp,
    cached("data/topics.json")?.timestamp,
    cached("data/postmarket.json")?.timestamp
  ].map(signalDate).filter(Boolean).sort();
  return dates[dates.length - 1] || "";
}

function filterSignalsByDate(signals, date) {
  if (!date) return signals || [];
  return (signals || []).filter(signal => signal.date === date);
}

function signalDate(timestamp) {
  const text = String(timestamp || "");
  const match = text.match(/\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : "";
}

function hasCurrentPostmarket() {
  return signalDate(cached("data/postmarket.json")?.timestamp) === currentSignalDate();
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function themeGroupsToItems(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([group, items]) =>
    (Array.isArray(items) ? items : [items]).filter(Boolean).map(item =>
      typeof item === "string" ? { name: item, status: themeGroupLabel(group) } : { group, ...item }
    )
  );
}

function themeGroupLabel(group) {
  return {
    strong: "强主线",
    watch: "观察",
    funds_game: "资金博弈",
    risk: "风险"
  }[group] || group;
}

function renderPortfolioRisk() {
  const el = document.getElementById("portfolio-risk");
  if (!el) return;
  const decisionGate = dashboardDecisionGate();
  let style = inferMarketStyle(cached("data/intraday.json") || {}, cached("data/postmarket.json") || {}, currentDayData(cached("data/evening-sentiment.json")));
  if (decisionGate) {
    style = { title: decisionGate.title, cls: decisionGate.cls, reason: decisionGate.reason };
  }
  const pos = inferPositionRange(style, decisionGate);
  const structure = portfolioStructureFromConclusion(style, decisionGate);
  const trigger = portfolioTriggerFromConclusion(style, decisionGate);
  el.innerHTML = `<div class="decision-strip risk-decision">
    <div class="decision-card ${style.cls}"><span class="decision-label">当前状态</span><b>${escapeHtml(style.title)}</b><span>${escapeHtml(style.reason)}</span></div>
    <div class="decision-card action"><span class="decision-label">建议总仓</span><b>${escapeHtml(pos.range)}</b><span>${escapeHtml(pos.note)}</span></div>
    <div class="decision-card neutral"><span class="decision-label">仓位结构</span><b>${escapeHtml(structure.title)}</b><span>${escapeHtml(structure.detail)}</span></div>
    <div class="decision-card risk"><span class="decision-label">触发条件</span><b>${escapeHtml(trigger.title)}</b><span>${escapeHtml(trigger.detail)}</span></div>
  </div>`;
}

function portfolioStructureFromConclusion(style, decisionGate = null) {
  const text = `${style?.title || ""} ${style?.reason || ""}`;
  if (decisionGate?.riskFirst || /先防守|不追|退潮|压制|负反馈/.test(text)) {
    return {
      title: "观察仓为主",
      detail: "只留核心方向观察仓；弹性仓暂停，等风险收敛再说。"
    };
  }
  if (style?.cls === "warn" || /防御|分化|风险|弱/.test(text)) {
    return {
      title: "核心仓为主",
      detail: "减少高弹性博弈，保留能代表主线的核心股。"
    };
  }
  if (style?.cls === "good" || /进攻|强主线|扩散|共振/.test(text)) {
    return {
      title: "核心+弹性",
      detail: "核心股压舱，弹性仓只跟随扩散和承接确认。"
    };
  }
  return {
    title: "现金机动",
    detail: "方向未明，先保留机动仓位等待确认。"
  };
}

function portfolioTriggerFromConclusion(style, decisionGate = null) {
  const text = `${style?.title || ""} ${style?.reason || ""}`;
  if (decisionGate?.riskFirst || /先防守|不追|退潮|压制|负反馈/.test(text)) {
    return {
      title: "先看收敛",
      detail: "跌停/炸板减少、核心股承接、后排扩散同时出现，再提高仓位。"
    };
  }
  if (style?.cls === "good" || /进攻|强主线|扩散|共振/.test(text)) {
    return {
      title: "防冲高回落",
      detail: "若核心股放量滞涨或后排不跟，仓位退回观察。"
    };
  }
  return {
    title: "等方向确认",
    detail: "没有持续扩散前，不因单点强势提高仓位。"
  };
}

function reviewLessons(data) {
  const l = data.lessons;
  if (!l || l.date!==data.date) return "";
  const esc = escapeHtml;
  const pct = v=>Number.isFinite(v) ? (v>0?"+":"")+v.toFixed(2)+"%" : "待核对";
  const lines = items=>items.map(v=>'<p>'+esc(v)+'</p>').join("");
  const panel = (title,body,cls="")=>'<article class="recap-cell '+cls+'"><b>'+esc(title)+'</b>'+body+'</article>';
  const direction = (title,items,cls,key)=>{
    const remaining = items.length>1 ? '<details><summary>再看'+(items.length-1)+'条</summary>'+lines(items.slice(1))+'</details>' : "";
    return panel(title+" · "+items.length+"条",items.length?lines([l.breakdown?.[key],items[0]].filter(Boolean))+remaining:
      '<p>已核对的提醒里没有这类记录。</p>',cls);
  };
  let html = '<div class="recap"><h3>'+esc(data.date)+' · 提醒之后，市场怎么走？</h3>'+
    '<p>对照提醒时和30个交易分钟后的价格。两只代表股都符合提醒方向才算对，都相反才算错。重点关注看上涨，风险和不追高看下跌。</p>';
  const gaps = data.coverage?.total===240 ? quoteGaps(data.coverage) : "缺少全天报价记录。";
  if (gaps) html+='<p class="recap-warning">'+esc(gaps)+' 只回看有记录的时段。</p>';
  html+='<div class="recap-grid">'+direction("判断对了",l.right,"confirmed","right")+direction("判断错了",l.wrong,"missed","wrong")+'</div>';
  html+='<details><summary>两只走势不一致或持平 '+l.mixed.length+' 条 · 无法核对 '+l.missing+' 条</summary>'+
    lines(l.mixed)+(l.missing?'<p>缺少提醒价、后续分时价或距收盘不足30分钟，不算对错。</p>':'')+'</details>';
  const trades = [];
  for (const w of l.windows) {
    for (const r of w.rows.filter(q=>Number.isFinite(q.net))) {
      const label = w.start.slice(5)+" "+r.time.slice(11,16)+" "+r.sector;
      const result = (w.window===1 ? "次日开盘 "+pct(r.open)+"，次日" : "第"+w.window+"个交易日")+
        "收盘 "+pct(r.net)+"。";
      const wait = r.skipped ? "等5分钟：没有同时走高，不参与。" : "等5分钟再跟进，持有到相同退出日收盘 "+pct(r.wait)+"。";
      trades.push({label,result,wait,legs:r.legs,open:r.open,net:r.net,history:r.historical});
    }
  }
  const count = l.windows.reduce((s,w)=>s+w.rows.length,0);
  let trade = '<p>还没有可核对的跨日模拟结果。当天涨跌不算已实现收益。</p>';
  if (count) {
    const example = trades.find(t=>t.open>0 && t.net<0) || trades.find(t=>t.net>0) || trades[0];
    trade = '<p>到期 '+count+' 组，能核对 '+trades.length+' 组。其余缺行情或无法确认交易条件。</p>';
    if (example) trade+=lines([(example.history?"历史试算 · ":"模拟 · ")+example.label+"："+example.result]);
    trade+='<details><summary>看模拟盈亏与假设</summary>'+
      lines(["每个方向每天只看首次重点关注。两只代表股各一半，按提醒后下一分钟的分时价估算，分别看次日开盘和第1、3、5、10个交易日收盘。",
        "另作对照：5分钟后两只都高于提醒价，才按第6分钟价格跟进。每次往返假设扣"+l.cost+"%费用及价差。不能确认实际成交，不代表账户收益。"])+
      trades.map(t=>'<p><b>'+esc(t.label+(t.history?" · 历史试算":""))+'</b><br>'+esc(t.result+t.wait)+'<br>'+
        esc(t.legs.map(q=>q.name+" "+q.entry+"元 → "+q.exit+"元").join("，"))+'</p>').join("")+'</details>';
  }
  html+='<div class="recap-grid">'+panel("哪些操作可能赚钱？",trade)+
    panel("哪些提醒不宜追？",lines([l.avoid || "今天没有两只代表股随后都下跌的重点关注记录，不能据此认定追涨安全。"]))+'</div>';
  const exp=l.experiment;
  html+=panel("下一交易日怎么调整？",lines([l.next])+
    (l.plans.length?'<details><summary>回看盘前条件</summary>'+lines(l.plans)+'</details>':""),"next");
  let progress = "跟进还是多等5分钟？新一轮验证已积累"+exp.days+"个完整交易日、"+exp.samples+"组机会、"+exp.risks+"组风险。"+exp.verdict;
  if (!Number.isFinite(exp.profit_rate)) progress+="至少需要20天、50组机会和15组风险，并核对第3个交易日的结果。历史试算不计入。";
  if (Number.isFinite(exp.profit_rate)) {
    progress+=" 持有到第3个交易日收盘：直接跟进模拟盈利占比"+exp.profit_rate+"%，平均"+pct(exp.direct)+
      "；多等5分钟平均"+pct(exp.waited)+"（不参与按零计算）。";
    if (exp.payoff!=null) progress+="直接跟进平均盈利"+pct(exp.gain)+"，平均亏损"+pct(-exp.loss)+"，盈亏比"+exp.payoff+"。";
  }
  return html+'<p class="muted">'+esc(progress)+'</p></div>';
}

function renderSignalReview(data) {
  const el = document.getElementById("signal-review");
  if (!el) return;
  const post = cached("data/postmarket.json");
  if (!data?.date || data.date !== post?.trade_date || !Array.isArray(data.timeline)) {
    el.innerHTML = "";
    return;
  }
  const rows = data.timeline;
  const signed = v => typeof v === "number" ? formatPct(v) : "—";
  const lessons = reviewLessons(data);
  let html = lessons ? lessons+'<details><summary>查看盘前代表股、行业和原始提醒明细</summary>' : "";
  if (data.pairs?.length) {
    html += '<h3>' + (data.pairs.every(q=>q.timely) ? "盘前关注的股票，后来怎样了？" : "事后回看 · 不计作盘前提醒") + '</h3>';
    const stocks = [...new Map(data.pairs.flatMap(q=>q.stocks).map(s=>[s.code,s])).values()];
    if (stocks.length && data.pairs.every(q=>q.timely && q.stocks.length===2) &&
        stocks.every(s=>s.code && Number.isFinite(s.moves?.["1000"]) && Number.isFinite(s.moves?.["1500"]))) {
      const rose = stocks.filter(s=>s.moves["1000"]>0);
      const faded = rose.filter(s=>s.moves["1500"]<0);
      const down = stocks.filter(s=>s.moves["1500"]<0).length;
      html += '<p>'+escapeHtml(stocks.length+"只代表股，10点有"+rose.length+"只上涨，收盘有"+down+"只下跌。"+
        (faded.length ? "其中"+faded.length+"只由涨转跌。" : ""))+'</p>';
    }
    html += data.pairs.map(q=>'<div class="evidence-line"><b>' + escapeHtml(q.theme+" · "+q.result) +
      '</b><br>' + q.stocks.map(v=>escapeHtml(v.name+" "+v.code.slice(-6)+"　开盘 "+signed(v.moves?.["0930"])+
      " → 10点 "+signed(v.moves?.["1000"])+" → 收盘 "+signed(v.moves?.["1500"]))).join("<br>")+'</div>').join("");
  }
  if (data.swings?.length) {
    html += '<details><summary>收盘涨跌靠前行业中，哪些急涨急跌没有同名提醒？</summary>' +
      '<p>对照每个行业变化最大的连续3分钟，查找这段时间及随后10分钟内的同方向提醒。行业名称不同也可能对不上。</p>' +
      data.swings.map(q=>'<p>'+escapeHtml(q.name+" "+q.mark.slice(0,2)+":"+q.mark.slice(2)+" 前3分钟涨跌幅变化 "+
        (q.delta>0?"+":"")+q.delta+"个百分点 · "+(q.alert ? q.alert+" 提醒" : "未找到同名提醒"))+'</p>').join("")+'</details>';
  }
  html += '<details><summary>指数与行业从开盘到收盘的变化 · ' + escapeHtml(data.date) + '</summary>';
  if (rows.length) {
    html += '<div class="opportunity-watch-grid">' + rows.map(q =>
      '<div class="opportunity-watch-card"><b>' + escapeHtml(q.name) + '</b><p>' +
      escapeHtml("开盘 " + signed(q.points["0930"]) + " → 午收 " + signed(q.points["1130"]) + " → 收盘 " + signed(q.points["1500"])) +
      '</p>' + escapeHtml("午后 " + signed(q.afternoon) + " · 最后30分钟 " + signed(q.tail)) + '</div>').join("") + '</div>';
  } else html += '<p>暂时缺少当日分时走势。</p>';
  if (data.industries?.length) {
    html += '<h3>收盘排名靠前和靠后的行业</h3>' + data.industries.map(q =>
      '<div class="evidence-line"><b>' + escapeHtml(q.name) + '</b> ' +
      escapeHtml("午收 " + signed(q.points["1130"]) + " → 收盘 " + signed(q.points["1500"]) +
        " · 最后30分钟 " + signed(q.tail)) + '</div>').join("");
  }
  html += '</details><h3>短线提醒后来怎样了？</h3>';
  const c = data.coverage;
  if (c && c.total===240) {
    const gap = c.stock_gap || c.board_gap;
    html += '<p>'+escapeHtml("全天240分钟，"+c.stocks+"分钟有跟踪股报价，"+c.boards+"分钟有板块报价。"+
      (gap ? "个股最长缺"+c.stock_gap+"分钟，板块最长缺"+c.board_gap+"分钟；这些时段可能漏掉异动。" :
        "每分钟都有报价记录，不代表覆盖每只股票。"))+'</p>';
  }
  if (data.waves) {
    const w = data.waves;
    html += '<p>'+escapeHtml("快速跟踪共 "+w.total+" 轮，其中 "+w.focus+" 轮曾提示重点关注，"+w.risk+" 轮曾提示走弱。同一轮可能先涨后跌。")+'</p>';
  }
  if (!data.events) html += '<p>没有可回看的提醒记录，不能据此判断全天没有异动。</p>';
  else html += '<p>' + escapeHtml(String(data.events)) + ' 条分时记录，包含同一轮走势的变化，不是独立机会数。后续涨跌从提醒时算起，午休不计时。</p>';
  const cards = data.signals.map(r => {
    const s = r.outcome || {};
    const moves = [5,15,30].map(m => m+"分钟 "+signed(s[m])).join("　");
    return '<div class="theme-item"><b>' + escapeHtml(r.title) + '</b> ' +
      escapeHtml((r.price ? r.price+"元 · " : "") + r.status) + '<p>' + escapeHtml(moves) + '</p>' +
      (s.high != null ? escapeHtml("30分钟内最高 "+signed(s.high)+"，最低 "+signed(s.low)+"，最大回撤 "+signed(s.drawdown)) : "") + '</div>';
  });
  html += cards.slice(0,4).join("") + (cards.length>4 ? '<details><summary>更多提醒</summary>' + cards.slice(4).join("") + '</details>' : "");
  if (data.signals.length) {
    const checked = data.signals.filter(q=>Number.isFinite(q.outcome?.["15"]));
    const failed = checked.filter(q=>["上涨未延续","随后未继续下跌"].includes(q.status));
    html += '<p>能核对15分钟走势的代表股共 '+checked.length+' 条，其中 '+failed.length+' 条未延续提醒方向。</p>';
  }
  el.innerHTML = html + (lessons?'</details>':'') + '<p class="muted">腾讯财经分时 · 按分钟报价统计，不代表实际成交收益。</p>';
}

/* =========================
   盘中异动（保留最近10条）
========================= */
const ALERT_KEY = "stock_alerts_history";
const MAX_ALERTS = 10;
const ALERT_TTL = 6 * 60 * 60 * 1000; // 6小时过期
const FUTURE_ALERT_TOLERANCE = 60 * 1000; // 行情源/浏览器轻微时间差容忍1分钟
const ALERT_CURRENT_MS = 5 * 60 * 1000; // 盘中异动超过5分钟只当历史触发

function loadAlertHistory() {
  try {
    const raw = localStorage.getItem(ALERT_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) { return []; }
}

function saveAlertHistory(alerts) {
  const now = Date.now();
  const valid = alerts.filter(a =>
    now - (a._received || 0) < ALERT_TTL &&
    (!a._eventTime || a._eventTime <= now + FUTURE_ALERT_TOLERANCE)
  );
  const latest = sortAlertsByEventTime(valid).slice(0, MAX_ALERTS);
  localStorage.setItem(ALERT_KEY, JSON.stringify(latest));
  return latest;
}

function mergeAlerts(history, incoming, baseTimestamp) {
  const now = Date.now();
  const merged = history.map(a => normalizeAlertTime(a, baseTimestamp, now));
  const ids = new Set(history.map(a => a.id));
  for (const a of incoming) {
    if (!ids.has(a.id)) {
      merged.push(normalizeAlertTime({ ...a, _received: now }, baseTimestamp, now));
      ids.add(a.id);
    } else {
      const index = merged.findIndex(item => item.id === a.id);
      if (index >= 0) {
        merged[index] = normalizeAlertTime({ ...merged[index], ...a }, baseTimestamp, now);
      }
    }
  }
  return sortAlertsByEventTime(merged);
}

function normalizeAlertTime(alert, baseTimestamp, fallbackMs) {
  if (!alert._received) alert._received = fallbackMs;
  alert._eventTime = alertEventTime(alert, baseTimestamp, fallbackMs);
  return alert;
}

function sortAlertsByEventTime(alerts) {
  return alerts.slice().sort((a, b) =>
    (b._eventTime || 0) - (a._eventTime || 0) ||
    (b._received || 0) - (a._received || 0)
  );
}

function alertEventTime(alert, baseTimestamp) {
  const rawTime = String(alert.time || "");
  if (/^\d{4}-\d{2}-\d{2}T/.test(rawTime)) return alertDeadlineMs(rawTime) || 0;
  if (!/^\d{2}:\d{2}:\d{2}$/.test(rawTime)) return 0;
  const idDate = String(alert.id || "").match(/^(\d{4})(\d{2})(\d{2})/);
  const base = idDate ? `${idDate[1]}-${idDate[2]}-${idDate[3]}` : String(baseTimestamp || "").slice(0, 10);
  return alertDeadlineMs(`${base}T${rawTime}+08:00`) || 0;
}

function displayAlertTime(alert) {
  const rawTime = String(alert?.time || "");
  const iso = rawTime.match(/T(\d{2}:\d{2}:\d{2})/);
  if (iso) return iso[1];
  return /^\d{2}:\d{2}:\d{2}$/.test(rawTime) ? rawTime : "--:--:--";
}

function renderAlerts(data) {
  const clock = shanghaiClock();
  const reviewDate = restDayReviewDate();
  if (clock.minute<900 && isMarketOpenDate() && data.source_status==="monitor_session_closed" &&
      String(data.timestamp||"").slice(0,10)<clock.date) {
    data = {timestamp:recentLive()?.as_of || cached("data/opportunity-watch.json")?.timestamp,
      source_status:clock.minute<570?"before_open":"monitor_live_no_trigger",alerts:[]};
  }
  if ((reviewDate || (clock.minute >= 900 && isMarketOpenDate())) && data.source_status!=="invalidated") {
    const closedDate = reviewDate || clock.date;
    data = {...data, source_status:"monitor_session_closed", closedDate,
      alerts:(data.alerts || []).filter(a=>signalDate(a.time)===closedDate)};
  }
  const review = cached("data/signal-review.json");
  updatePanelMeta("alerts", data.closedDate && review?.date===data.closedDate ? review.timestamp : recentLive()?.as_of || data.timestamp);
  const el = document.getElementById("alerts");
  const now = Date.now();
  try { localStorage.removeItem(ALERT_KEY); } catch { /* Storage is optional for live results. */ }
  const invalidated = data.source_status === "monitor_session_closed" ? {invalidated:false} : alertInvalidationState(data);
  if (invalidated.invalidated) {
    showMovements([]);
    if (recentLive()?.cards?.some(c=>c.level)) {
      renderAlertsSummary([], data.timestamp, invalidated);
      el.innerHTML = '<p class="muted">目前只展示快速跟踪结果，正式提醒暂未更新。</p>';
      return;
    }
    renderAlertsSummary([], data.timestamp, invalidated);
    const fallbackAlerts = sortAlertsByEventTime([
      ...intradayOpportunityAlerts(data.timestamp),
      ...intradayRiskAlerts(data.timestamp)
    ]).sort(alertDisplaySort).slice(0, 6);
    el.innerHTML = renderAlertInvalidatedState(invalidated) + renderIntradayFallbackCards(fallbackAlerts);
    return;
  }
  const saved = sortAlertsByEventTime(
    (data.alerts || [])
      .map(a => normalizeAlertTime({ ...a, _received: alertEventTime(a, data.timestamp, now) }, data.timestamp, now))
      .filter(a => !a._eventTime || a._eventTime <= now + FUTURE_ALERT_TOLERANCE)
  ).slice(0, MAX_ALERTS);
  const merged = showMovements(saved);
  const displayAlerts = sortAlertsByEventTime([
    ...(data.source_status === "monitor_session_closed" ? [] : intradayOpportunityAlerts(data.timestamp)),
    ...saved.filter(a=>!merged.has(a))
  ].map(a => ({ ...a, _sessionClosed: data.source_status === "monitor_session_closed" }))).sort(alertDisplaySort).slice(0, MAX_ALERTS);
  const monitorNoTrigger = data.source_status === "monitor_live_no_trigger";

  renderAlertsSummary(displayAlerts, data.timestamp, null, data);
  if (liveSession() && (merged.size || recentLive()?.cards?.length) && !displayAlerts.some(a=>isAlertFresh(a,now))) {
    document.getElementById("alerts-summary").innerHTML='<p class="muted">快速跟踪正在运行，暂无新的正式提醒。</p>';
  }
  if (data.sample_notice && data.source_status !== "monitor_session_closed") {
    const summary = document.getElementById("alerts-summary");
    if (summary) summary.innerHTML = '<div class="alert-summary-empty">' + escapeHtml(data.sample_notice) + '</div>' + (displayAlerts.length ? summary.innerHTML : "");
  }

  const watchQueue = renderOpportunityWatchQueue(displayAlerts);
  if (!displayAlerts.length) {
    el.innerHTML = watchQueue || (merged.size || recentLive()?.cards?.length || data.sample_notice || monitorNoTrigger || data.source_status === "monitor_session_closed" || data.source_status==="before_open" ? "" : '<div class="empty">暂无新的提醒。</div>');
    return;
  }

  const monitorState = monitorNoTrigger && !recentLive()?.cards?.length
    ? '<div class="alert-monitor-state">以下是盘面回顾，不是刚发生的急涨急跌。</div>' : "";
  el.innerHTML = monitorState + displayAlerts.map((a, i) => {
    const age = now - (a._eventTime || a._received || now);
    const ageMin = Math.floor(age / 60000);
    const isFresh = isAlertFresh(a, now);
    const isOld = !isFresh || ageMin > 30;
    const isStale = !isFresh || ageMin > 60;

    const purpose = alertPurpose(a);
    const confirmation = alertConfirmationLevel(a, isFresh);
    const resolution = alertResolutionState(a);
    const isResolved = resolution?.cls === "resolved";
    const cls = !isFresh ? "card alert-stale-card" :
                isResolved ? "card alert-resolved-card" :
                purpose === "style" ? "card sentiment" :
                purpose === "trade" ? "card hot" :
                purpose === "risk" ? "card risk-card" : "card";
    const fadeCls = isStale ? " faded" : isOld ? " dim" : "";
    const ageLabel = !a._eventTime ? "时间待核对" : ageMin < 1 ? "刚刚" : ageMin < 60 ? `${ageMin}分钟前` : `${Math.floor(ageMin / 60)}小时前`;

    const badge = confirmation === "invalidated" ? '<span class="badge watch">已失效</span>' :
                  !isFresh ? '<span class="badge watch">历史触发</span>' :
                  confirmation === "confirmed" ? '<span class="badge signal">确认机会</span>' :
                  confirmation === "candidate" && purpose === "trade" ? '<span class="badge volume">短线机会观察</span>' :
                  a._syntheticOpportunity ? '<span class="badge signal">全景机会</span>' :
                  isResolved ? '<span class="badge watch">历史风险</span>' :
                  purpose === "style" ? `<span class="badge old">${escapeHtml(alertStyleLabel(a))}</span>` :
                  purpose === "trade" ? '<span class="badge signal">交易异动</span>' :
                  purpose === "risk" ? '<span class="badge risk">风险异动</span>' :
                  a.signal_type?.includes("观察") ? '<span class="badge watch">观察</span>' :
                  a.signal_type?.includes("放量") ? '<span class="badge volume">放量</span>' :
                  '';
    const leaders = (a.leaders || []).slice(0, 3).map(l => {
      const move = Number(l.change_pct);
      const isDayMove = l.metric_label === "日内";
      const label = isDayMove ? "日内" : "3分钟";
      const moveText = Number.isFinite(move)
        ? `<span class="pct ${move >= 0 ? 'up' : 'down'}">${label} ${move > 0 ? '+' : ''}${move.toFixed(2)}%</span>`
        : `<span class="pct muted">${label} --</span>`;
      const title = isDayMove ? (isFresh ? "当日涨跌幅，不代表短线急拉" : "历史触发时的当日涨跌幅，不代表当前行情") : "触发窗口的3分钟涨跌幅，不是实时股价";
      return `<span class="leader" title="${title}">${escapeHtml(l.name)} ${moveText}</span>`;
    }).join(" ");
    const reason = alertTradingText(a.reason);
    const shortReason = truncateText(reason, 58);
    const reasonDetail = reason.length > shortReason.length
      ? `<details class="alert-detail"><summary>触发说明</summary><div>${escapeHtml(reason)}</div></details>`
      : "";
    const factors = (a.leaders || []).slice(0, 3)
      .flatMap(l => Array.isArray(l.factors)
        ? l.factors.filter(f => !(l.metric_label === "日内" && /^日内/.test(String(f)))).slice(0, 2).map(f => `${l.name}：${String(f).replace(/成交放大1\.00x/g, '成交与对比时段持平').replace(/成交放大([\d.]+)x/g, '成交为对比时段的$1倍')}`)
        : [])
      .slice(0, 4);
    const factorHtml = factors.length ? `<div class="alert-factors">${factors.map(f => `<span>${escapeHtml(f)}</span>`).join("")}</div>` : "";
    const resolutionHtml = resolution
      ? `<div class="alert-resolution ${resolution.cls}"><b>${escapeHtml(resolution.label)}</b><span>${escapeHtml(resolution.detail)}</span></div>`
      : "";
    const confirmationHtml = renderAlertConfirmation(a, confirmation, purpose);
    const staleHtml = !isFresh
      ? `<div class="alert-resolution stale"><b>${escapeHtml(alertFreshnessLabel(a, now))}</b><span>只作为历史触发参考，不作为当前交易/风险触发。</span></div>`
      : "";

    const sectorName = displayAlertSector(a);
    const card = `<div class="${cls}${fadeCls}">
      <div class="card-head">${badge}<b>${escapeHtml(sectorName)}</b><span class="time">${displayAlertTime(a)} · ${ageLabel}</span></div>
      <div class="card-body"><b>${escapeHtml(a.type || "异动")}</b>${shortReason ? ` · ${escapeHtml(shortReason)}` : ""}</div>
      ${a._syntheticOpportunity ? '<div class="alert-style-note">来自最新盘中全景，用于补充机会观察；是否交易仍看承接和扩散</div>' : ""}
      ${purpose === "style" ? '<div class="alert-style-note">用于判断盘面风格，不直接作为买卖触发</div>' : ""}
      ${staleHtml}
      ${confirmationHtml}
      ${resolutionHtml}
      ${leaders ? `<div class="card-leaders">${leaders}</div>` : ""}
      ${factorHtml}
      ${reasonDetail}
    </div>`;
    return isFresh ? card : `<details class="historical-alert"><summary>${escapeHtml(sectorName)} · ${escapeHtml(formatUpdateTime(new Date(a._eventTime || a._received).toISOString()))} · ${ageMin < 30 ? "刚刚发生，已过短线触发时段" : "历史触发，仅供回看"}</summary>${card}</details>`;
  }).join("") + watchQueue;
}

function alertDisplaySort(a, b) {
  const rank = { confirmed: 4, candidate: 3, risk: 2, style: 1, invalidated: 0, historical: 0 };
  const aLevel = !isAlertFresh(a) ? "historical" : (alertConfirmationLevel(a, true) || alertPurpose(a));
  const bLevel = !isAlertFresh(b) ? "historical" : (alertConfirmationLevel(b, true) || alertPurpose(b));
  return (rank[bLevel] || 0) - (rank[aLevel] || 0) ||
    (b._eventTime || 0) - (a._eventTime || 0) ||
    (b._received || 0) - (a._received || 0);
}

function alertDeadlineMs(value) {
  // Deadlines need an explicit timezone; device-local parsing could extend a signal.
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  if (Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59) return NaN;
  const day = value.slice(0, 10);
  const parsedDay = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(value);
}

function alertFreshnessLabel(alert, now = Date.now()) {
  if (alert?.confirmation_level === "invalidated" || alert?.source_status === "invalidated") return "原信号已失效";
  if (alert?._sessionClosed || alert?.source_status === "monitor_session_closed") return "已收盘，仅供回看";
  const eventTime = alert?._eventTime || 0;
  if (!Number.isFinite(eventTime) || !eventTime || eventTime > now + FUTURE_ALERT_TOLERANCE) return "触发时间待核对";
  if (!alert?._syntheticOpportunity && !alert?._syntheticRisk) {
    const deadline = alertDeadlineMs(alert?.valid_until);
    if (!Number.isFinite(deadline) || deadline < eventTime) return "有效期限待核对";
    if (now >= deadline) return "有效期已过";
  }
  // Preserve the existing 5-minute / sustained-strength 15-minute display windows.
  const freshnessWindow = alert?.signal_type === "持续走强观察" ? 15 * 60 * 1000 : ALERT_CURRENT_MS;
  return now - eventTime > freshnessWindow ? "已超过当前观察窗口" : "";
}

function isAlertFresh(alert, now = Date.now()) {
  return alertFreshnessLabel(alert, now) === "";
}

function refreshTimeSensitiveAlerts() {
  const data = cached("data/alert.json");
  if (!data) return;
  const now = Date.now();
  const rows = (data.alerts || []).map(a => normalizeAlertTime({ ...a }, data.timestamp, now));
  const key = JSON.stringify([Math.floor(now / 60000), data.source_status, rows.map(a => alertFreshnessLabel(a, now))]);
  if (key !== lastAlertTemporalKey) {
    lastAlertTemporalKey = key;
    renderAlerts(data);
  }
}

function freshestAlertAgeMs(alerts, now = Date.now()) {
  const latest = alerts
    .map(a => a?._eventTime || a?._received || 0)
    .filter(Boolean)
    .sort((a, b) => b - a)[0];
  return latest ? now - latest : null;
}

function formatAgeText(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes}分钟前`;
  return `${Math.floor(minutes / 60)}小时前`;
}

function intradayOpportunityAlerts(alertTimestamp) {
  const intraday = cached("data/intraday.json") || {};
  if (parseTimestampMs(intraday.timestamp)>Date.now()) return [];
  if (!intraday.timestamp || !intradayHasCurrentMarketSnapshot(intraday)) return [];
  if (alertTimestamp && Date.parse(intraday.timestamp) <= Date.parse(alertTimestamp)) return [];
  const trends = Array.isArray(intraday.main_trends) ? intraday.main_trends : [];
  return trends
    .filter(item => {
      const evidenceText = arrayTextItems(item?.evidence);
      const text = [item?.name, item?.status, item?.risk, ...evidenceText].join(" ");
      if (/风险线|主要风险源|跌停未|负反馈|不升级|只.*验证|不是强主线/.test(text)) return false;
      return /强主线|观察线偏强|资金回流|进攻修复|涨停|封板|扩散/.test(text);
    })
    .slice(0, 4)
    .map((item, index) => {
      const evidence = arrayTextItems(item.evidence);
      const leaders = extractIntradayRepresentativeLeaders(evidence).slice(0, 3);
      return normalizeAlertTime({
        id: `intraday-opportunity-${signalDate(intraday.timestamp)}-${index}`,
        time: intraday.timestamp,
        sector: item.name || "盘中机会",
        type: "盘中全景 / 机会观察",
        reason: evidence[0] || item.status || intraday.summary || "盘中全景显示方向转强",
        leaders,
        signal_type: "交易机会观察",
        _syntheticOpportunity: true,
        _purpose: "trade",
        _received: Date.parse(intraday.timestamp) || Date.now()
      }, intraday.timestamp, Date.parse(intraday.timestamp) || Date.now());
    });
}

function intradayRiskAlerts(alertTimestamp) {
  const intraday = cached("data/intraday.json") || {};
  if (parseTimestampMs(intraday.timestamp)>Date.now()) return [];
  if (!intraday.timestamp || !intradayHasCurrentMarketSnapshot(intraday)) return [];
  if (alertTimestamp && Date.parse(intraday.timestamp) <= Date.parse(alertTimestamp)) return [];
  const trends = Array.isArray(intraday.main_trends) ? intraday.main_trends : [];
  return trends
    .filter(item => {
      const evidenceText = arrayTextItems(item?.evidence);
      const text = [item?.name, item?.tier, item?.status, item?.risk, ...evidenceText].join(" ");
      return /风险线|主要风险源|放量回落|负反馈.*扩大|退潮|走弱/.test(text);
    })
    .slice(0, 3)
    .map((item, index) => {
      const evidence = arrayTextItems(item.evidence);
      const reason = [evidence[0], item.risk].filter(Boolean).join("；") || item.status || intraday.summary || "盘中全景显示风险扩大";
      return normalizeAlertTime({
        id: `intraday-risk-${signalDate(intraday.timestamp)}-${index}`,
        time: intraday.timestamp,
        sector: item.name || "盘中风险",
        type: "盘中全景 / 风险变化",
        reason,
        leaders: extractIntradayRepresentativeLeaders(evidence).slice(0, 3),
        signal_type: "风险变化观察",
        _syntheticRisk: true,
        _purpose: "risk",
        _received: Date.parse(intraday.timestamp) || Date.now()
      }, intraday.timestamp, Date.parse(intraday.timestamp) || Date.now());
    });
}

function renderIntradayFallbackCards(alerts) {
  if (!alerts.length) return "";
  const intraday = cached("data/intraday.json") || {};
  return `<div class="alert-live-fallback">
    <div class="alert-live-fallback-head">
      <b>最新盘面变化</b>
      <span>${escapeHtml(formatUpdateTime(intraday.timestamp) || "当前时点")} · 来自盘中全景，不是短周期异动直接触发</span>
    </div>
    ${alerts.map(item => {
      const purpose = alertPurpose(item);
      const leaders = (item.leaders || []).slice(0, 3).map(leader => leader.name).filter(Boolean);
      const action = purpose === "risk"
        ? "先降低追高频率，等待跌幅、炸板或核心负反馈收敛。"
        : "只作机会观察，等待代表股承接、后排扩散和成交继续确认。";
      return `<div class="card ${purpose === "risk" ? "risk-card" : "hot"}">
        <div class="card-head">
          <span class="badge ${purpose === "risk" ? "risk" : "signal"}">${purpose === "risk" ? "全景风险" : "全景机会"}</span>
          <b>${escapeHtml(displayAlertSector(item))}</b>
          <span class="time">${escapeHtml(displayAlertTime(item))}</span>
        </div>
        <div class="card-body"><b>${escapeHtml(item.type)}</b> · ${escapeHtml(item.reason || "等待进一步确认")}</div>
        ${leaders.length ? `<div class="card-leaders">代表股：${leaders.map(escapeHtml).join(" / ")}</div>` : ""}
        <div class="alert-confirm ${purpose === "risk" ? "" : "candidate"}"><b>当前处理</b><span>${escapeHtml(action)}</span></div>
      </div>`;
    }).join("")}
  </div>`;
}

function intradayHasCurrentMarketSnapshot(intraday) {
  const currentDate = currentSignalDate();
  return [
    intraday?.timestamp,
    intraday?.market_data_as_of,
    intraday?.market_data_collected_at,
    intraday?.index?.snapshot_time,
    intraday?.watchlist_quote_as_of
  ].some(value => signalDate(value) === currentDate);
}

function extractIntradayRepresentativeLeaders(evidence) {
  const text = arrayTextItems(evidence).join("；");
  const candidates = extractOpportunityLeaders(text);
  const boardMatches = [];
  const boardRe = /([\u4e00-\u9fa5]{2,10})(\d+)板/g;
  let boardMatch;
  while ((boardMatch = boardRe.exec(text)) && boardMatches.length < 3) {
    boardMatches.push({ name: boardMatch[1], change_pct: null, factors: [`${boardMatch[2]}板`] });
  }
  const alias = {
    "紫光": "紫光股份", "锐捷": "锐捷网络", "盛科": "盛科通信", "菲菱": "菲菱科思", "三旺": "三旺通信",
    "通富": "通富微电", "长电": "长电科技", "甬矽": "甬矽电子", "曙光": "中科曙光", "浪潮": "浪潮信息",
    "北方": "北方华创", "拓荆": "拓荆科技", "中微": "中微公司", "雅克": "雅克科技", "澜起": "澜起科技",
    "中际": "中际旭创", "天孚": "天孚通信", "富创": "富创精密", "新莱": "新莱应材", "沪硅": "沪硅产业",
    "巨石": "中国巨石", "国际复材": "国际复材", "生益": "生益科技", "沪电": "沪电股份", "腾讯": "腾讯控股", "智谱": "智谱"
  };
  const forbidden = /行业|板块|样本|均值|贵金属|工业金属|有色金属|通信设备|半导体|电子化学|科创|创业板|上证|深证|沪深|恒生|涨停|跌停|成交|概念/;
  const seen = new Set();
  return [...boardMatches, ...candidates]
    .map(item => ({ ...item, name: alias[item.name] || item.name }))
    .filter(item => item.name && !forbidden.test(item.name) && !seen.has(item.name) && seen.add(item.name))
    .slice(0, 6);
}

function renderOpportunityWatchQueue(activeAlerts = []) {
  const live = recentLive();
  const watch = live?.watch?.items ? live.watch : cached("data/opportunity-watch.json") || {};
  const clock = shanghaiClock();
  if (watch.schema_version !== 2 || watch.current_signal_date !== clock.date ||
      !isMarketOpenDate() || clock.minute >= 900 || parseTimestampMs(watch.timestamp) > Date.now()) return "";
  const items = Array.isArray(watch.items) ? watch.items : [];
  if (!items.length) return "";
  const activeText = activeAlerts.filter(a => isAlertFresh(a, Date.now()))
    .map(a => [displayAlertSector(a), a.reason, a.type].join(" ")).join(" ");
  const waiting = items
    .filter(item => ["waiting", "premarket_watch", "risk_observation"].includes(item.status))
    .filter(item => item.plan || item.status === "risk_observation" || !activeText.includes(item.theme))
    .filter(item => !item.plan || !live?.cards.some(c=>c.plan_theme===item.theme && currentComparison(c.plan_check,Date.now())))
    .sort((a,b)=> Number(b.status==="risk_observation")-Number(a.status==="risk_observation"))
    .slice(0, 4);
  if (!waiting.length) return "";
  return `<div class="opportunity-watch-queue">
    <div class="opportunity-watch-head">
      <b>${clock.minute < 570 ? "盘前关注 · 等开盘确认" : "盘中跟踪 · 观察与风险"}</b>
    </div>
    <div class="opportunity-watch-grid">
      ${waiting.map(renderOpportunityWatchItem).join("")}
    </div>
  </div>`;
}

function renderOpportunityWatchItem(item) {
  const clock = shanghaiClock();
  let quotes = Array.isArray(item.representative_quotes) ? item.representative_quotes : [];
  const names = new Set(item.watch_stocks || []);
  const latest = (cached("data/watchlist-quotes.json")?.stocks || []).filter(q => names.has(q.name));
  const outdated = quotes.some(q => (liveSession() && Date.now()-parseTimestampMs(q.quote_time)>90000) ||
    !["行情已更新", "盘中行情，注意时差", "午间休市，上午行情"].includes(dataFreshness(q.quote_time))) ||
    latest.some(q => parseTimestampMs(q.quote_time) > Math.max(0, ...quotes.filter(old => old.code === q.code).map(old => parseTimestampMs(old.quote_time))));
  const checked = parseTimestampMs(item.last_checked_at);
  const currentCheck = checked > 0 && checked <= Date.now() && shanghaiClock(new Date(checked)).date === clock.date;
  let risk = item.status === "risk_observation" && quotes.length >= 2 && !outdated && currentCheck;
  let assessment = item.assessment || "等待代表股和板块确认，目前仅作观察。";
  let label = risk ? "风险观察" : clock.minute < 570 ? "盘前关注" : "等待确认";
  const plan = activePlan(item,Date.now());
  if (plan && clock.minute<570) {
    label=plan.stance;
    assessment=plan.why;
  } else if (plan && liveSession() && currentComparison(item.plan_check,Date.now())) {
    label=item.plan_check.label;
    quotes=item.plan_check.core;
  }
  if (!currentCheck || (clock.minute >= 570 && (outdated || item.status === "premarket_watch" ||
      (item.status === "risk_observation" && quotes.length < 2) ||
      (plan && liveSession() && !currentComparison(item.plan_check,Date.now()))))) {
    assessment = "代表股报价未更新，暂时看不出是否一起走强。";
    quotes = [];
    risk = false;
    label = "等最新报价";
  }
  const usable = currentCheck && (clock.minute < 570 || (!outdated && quotes.length >= 2));
  const rules = usable && Array.isArray(item.confirm_rules) ? item.confirm_rules.slice(0, 2) : [];
  const invalid = usable && Array.isArray(item.invalidate_rules) ? item.invalidate_rules[0] : "";
  return `<div class="opportunity-watch-card">
    <div class="card-head"><span class="badge ${risk ? "risk" : "watch"}">${escapeHtml(label)}</span><b>${escapeHtml(item.theme || "待跟踪")}</b></div>
    <div class="card-body">${escapeHtml(assessment)}</div>
    ${quotes.length ? `<div class="card-leaders">${quotes.map(q => `<span class="leader">${escapeHtml(q.name)}（${escapeHtml(String(q.code).slice(2))}） <span class="pct ${Number(q.change_pct) >= 0 ? "up" : "down"}">${Number(q.change_pct) > 0 ? "+" : ""}${Number(q.change_pct).toFixed(2)}%</span> · ${escapeHtml(formatUpdateTime(q.quote_time))} · ${escapeHtml(q.source)}</span>`).join("")}</div>` : ""}
    ${plan && clock.minute>=570 ? `<details><summary>盘前${escapeHtml(plan.stance)} · ${escapeHtml(plan.ready_at.slice(11,16))}</summary>${escapeHtml(plan.why)}</details>`
      : !plan && !risk && item.source_as_of ? `<details><summary>原关注理由 · ${escapeHtml(formatUpdateTime(item.source_as_of))}</summary><div class="card-body">${escapeHtml(userFacingText(item.source_reason))}</div></details>` : ""}
    ${rules.length ? `<div class="alert-confirm"><b>继续看</b><span>${escapeHtml(userFacingText(rules.join("；")))}</span></div>` : ""}
    ${invalid ? `<div class="alert-resolution stale"><b>风险条件</b><span>${escapeHtml(userFacingText(invalid))}</span></div>` : ""}
  </div>`;
}

function extractOpportunityLeaders(text) {
  const seen = new Set();
  const rows = [];
  const re = /([\u4e00-\u9fa5A-Za-z0-9]{2,12})(?:A|H)?([+＋-]\d+(?:\.\d+)?)%?/g;
  let match;
  while ((match = re.exec(String(text || ""))) && rows.length < 6) {
    const name = match[1].replace(/^(但|和|与|且|其中|港股|A股|美股|核心股)/, "");
    if (!name || seen.has(name) || /ETF|指数|涨停|成交|半导体|人工智能|科创芯片|科创50|上证|深证|创业板|中证|恒生|明显强于/.test(name)) continue;
    seen.add(name);
    rows.push({ name, change_pct: Number(String(match[2]).replace("＋", "+")), factors: ["盘中全景强势样本"] });
  }
  return rows;
}

function displayAlertSector(alert) {
  const raw = String(alert?.sector || "").trim();
  if (!isLocalAlertBucket(raw)) return raw || "盘中异动";
  return deriveMarketSectorFromAlert(alert) || "盘面多分支异动";
}

function isLocalAlertBucket(sector) {
  return /组合|观察池|专题|持仓|自选|portfolio|扩产/.test(String(sector || ""));
}

function deriveMarketSectorFromAlert(alert) {
  const leaders = (alert?.leaders || [])
    .map(item => String(item?.name || "").trim())
    .filter(name => name && !/组合|观察池|专题|持仓|自选/.test(name));
  const reason = String(alert?.reason || "");
  const fromReason = [];
  const re = /([\u4e00-\u9fa5A-Za-z0-9/]{2,18})(?=[+＋-]\d+(?:\.\d+)?%)/g;
  let match;
  while ((match = re.exec(reason)) && fromReason.length < 6) {
    const name = match[1].replace(/^(本轮|关联板块|板块|其中|以及|同向急跌|同向急拉)/, "");
    if (!name || /分钟|成交|上涨|下跌/.test(name)) continue;
    fromReason.push(name);
  }
  const names = uniqueClean([...fromReason, ...leaders]).slice(0, 3);
  if (names.length >= 2) return names.join(" / ");
  if (/半导体|封装|硅片|靶材|CMP|光刻胶|存储|电子布|覆铜板/.test(reason)) return "半导体链多分支";
  return names[0] || "";
}

function uniqueClean(items) {
  const seen = new Set();
  return items
    .map(item => String(item || "").trim())
    .filter(item => {
      if (!item || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
}

function alertResolutionState(alert) {
  if (alertPurpose(alert) !== "risk") return null;
  const intraday = cached("data/intraday.json") || {};
  if (!intraday.timestamp || Date.parse(intraday.timestamp) <= (alert._eventTime || 0)) return null;
  const alertText = [alert?.sector, alert?.type, alert?.reason, ...(alert?.leaders || []).map(l => l?.name)].join(" ");
  const intradayText = JSON.stringify({
    summary: intraday.summary,
    main_trends: intraday.main_trends,
    actions: intraday.actions,
    market_snapshot: intraday.market_snapshot
  });
  if (/机器人|工业自动化|绿的谐波|埃斯顿|步科/.test(alertText) && /机器人仍是主要风险源|机器人\/工业自动化.*风险线|跌停未打开/.test(intradayText)) {
    return null;
  }
  if (/半导体|科技硬件|CMP|靶材|封装|设备|材料|硅片|长鑫|存储|CPO|光模块/.test(alertText)
      && /科技进攻修复|半导体设备材料进入观察偏强|观察线偏强|午后准主线验证|CPO回流|科创芯片ETF\+/.test(intradayText)) {
    return {
      cls: "resolved",
      label: "最新盘面已修复",
      detail: `${formatUpdateTime(intraday.timestamp)} 盘中全景显示科技线修复；本卡只表示当时触发的历史风险。`
    };
  }
  if (/电子布|玻纤|PCB|覆铜板/.test(alertText) && /资金博弈增强|反抽|跌幅收敛/.test(intradayText)) {
    return {
      cls: "watch",
      label: "风险收敛",
      detail: `${formatUpdateTime(intraday.timestamp)} 已从风格杀转为资金博弈观察。`
    };
  }
  return null;
}

function alertInvalidationState(data) {
  const trust = cached("data/data-trust.json");
  const trustRow = Array.isArray(trust?.files)
    ? trust.files.find(item => item.file === "data/alert.json")
    : null;
  const invalidated = data?.source_status === "invalidated" || trustRow?.status === "invalidated";
  const coverage = cached("data/monitoring-coverage.json");
  const blindSpot = Array.isArray(coverage?.blind_spots)
    ? coverage.blind_spots.find(item => item.id === "intraday-alert-trigger" || /盘中异动/.test(item.title || ""))
    : null;
  return {
    invalidated,
    reason: data?.note || trustRow?.reason || blindSpot?.conclusion || "盘中异动当前不可用，等待修复后重产。",
    action: trustRow?.use_action || blindSpot?.fallback_action || "等待重产",
    fallbackChecks: Array.isArray(blindSpot?.fallback_checks) ? blindSpot.fallback_checks.slice(0, 4) : [],
    evidence: Array.isArray(blindSpot?.evidence) ? blindSpot.evidence.slice(0, 2) : []
  };
}

function renderAlertInvalidatedState(state) {
  const checks = state.fallbackChecks.length
    ? renderAlertFallbackChecks(state.fallbackChecks.slice(0, 3))
    : '<div class="alert-fallback-list"><span>现在看什么：先看盘中全景、涨跌停/炸板宽度、观察池强弱和专题静态结论。</span></div>';
  return `<div class="alert-blocked trader-empty">
    <div class="alert-blocked-head">
      <span class="badge risk">不可用</span>
      <b>当前不可用</b>
    </div>
    <p>盘中异动提醒当前没有可用信号，暂不能作为交易或风险触发。</p>
    <h3>现在看什么</h3>
    ${checks}
  </div>`;
}

function renderAlertFallbackChecks(checks) {
  return `<div class="alert-fallback-list">${checks.map(item => {
    const parsed = parseFallbackCheck(item);
    return `<div class="alert-fallback-item">
      <span>${escapeHtml(parsed.label)}</span>
      <b>${escapeHtml(parsed.detail)}</b>
    </div>`;
  }).join("")}</div>`;
}

function parseFallbackCheck(text) {
  const raw = String(text || "").trim();
  const match = raw.match(/^([^：:]{2,16})[：:]\s*(.+)$/);
  if (!match) return { label: "替代观察", detail: raw };
  return { label: match[1], detail: match[2] };
}

function renderAlertsSummary(alerts, timestamp, invalidatedState = null, sourceData = null) {
  const el = document.getElementById("alerts-summary");
  if (!el) return;
  if (sourceData?.source_status==="before_open") {
    el.innerHTML='<p class="muted">尚未开盘。09:30 起对照盘前预案，同时留意新走强的方向。</p>';
    return;
  }
  if (invalidatedState?.invalidated) {
    el.innerHTML = `
      <div class="decision-strip alerts-decision">
        <div class="decision-card risk">
          <span class="decision-label">核心结论</span>
          <b>当前不可用</b>
          <span>本区暂不提供交易/风险触发</span>
        </div>
        <div class="decision-card action">
          <span class="decision-label">替代观察</span>
          <b>全景 / 观察池 / 宽度</b>
          <span>用这些确认题材和个股变化</span>
        </div>
      </div>`;
    return;
  }
  if (sourceData?.source_status === "monitor_live_no_trigger") {
    const live = recentLive();
    if (liveSession() && !live?.count && (live || ["localhost","127.0.0.1"].includes(window.location?.hostname))) {
      el.innerHTML = ""; // The quote interruption is already visible above the cards.
      return;
    }
    el.innerHTML = !live?.count || live.cards?.length || live.boards?.some(q=>q.move) ? '<p class="muted">盘中监控暂无新的正式提醒。</p>' :
      '<p class="muted">' + escapeHtml(formatUpdateTime(live.as_of)) + ' · 跟踪范围内暂未发现新的急涨急跌。</p>';
    return;
  }
  if (sourceData?.source_status === "monitor_session_closed") {
    const day = sourceData.closedDate || signalDate(timestamp);
    const review = cached("data/signal-review.json");
    const ready = day && review?.date===day && cached("data/postmarket.json")?.trade_date===day;
    const waves = ready ? review.waves : null;
    const detail = waves?.total>0 ? "记录到"+waves.total+"轮变化，"+waves.focus+"轮曾提示重点关注，"+waves.risk+"轮曾提示走弱。" :
      alerts.length ? "保留"+alerts.length+"条正式提醒，仅供回看。" : "盘中监控已结束。";
    const gap = ready && review.coverage?.total===240 ? quoteGaps(review.coverage) : "全天报价是否完整还未核实。";
    el.innerHTML = '<div class="alert-session-closed"><span class="badge watch">'+escapeHtml(day+" 已收盘")+
      '</span><span>'+escapeHtml(detail+gap)+'</span>'+(ready?'<a href="#signal-review">查看复盘</a>':"")+'</div>';
    return;
  }
  if (!alerts.length) {
    const live = recentLive();
    const stale = liveSession() && (!live?.count && (live || ["localhost","127.0.0.1"].includes(window.location?.hostname)));
    el.innerHTML = '<div class="alert-summary-empty">'+(stale ? "报价中断期间，不能判断是否有新异动。" :
      live?.cards?.length ? "上方为快速跟踪，暂无新的正式提醒。" : "暂无新的正式提醒。")+'</div>';
    return;
  }
  const now = Date.now();
  const currentAlerts = alerts.filter(a => isAlertFresh(a, now));
  if (!currentAlerts.length) {
    const age = freshestAlertAgeMs(alerts, now);
    const ageText = age == null ? "暂无" : formatAgeText(age);
    const latestOpportunity = alerts
      .filter(a => alertPurpose(a) === "trade")
      .sort((a, b) => (b._eventTime || 0) - (a._eventTime || 0))[0];
    const latestRisk = alerts
      .filter(a => alertPurpose(a) === "risk")
      .sort((a, b) => (b._eventTime || 0) - (a._eventTime || 0))[0];
    el.innerHTML = `
      <div class="decision-strip alerts-decision">
        <div class="decision-card neutral">
          <span class="decision-label">当前状态</span>
          <b>当前没有有效触发</b>
          <span>最近一次 ${escapeHtml(ageText)}，下方只作历史回看</span>
        </div>
        <div class="decision-card action">
          <span class="decision-label">最近机会</span>
          <b>${escapeHtml(latestOpportunity ? displayAlertSector(latestOpportunity) : "暂无")}</b>
          <span>${escapeHtml(latestOpportunity ? `${displayAlertTime(latestOpportunity)} · 已过当前窗口` : "等待机会触发")}</span>
        </div>
        <div class="decision-card risk">
          <span class="decision-label">最近风险</span>
          <b>${escapeHtml(latestRisk ? displayAlertSector(latestRisk) : "暂无")}</b>
          <span>${escapeHtml(latestRisk ? `${displayAlertTime(latestRisk)} · 已过当前窗口` : "等待风险触发")}</span>
        </div>
        <div class="decision-card action">
          <span class="decision-label">现在看什么</span>
          <b>全景 / 宽度 / 观察池</b>
          <span>等下一次异动确认再行动</span>
        </div>
      </div>`;
    return;
  }
  const tradeAlerts = currentAlerts.filter(a => alertPurpose(a) === "trade");
  const riskAlerts = currentAlerts.filter(a => alertPurpose(a) === "risk");
  const styleAlerts = currentAlerts.filter(a => alertPurpose(a) === "style");
  const actionable = [...tradeAlerts, ...riskAlerts].sort((a, b) => (b._eventTime || 0) - (a._eventTime || 0));
  const latestOpportunity = tradeAlerts.slice().sort((a, b) => (b._eventTime || 0) - (a._eventTime || 0))[0];
  const latestRisk = riskAlerts.slice().sort((a, b) => (b._eventTime || 0) - (a._eventTime || 0))[0];
  const latest = latestOpportunity || latestRisk || actionable[0] || alerts[0];
  const riskCount = riskAlerts.length;
  const tradeCount = tradeAlerts.length;
  const volumeCount = currentAlerts.filter(a => /放量|成交/.test([a.signal_type, a.type, a.reason].join(" "))).length;
  const opportunityBasis = tradeAlerts.length ? tradeAlerts : actionable;
  const leaders = Array.from(new Set(opportunityBasis.flatMap(a => (a.leaders || []).map(l => l.name)).filter(Boolean))).slice(0, 4);
  const tone = riskCount >= tradeCount ? "risk" : "hot";
  const timeText = formatUpdateTime(timestamp);
  const relatedTags = positiveRelatedTopicTags(opportunityBasis.map(a => [displayAlertSector(a), a.type, a.reason].join(" ")).join(" "), leaders.join(" "));
  const styleText = styleAlerts.length
    ? `${styleAlerts.slice(0, 2).map(a => alertStyleLabel(a)).join(" / ")} ${styleAlerts.length}条`
    : "暂无";
  const context = latestAlertContextNotice(timestamp);
  const contextCard = context ? `
    <div class="decision-card ${context.cls}">
      <span class="decision-label">当前复核</span>
      <b>${escapeHtml(context.title)}</b>
      <span>${escapeHtml(context.detail)}</span>
    </div>` : "";
  el.innerHTML = `
    <div class="decision-strip alerts-decision">
    <div class="decision-card ${latestOpportunity ? "primary" : "neutral"}">
      <span class="decision-label">机会异动</span>
      <b>${escapeHtml(latestOpportunity ? displayAlertSector(latestOpportunity) : "等待机会触发")}</b>
      <span>${escapeHtml(latestOpportunity ? `${latestOpportunity.type || latestOpportunity.signal_type || "机会观察"} · ${displayAlertTime(latestOpportunity) || timeText || ""}` : "无机会信号时不强行给机会")}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">关联题材</span>
      <b>${escapeHtml(relatedTags[0] || "等待映射")}</b>
      <span>${escapeHtml(relatedTags.slice(1).join(" / ") || "按母题材合并观察")}</span>
    </div>
    <div class="decision-card primary">
      <span class="decision-label">相关个股</span>
      <b>${leaders.length ? leaders.map(escapeHtml).join(" / ") : "暂无"}</b>
      <span>${escapeHtml(`交易 ${tradeCount} / 放量 ${volumeCount}`)}</span>
    </div>
    <div class="decision-card neutral">
      <span class="decision-label">风格观察</span>
      <b>${escapeHtml(styleText)}</b>
      <span>小登/老登用于判断盘面风格</span>
    </div>
    <div class="decision-card risk">
      <span class="decision-label">风险提示</span>
      <b>${escapeHtml(latestRisk ? displayAlertSector(latestRisk) : (riskCount ? `风险 ${riskCount}` : "暂无明确"))}</b>
      <span>${escapeHtml(latestRisk ? `${latestRisk.type || "风险异动"} · ${displayAlertTime(latestRisk)}` : (riskCount ? "看是否从单点扩散成板块压力" : "无风险信号前不预设降级"))}</span>
    </div>
    ${contextCard}
    </div>
  `;
}

function latestAlertContextNotice(alertTimestamp) {
  const intraday = cached("data/intraday.json") || {};
  if (!intraday.timestamp || !alertTimestamp) return null;
  if (Date.parse(intraday.timestamp) <= Date.parse(alertTimestamp)) return null;
  const text = [intraday.summary, JSON.stringify(intraday.main_trends || []), JSON.stringify(intraday.actions || [])].join(" ");
  if (/科技进攻修复|强主线|观察偏强|风险.*收敛|涨停\+|跌停-/.test(text)) {
    return {
      cls: "neutral",
      title: "以全景为准",
      detail: `${formatUpdateTime(intraday.timestamp)} 全景晚于异动，旧风险需看是否已修复。`
    };
  }
  return {
    cls: "neutral",
    title: "全景较新",
    detail: `${formatUpdateTime(intraday.timestamp)} 已有后续盘面复核。`
  };
}

function alertPurpose(alert) {
  if (alert?.alert_class === "opportunity") return "trade";
  if (alert?.alert_class === "risk") return "risk";
  if (alert?.alert_class === "style") return "style";
  if (alert?._purpose) return alert._purpose;
  const text = [alert?.signal_type, alert?.type, alert?.reason, alert?.sector, alert?.trigger_rule, alert?.rule, alert?.rule_id]
    .filter(Boolean)
    .join(" ");
  if (/风险|急跌|跌停|下跌|回落|走弱|杀|破位|补跌/.test(text)) return "risk";
  if (isWeakObservationPull(alert)) return "watch";
  if (/交易|急拉|拉升|突破|强化|上涨攻势|领涨|涨停|封板|大涨|放量/.test(text)) {
    return hasActionableTradeEvidence(alert) ? "trade" : "watch";
  }
  if (alert?.is_old_economy || /老登|风格|style_rotation|old_deng|resonance|共振/.test(text)) return "style";
  return "watch";
}

function alertConfirmationLevel(alert, isFresh = isAlertFresh(alert)) {
  const explicit = alert?.confirmation_level;
  if (!isFresh || explicit === "invalidated") return "invalidated";
  if (explicit === "candidate") return "candidate";
  if (explicit === "confirmed") return hasTrustedQuoteAudit(alert) ? "confirmed" : "candidate";
  if (alertPurpose(alert) !== "trade") return "";
  if (hasTrustedQuoteAudit(alert) && hasActionableTradeEvidence(alert)) return "confirmed";
  return hasActionableTradeEvidence(alert) ? "candidate" : "invalidated";
}

function hasTrustedQuoteAudit(alert) {
  const audit = alert?.quote_audit;
  if (!audit || typeof audit !== "object") return false;
  const sanity = audit.sanity_checks || {};
  const secondary = audit.secondary_verification;
  return Boolean(audit.provider || audit.source) &&
    Boolean(audit.quote_time || alert.valid_until) &&
    (!secondary || secondary.state === "passed") &&
    !["price_move_valid", "volume_valid", "direction_ratio_valid"].some(key => sanity[key] === false) &&
    sanity.cross_source_verified === true;
}

function hasUsablePrimaryAlert(alert) {
  const audit = alert?.quote_audit;
  const sanity = audit?.sanity_checks || {};
  const quoted = alertDeadlineMs(audit?.quote_time);
  const event = alert._eventTime || alertEventTime(alert);
  return Boolean(audit?.primary_source || audit?.provider || audit?.source) &&
    Number.isFinite(quoted) && event > 0 && Math.abs(quoted - event) <= 60000 &&
    !["price_move_valid", "volume_valid", "direction_ratio_valid"].some(key => sanity[key] === false) &&
    Array.isArray(alert.leaders) && alert.leaders.length > 0 &&
    alert.leaders.every(l => l.change_pct !== null && l.change_pct !== "" && Number.isFinite(Number(l.change_pct)));
}

function alertTradingText(value) {
  return String(value || "").split(/[；;。]/).map(part => part.replace(
    /[，,]?\s*(?:但|还差|仍)?(?:缺少|缺|等待|待)?第二行情源(?:交叉验证|核验|验证)?[^，,；;。]*/g, ""
  )).filter(part => part.trim() &&
    !/第二行情源|交叉验证|quote_audit|cross_source|monitor\.log|候选门禁/.test(part)
  ).join("；").replace(/代表股篮子平均/g, "观察的代表股平均").replace(/成交放大([\d.]+)x/g, "成交为对比时段的$1倍");
}

function renderAlertConfirmation(alert, confirmation, purpose) {
  if (!isAlertFresh(alert)) return "";
  if (!alert._syntheticOpportunity && !alert._syntheticRisk && !hasUsablePrimaryAlert(alert)) {
    return '<div class="alert-resolution stale"><b>行情暂不可用</b><span>本次价格或报价时间异常，暂不据此操作。</span></div>';
  }
  const conflict = alert.quote_audit?.secondary_verification?.state === "mismatch"
    ? '<div class="alert-resolution"><b>报价有差异</b><span>不同来源报价有差异，下单前请查看交易软件确认。</span></div>' : "";
  if (purpose === "risk") return conflict + '<div class="alert-confirm candidate"><b>注意回落风险</b><span>留意代表股能否止跌；若跟跌股票增加，避免急于抄底。</span></div>';
  if (purpose !== "trade") return conflict;
  if (confirmation === "confirmed") {
    return conflict + `<div class="alert-confirm"><b>关注理由</b><span>${escapeHtml(alertConfirmReason(alert))}；若代表股回落、跟涨股减少，不追涨。</span></div>`;
  }
  if (confirmation === "candidate") {
    return conflict + '<div class="alert-confirm candidate"><b>短线看什么</b><span>关注领涨股能否保持强势、跟涨股是否增加；若急拉后回落或只有少数股票上涨，不追高。</span></div>';
  }
  return `<div class="alert-resolution stale"><b>未达机会条件</b><span>缺少短周期价格、成交、扩散或行情核验依据。</span></div>`;
}

function alertConfirmReason(alert) {
  const text = [alert.reason, alert.type, alert.signal_type].join(" ");
  const reasons = [];
  if (/涨停|封板/.test(text)) reasons.push("出现涨停/封板");
  if (/成交放大|放量/.test(text)) reasons.push("成交放大");
  if (/扩散|后排/.test(text)) reasons.push("后排扩散");
  if (/3分钟/.test(text)) reasons.push("短周期触发");
  return reasons.join("，") || "短周期量价和行情审计同时满足";
}

function hasActionableTradeEvidence(alert) {
  const text = [
    alert?.type,
    alert?.reason,
    alert?.signal_type,
    ...(alert?.leaders || []).flatMap(l => Array.isArray(l.factors) ? l.factors : [])
  ].filter(Boolean).join(" ");
  const maxLeaderMove = Math.max(
    0,
    ...(alert?.leaders || []).map(l => Math.abs(Number(l.change_pct))).filter(Number.isFinite)
  );
  const avgMove = Math.abs(numberFromText(text, /(?:底池|板块整体|板块|平均)?3分钟(?:平均)?涨跌幅\s*([+-]?\d+(?:\.\d+)?)%/));
  const volume = Math.max(
    numberFromText(text, /3分钟成交(?:放大)?\s*([0-9]+(?:\.\d+)?)x/),
    numberFromText(text, /成交放大\s*([0-9]+(?:\.\d+)?)x/)
  );
  const directionRatio = Math.max(
    numberFromText(text, /上涨占比\s*([0-9]+(?:\.\d+)?)%/),
    numberFromText(text, /下跌占比\s*([0-9]+(?:\.\d+)?)%/)
  );
  const hasLimitEvidence = /涨停|封板/.test(text);
  const hasFastText = /急拉|拉升|快速上攻|快速拉涨|放量拉升|突破/.test(text);
  const boardConfirmed = avgMove >= 1.5 && directionRatio >= 70 && volume >= 5;
  const volumeConfirmed = volume >= 10 && directionRatio >= 80;
  const singleFastConfirmed = maxLeaderMove >= 1.5 && (hasFastText || volume >= 5);
  return hasLimitEvidence || boardConfirmed || volumeConfirmed || singleFastConfirmed;
}

function isWeakObservationPull(alert) {
  const text = [alert?.type, alert?.reason, alert?.signal_type].filter(Boolean).join(" ");
  if (!/观察拉动|\[watch\]|观察性拉动/.test(text)) return false;
  const maxLeaderMove = Math.max(
    0,
    ...(alert?.leaders || []).map(l => Math.abs(Number(l.change_pct))).filter(Number.isFinite)
  );
  const avgMove = Math.abs(numberFromText(text, /(?:底池|板块整体|平均)?3分钟(?:平均)?涨跌幅\s*([+-]?\d+(?:\.\d+)?)%/));
  const volume = Math.max(
    numberFromText(text, /3分钟成交(?:放大)?\s*([0-9]+(?:\.\d+)?)x/),
    numberFromText(text, /成交(?:放大)?\s*([0-9]+(?:\.\d+)?)x/)
  );
  const directionRatio = numberFromText(text, /上涨占比\s*([0-9]+(?:\.\d+)?)%/);
  const hasHardTrigger = /涨停|封板|急拉|突破|放量拉升|成交放大(?:1[0-9]|[2-9][0-9])/.test(text);
  if (hasHardTrigger) return false;
  return maxLeaderMove < 1 && avgMove < 1.5 && volume < 5 && directionRatio < 70;
}

function numberFromText(text, regex) {
  const match = String(text || "").match(regex);
  if (!match) return 0;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : 0;
}

function alertStyleLabel(alert) {
  const text = [alert?.signal_type, alert?.type, alert?.reason, alert?.sector, alert?.trigger_rule, alert?.rule, alert?.rule_id]
    .filter(Boolean)
    .join(" ");
  if (/老登|old_deng|resonance/.test(text) || alert?.is_old_economy) return "老登风格";
  if (/小登|small_deng/.test(text)) return "小登风格";
  return "风格观察";
}

function alertQuoteAuditSummary(data) {
  const audit = data?.quote_audit;
  if (!audit || typeof audit !== "object") {
    return { title: "待补 quote_audit", detail: "active alert 需声明行情源和交叉验证", cls: "risk" };
  }
  const sanity = audit.sanity_checks || {};
  const provider = audit.provider || audit.source || "未知源";
  const verified = sanity.cross_source_verified === true;
  const maxMove = Number(sanity.max_abs_leader_change_pct);
  const maxText = Number.isFinite(maxMove) ? `最大${maxMove.toFixed(2)}%` : "最大值待补";
  return {
    title: verified ? "已交叉验证" : "待交叉验证",
    detail: `${provider} · ${formatUpdateTime(audit.quote_time) || audit.quote_time || "时间待补"} · ${maxText}`,
    cls: verified ? "good" : "risk"
  };
}

/* =========================
   盘中全景（双格式兼容）
========================= */
function renderIntraday(data) {
  updateIntradayPanelMeta(data);

  const idxEl = document.getElementById("intraday-indices");
  const intradayIndices = intradayIndexItems(data);
  if (intradayIndices.length) {
    idxEl.innerHTML = renderIndexRow(intradayIndices);
  } else {
    idxEl.innerHTML = '<span class="empty-sm">指数数据待更新</span>';
  }

  const sectorLists = buildIntradaySectorLists(data);
  const strengthHeading = document.getElementById("intraday-strength-title");
  const riskHeading = document.getElementById("intraday-risk-title");
  if (strengthHeading) strengthHeading.textContent = sectorLists.strengthTitle;
  if (riskHeading) riskHeading.textContent = sectorLists.riskTitle;
  renderSectorList("concept-top", sectorLists.conceptTop, "up");
  renderSectorList("concept-bot", sectorLists.conceptBottom, "down");
  renderSectorList("industry-top", sectorLists.industryTop, "up");
  renderSectorList("industry-bot", sectorLists.industryBottom, "down");
  data._hasSectorDisplay = sectorLists.hasAny;

  if (getIntradayThemes(data).length || data.summary || data.sentiment) {
    renderCodexIntraday(data);
    return;
  }

  const analysisEl = document.getElementById('intraday-analysis');
  if (analysisEl) analysisEl.style.display = 'none';

  if (data.concept_top5 || data.industry_top5) {
    return;
  }

  // 老格式兼容
  if (data.main_trends && data.main_trends.length) {
    renderSectorList("concept-top", data.main_trends, "up");
  }
}

function getIntradayThemes(data) {
  const source = Array.isArray(data.main_trends) && data.main_trends.length
    ? data.main_trends
    : (Array.isArray(data.themes) ? data.themes : []);
  return source.filter(Boolean).map(item => typeof item === 'object'
    ? {...item, name:item.name || item.title, status:item.status || item.detail || item.reason || '', evidence:item.evidence || []}
    : item);
}

function intradayMood(data) {
  const s = data.sentiment || {};
  const {up, down, broken} = intradayCounts(data);
  const judgement = intradayReading(data) || s.judgement || s.interpretation || "";
  if (judgement) {
    const cls = /风险|弱|分歧|退潮|回落/.test(judgement) ? "warn" : /强|修复|进攻/.test(judgement) ? "good" : "neutral";
    return { title: judgement, detail: limitCountText(data), cls };
  }
  if ([up, down, broken].some(v => v === null)) return {title: '短线情绪暂不能判断', detail: limitCountText(data), cls: 'neutral'};
  if (down >= 15 || broken >= 40) return { title: "分歧偏强", detail: `涨停${up} / 跌停${down} / 炸板${broken}`, cls: "warn" };
  if (up >= 80 && down <= 10) return { title: "进攻占优", detail: `涨停${up} / 跌停${down}`, cls: "good" };
  return { title: "中性观察", detail: up || down ? `涨停${up} / 跌停${down}` : "情绪数据待更新", cls: "neutral" };
}

function availableNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function intradayCounts(data) {
  const s = data.sentiment || {};
  const pools = data.market_structure_facts?.pools;
  const map = {limit_up_count:'limit_up', limit_down_count:'limit_down', broken_limit_count:'broken_board'};
  const get = key => pools
    ? (recentStructureFact(pools[map[key]]?.as_of) ? availableNumber(pools[map[key]]?.count) : null)
    : availableNumber(Object.prototype.hasOwnProperty.call(s, key) ? s[key] : data[key]);
  return {up: get('limit_up_count'), down: get('limit_down_count'), broken: get('broken_limit_count')};
}

function recentStructureFact(stamp) {
  const time = Date.parse(stamp || '');
  if (!Number.isFinite(time) || time > Date.now() + 120000) return false;
  if (shanghaiClock(new Date(time)).date !== shanghaiClock().date) return false;
  const parts = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date()).split(':').map(Number);
  const minute = parts[0] * 60 + parts[1];
  const trading = (minute >= 570 && minute < 690) || (minute >= 780 && minute < 900);
  return !trading || Date.now() - time <= 20 * 60000;
}

function limitCountText(data) {
  const {up, down, broken} = intradayCounts(data);
  return `涨停${up ?? '待更新'} / 跌停${down ?? '待更新'} / 炸板${broken ?? '待更新'}`;
}

function intradayActionText(data, strong, risks, sentiment) {
  const actions = arrayTextItems(data.actions);
  if (actions.length) {
    return {
      title: `看${Math.min(actions.length, 3)}个验证信号`,
      detail: actions.slice(0, 3).join("；")
    };
  }
  if (sentiment.cls === "warn" || risks.length >= 2) {
    return { title: "先控风险", detail: "只看前排承接，弱线不做反抽" };
  }
  if (strong.length) {
    return { title: "跟随主线", detail: "优先前排确认，后排只做观察" };
  }
  return { title: "等待确认", detail: "没有共振前降低操作频率" };
}

function intradayWidthSignal(data, sentiment) {
  const {up, down, broken} = intradayCounts(data);
  if ([up, down, broken].some(v => v === null)) {
    return { title: limitCountText(data), detail: "统计未齐，不能据此判断短线情绪改善", cls: "neutral" };
  }
  const cls = down >= 20 || broken >= 30 ? "risk" : up >= 70 && down <= 10 ? "good" : "action";
  return {
    title: `涨停${up} / 跌停${down} / 炸板${broken}`,
    detail: sentiment.title,
    cls
  };
}

function intradayRiskSpreadSignal(data, risks) {
  const {down, broken} = intradayCounts(data);
  const riskNames = risks.slice(0, 2).map(t => themeDisplayName(t)).join(" / ");
  if (down >= 20 || broken >= 30) {
    return {
      title: down >= 20 ? "跌停股仍多" : "涨停后打开的股票较多",
      detail: riskNames ? `${riskNames}；看跌停和炸板是否继续扩散` : "看跌停和炸板是否继续扩散",
      cls: "risk"
    };
  }
  if (riskNames) {
    return { title: "局部风险线", detail: `${riskNames}；只作为回避证据，不替代今日结论`, cls: "warn" };
  }
  if (down === null || broken === null) return {title: '风险扩散情况待确认', detail: '跌停或炸板统计不完整，不能理解为没有风险', cls: 'neutral'};
  return { title: "尚未触发扩散预警", detail: "已有跌停和炸板统计未触发预警；仍需关注个股风险", cls: "neutral" };
}

function intradayIndexSignal(data) {
  const indices = intradayIndexItems(data).slice(0, 6);
  if (!indices.length) return { title: "指数待更新", detail: "优先读取A股核心指数", cls: "neutral" };
  const parsed = indices.map(item => Number(item.change_pct ?? item.pct ?? 0)).filter(Number.isFinite);
  const upCount = parsed.filter(v => v > 0).length;
  const downCount = parsed.filter(v => v < 0).length;
  const worst = indices
    .map(item => ({ name: item.name || item.market || "指数", pct: Number(item.change_pct ?? item.pct ?? 0) }))
    .filter(item => Number.isFinite(item.pct))
    .sort((a, b) => a.pct - b.pct)[0];
  const best = indices
    .map(item => ({ name: item.name || item.market || "指数", pct: Number(item.change_pct ?? item.pct ?? 0) }))
    .filter(item => Number.isFinite(item.pct))
    .sort((a, b) => b.pct - a.pct)[0];
  if (downCount >= Math.max(3, upCount + 2)) {
    return {
      title: "指数偏弱",
      detail: worst ? `${worst.name}${formatPct(worst.pct)}；先看是否止跌` : `${downCount}个核心指数下跌`,
      cls: "risk"
    };
  }
  if (upCount >= Math.max(3, downCount + 2)) {
    return {
      title: "指数偏强",
      detail: best ? `${best.name}${formatPct(best.pct)}；看是否带动宽度` : `${upCount}个核心指数上涨`,
      cls: "good"
    };
  }
  return { title: "指数涨跌不一", detail: `${upCount}涨 / ${downCount}跌，再看多数股票是涨还是跌`, cls: "action" };
}

function intradayReading(data) {
  if (!/^指数截至.*宽度截至/.test(data.sentiment?.judgement || "")) return "";
  const b = data.market_structure_facts?.breadth;
  if (!b || !recentStructureFact(b.as_of) || b.trade_date !== data.trade_date ||
      ![b.advance_count,b.decline_count].every(Number.isInteger)) return "涨跌家数暂未更新，先看指数和个股表现。";
  return b.advance_count > b.decline_count ? "上涨股票更多，观察领涨股能否带动同行。" :
    b.advance_count < b.decline_count ? "下跌股票更多，指数上涨不代表多数股票在涨。" : "上涨和下跌家数相同。";
}

function renderCodexIntraday(data) {
  const sentiment = intradayMood(data);
  const themes = getIntradayThemes(data);
  const strong = themes.filter(isPriorityTheme).slice(0, 3);
  const risks = themes
    .filter(t => isAvoidTheme(t) && !strong.some(s => trendName(s) === trendName(t)))
    .slice(0, 3);
  const afternoonAdvice = intradayAdviceItems(data);
  const action = intradayActionText(data, strong, risks, sentiment);
  const indexSignal = intradayIndexSignal(data);
  const widthSignal = intradayWidthSignal(data, sentiment);
  const riskSignal = intradayRiskSpreadSignal(data, risks);
  const ranking = buildIntradaySectorLists(data);
  const strongText = ranking.conceptTop.slice(0, 3).map(t => `${t.name} ${formatPct(t.change_pct)}`).join(" / ") || "板块涨跌行情暂未更新";
  const riskText = risks.map(t => themeDisplayName(t)).join(" / ") || "暂无明确风险证据";
  const originalAdvice = intradayObservationItems(afternoonAdvice, action);
  const countsComplete = Object.values(intradayCounts(data)).every(v => v !== null);
  const breadth = data.market_structure_facts?.breadth || {};
  const breadthComplete = recentStructureFact(breadth.as_of) && ['advance_count', 'decline_count', 'flat_count'].every(k => availableNumber(breadth[k]) !== null);
  const replacedMissing = originalAdvice.filter(item => countsComplete && breadthComplete && /涨跌家数|涨跌停结构|全A/.test(item) && /尚未取得|未取得|缺失/.test(item) && !/推断|行动|等待.*后/.test(item));
  const adviceItems = originalAdvice.filter(item => !replacedMissing.includes(item));
  const mainLine = themes[0] ? trendName(themes[0]) : "等待主线确认";
  const autoReading = intradayReading(data);
  if (autoReading && /^盘后核验/.test(adviceItems[0] || "")) {
    action.title = "下个交易日先看什么";
    adviceItems.splice(0,1,"先看今天领涨的行业是否仍有多只股票上涨。若只有一只冲高、同行多数下跌，先别追。");
  }
  const mainLineStatus = autoReading && themes[0]?.name==="盘中市场状态" ?
    (ranking.industryTop.slice(0,2).map(q=>q.name+" "+formatPct(q.change_pct)).join("、") || "暂无行业排名") :
    themes[0]?.status || data.summary || "看强方向是否继续扩散";

  let html = `
    <div class="subsection intraday-snapshot">
      <h3>盘中事实速读</h3>
      ${!autoReading && (data.sentiment?.judgement || data.sentiment?.interpretation) ? `<details class="intraday-analysis-history"><summary>上次判断 · ${escapeHtml(formatUpdateTime(data.analysis_time || data.timestamp) || "时间待确认")}</summary><p>${escapeHtml(data.sentiment.judgement || data.sentiment.interpretation)}</p></details>` : ""}
      <div class="snapshot-grid">
        <div class="snapshot-item snapshot-wide">
          <span>${themes[0]?.type === 'strong_line' && !/未确认|观察|待/.test(mainLineStatus) ? '当前主线' : '重点观察'}</span>
          <b>${escapeHtml(mainLine)}</b>
          <em>${escapeHtml(mainLineStatus)}</em>
        </div>
        <div class="snapshot-item">
          <span>指数</span>
          <b>${escapeHtml(indexSignal.title)}</b>
          <em>${escapeHtml(indexSignal.detail)}</em>
        </div>
        <div class="snapshot-item">
          <span>短线情绪</span>
          <b>${escapeHtml(widthSignal.title)}</b>
          <em>${escapeHtml(widthSignal.detail)}</em>
        </div>
        <div class="snapshot-item">
          <span>多数股票在涨还是跌</span>
          <b>${breadthComplete ? `上涨${breadth.advance_count} / 下跌${breadth.decline_count} / 平盘${breadth.flat_count}` : '涨跌家数待更新'}</b>
          <em>${breadthComplete ? `${escapeHtml(formatUpdateTime(breadth.as_of))} · ${escapeHtml(breadth.source_name || '')}；${breadth.missing_quote_count || 0}只缺报价未计入` : '不能用涨跌停数量代替全市场涨跌家数'}</em>
        </div>
        <div class="snapshot-item">
          <span>${escapeHtml(ranking.strengthTitle.replace(' Top 3', ''))}</span>
          <b>${escapeHtml(strongText)}</b>
          <em>按涨跌幅排序；相对抗跌不代表已经上涨，也不是买入建议</em>
        </div>
        <div class="snapshot-item">
          <span>风险证据</span>
          <b>${escapeHtml(riskSignal.title)}</b>
          <em>${escapeHtml(riskSignal.detail)}</em>
        </div>
        <div class="snapshot-item snapshot-wide">
          <span>盘中观察</span>
          <b>${escapeHtml(action.title)}</b>
          <ul class="snapshot-list">
            ${adviceItems.map(item => `<li>${escapeHtml(item)}</li>`).join("")}
          </ul>
          ${replacedMissing.length ? `<p>统计已补齐；上次分析尚未纳入这些新数据，原判断未改写。</p><details><summary>查看原分析中的数据限制</summary>${replacedMissing.map(x => `<p>${escapeHtml(x)}</p>`).join('')}</details>` : ''}
        </div>
      </div>
    </div>
  `;

  let analysisEl = document.getElementById('intraday-analysis');
  if (!analysisEl) {
    analysisEl = document.createElement('div');
    analysisEl.id = 'intraday-analysis';
    const indicesEl = document.getElementById('intraday-indices');
    indicesEl.parentNode.insertBefore(analysisEl, indicesEl.nextSibling);
  }
  analysisEl.innerHTML = html;
  analysisEl.style.display = 'block';
}

function intradayObservationItems(items, action) {
  const source = (Array.isArray(items) && items.length) ? items.slice(0, 3) : [action.detail];
  return source
    .flatMap(item => String(item || "").split(/[；;]/))
    .map(cleanObservationText)
    .filter(Boolean);
}

function cleanObservationText(text) {
  return String(text || "")
    .replace(/^[；;\s]+/g, "")
    .replace(/[；;\s]+$/g, "")
    .trim();
}

function intradayIndexItems(data) {
  if (Array.isArray(data.indices)) return data.indices;
  if (data.indices && typeof data.indices === "object") return data.indices;
  const index = data.index || {};
  if (Array.isArray(index.indices)) return index.indices;
  if (Array.isArray(index.a_share_indices)) return index.a_share_indices;
  if (Array.isArray(index.a_share_close_reference)) return normalizeIndexItems(index.a_share_close_reference);
  if (Array.isArray(index.A_share_close_reference)) return normalizeIndexItems(index.A_share_close_reference);
  if (Array.isArray(index.hk_indices)) return index.hk_indices;
  if (Array.isArray(index.HK_close_window_snapshot)) {
    const priority = ["hkHSI", "hkHSTECH", "hk00981", "hk01347", "hk01024", "hk00020"];
    return priority
      .map(code => index.HK_close_window_snapshot.find(item => item.code === code))
      .filter(Boolean)
      .map(item => ({
        name: item.name || item.code,
        change_pct: item.change_pct,
        close: item.price,
        note: item.quote_time ? `快照 ${item.quote_time.slice(11)}` : ""
      }));
  }
  return [];
}

function normalizeIndexItems(items) {
  return items.map(item => ({
    ...item,
    close: item.close ?? item.price
  }));
}

function renderIntradaySentimentBlock(sentiment) {
  const items = Object.entries(sentiment || {}).filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!items.length) return "";
  const judgement = sentiment.judgement || sentiment.interpretation || "";
  const headline = judgement ? `<div class="breadth"><b>${escapeHtml(judgement)}</b></div>` : "";
  let html = `<div class="subsection"><h3>📈 盘面情绪</h3>${headline}<ul class="news-list">`;
  for (const [k, v] of items) {
    if (["judgement", "interpretation"].includes(k)) continue;
    const label = intradaySentimentLabel(k);
    html += `<li><b>${label}</b>：${escapeHtml(formatDisplayValue(v))}</li>`;
  }
  html += '</ul></div>';
  return html;
}

function intradayAdviceItems(data) {
  const midday = cached("data/midday.json") || {};
  const items = [
    ...arrayTextItems(data.actions),
    ...arrayTextItems(data.afternoon_watch),
    ...arrayTextItems(midday.afternoon_watch)
  ];
  return uniqueList(items).filter(Boolean);
}

function arrayTextItems(value) {
  return (Array.isArray(value) ? value : (value ? [value] : [])).map(displaySignalText).filter(Boolean);
}

function displaySignalText(item) {
  if (typeof item === "string") return investorText(item);
  if (!item || typeof item !== "object") return "";
  if (item.metric) return structuredSignalText(item);
  const body = signalTextValue(item.strategy || item.text || item.action || item.note || item.reason || item.detail || item.watch_next || "");
  const label = item.level || item.status || item.name || item.title || item.metric || item.type || "";
  if (label && body) return investorText(`${label}：${body}`);
  return investorText(body || label || structuredSignalText(item));
}

function signalTextValue(value) {
  if (Array.isArray(value)) return value.map(signalTextValue).filter(Boolean).join("；");
  if (value && typeof value === "object") return displaySignalText(value);
  return String(value || "");
}

function structuredSignalText(item) {
  if (!item || typeof item !== "object") return "";
  const labels = {pct: '涨跌幅', sector_pct: '行业涨跌幅', change_pct: '个股涨跌幅', limit_up_count: '涨停家数', limit_down_count: '跌停家数', amount_yi: '成交额（亿元）', volume_ratio: '成交放大倍数', price: '价格'};
  const title = item.label || item.name || item.title || labels[item.metric] || '事实依据';
  const value = item.value !== undefined ? ` ${formatDisplayValue(item.value)}` : "";
  const detail = item.detail || item.text || item.reason || item.note || "";
  return investorText(detail || `${title}${value}`);
}

function investorText(value) {
  return String(value || '').replace(/V2\s*shadow(?:同日)?事实/g, '同日行情统计')
    .replace(/V2\s*shadow/g, '补充行情').replace(/sector_pct/g, '行业涨跌幅')
    .replace(/limit_up_count/g, '涨停家数').replace(/limit_down_count/g, '跌停家数')
    .replace(/\bpct\b/g, '涨跌幅');
}

function renderSectorList(elId, sectors, dir) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (!sectors || !sectors.length) {
    el.innerHTML = '<div class="empty-sm">暂未取得近期板块涨跌行情，不能判断哪些方向更强或更弱。</div>';
    return;
  }
  const cls = dir === 'up' ? 'up' : 'down';
  const rows = sectors.map((s, i) => renderSectorRow(s, i, cls));
  if (rows.length <= 3) {
    el.innerHTML = rows.join("");
    return;
  }
  el.innerHTML = rows.slice(0, 3).join("") + `<details class="compact-details"><summary>展开完整榜单（${rows.length}）</summary>${rows.slice(3).join("")}</details>`;
}

function renderSectorRow(s, i, cls) {
    if (typeof s === "string") s = { name: s };
    const pct = s.change_pct !== undefined ? s.change_pct : (s.pct !== undefined ? s.pct : null);
    if (typeof pct === 'number') cls = pct < 0 ? 'down' : pct > 0 ? 'up' : 'neutral';
    const detail = s.detail || s.status || "";
    const barW = pct != null ? Math.min(Math.abs(pct) * 5, 100) : 0;
    const pctStr = pct != null ? `${pct > 0 ? '+' : ''}${pct}%` : '';
    return `<div class="sector-row">
      <span class="rank">${i + 1}</span>
      <span class="sector-name">${escapeHtml(s.name || s.sector || "未命名板块")}${detail ? ` <span class="muted" style="font-size:10px">${escapeHtml(detail)}</span>` : ''}</span>
      <span class="sector-pct ${cls}">${pctStr}</span>
      <div class="bar"><div class="bar-fill ${cls}" style="width:${barW}%"></div></div>
    </div>`;
}

function buildIntradaySectorLists(data) {
  const normalize = (items, kind) => (Array.isArray(items) ? items : []).flatMap(row => {
    const raw = row?.change_pct ?? row?.pct;
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return [];
    const pct = Number(String(raw).replace(/%$/, ''));
    const value = String(row.quote_time || row.timestamp || row.as_of || '');
    const stamp = /^\d{14}$/.test(value) ? value.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3T$4:$5:$6+08:00') : value;
    const at = new Date(stamp);
    const now = new Date();
    const age = now - at;
    const sameDay = at.toLocaleDateString('en-CA', {timeZone:'Asia/Shanghai'}) === now.toLocaleDateString('en-CA', {timeZone:'Asia/Shanghai'});
    // Lunch/after-close records remain readable with their original times.
    const localHour = Number(now.toLocaleTimeString('en-GB', {timeZone:'Asia/Shanghai', hour:'2-digit', hour12:false}));
    const quoteParts = at.toLocaleTimeString('en-GB', {timeZone:'Asia/Shanghai', hour12:false}).split(':').map(Number);
    const quoteMinute = quoteParts[0] * 60 + quoteParts[1];
    const ttl = localHour === 12 && quoteMinute >= 11 * 60 ? 2 * 3600000 : localHour >= 15 && quoteMinute >= 14 * 60 + 45 ? 10 * 3600000 : 30 * 60000;
    if (!Number.isFinite(pct) || !Number.isFinite(at.getTime()) || !sameDay || age < -120000 || age > ttl || !row.source || !row.name) return [];
    const quoteClock = at.toLocaleTimeString('en-GB', {timeZone:'Asia/Shanghai', hour12:false, hour:'2-digit', minute:'2-digit'});
    const sourceName = row.source === '腾讯财经HTTP' ? '腾讯财经' : row.source;
    return [{...row, change_pct:pct, detail:`${kind} · ${quoteClock} · ${sourceName}`}];
  });
  const conceptTop = normalize(data.concept_top5 || data.concept_top || data.conceptTop, '概念');
  const conceptBottom = normalize(data.concept_bottom5 || data.concept_bottom || data.conceptBottom, '概念');
  const industryTop = normalize(data.industry_top5 || data.industry_top || data.industryTop, '行业');
  const industryBottom = normalize(data.industry_bottom5 || data.industry_bottom || data.industryBottom, '行业');
  const useConcept = conceptTop.length > 0 && conceptBottom.length > 0;
  const top = (useConcept ? conceptTop : industryTop).sort((a,b) => b.change_pct-a.change_pct);
  const bottom = (useConcept ? conceptBottom : industryBottom).sort((a,b) => a.change_pct-b.change_pct);
  const kind = useConcept ? '概念' : '行业';
  return {
    conceptTop: top,
    conceptBottom: bottom,
    strengthTitle: top.length ? `${top[0].change_pct > 0 ? '涨幅靠前' : '相对抗跌'}${kind} Top 3` : '板块强弱待更新',
    riskTitle: bottom.length ? `${bottom[0].change_pct < 0 ? '跌幅靠前' : '涨幅落后'}${kind} Top 3` : '板块风险待更新',
    industryTop,
    industryBottom,
    hasAny: !!(top.length || bottom.length)
  };
}

function trendName(item) {
  const raw = typeof item === "string" ? item : (item?.name || item?.sector || item?.theme || item?.title || "未命名主线");
  return normalizeThemeName(raw);
}

function normalizeThemeName(value) {
  const cleaned = String(value || "")
    .replace(/^(主线变化|新线观察|替代观察|验证|机会|风险)\s*[：:]\s*/g, "")
    .replace(/\s+有升温迹象.*$/g, "")
    .trim();
  if (/医药修复链|化学制药|创新药|CRO/.test(cleaned)) return "创新药/CRO";
  if (/老登风格切换|券商|证券|保险|白酒|畜牧|权重/.test(cleaned)) return "金融/消费权重";
  return cleaned || "未命名主线";
}

function themeDisplayName(item) {
  const name = trendName(item);
  const text = [name, item?.status, item?.continuity, item?.risk, ...themeStockText(item)].join(" ");
  if (/汽车零部件|汽车零部|机器人|通用设备|自动化设备/.test(text) && /机器人|通用设备|自动化设备/.test(text)) {
    return "机器人/工业自动化";
  }
  if (/电子布|玻纤|PCB|覆铜板/.test(text)) return "PCB材料链";
  if (/半导体设备|CMP设备|刻蚀|沉积|清洗/.test(text)) return "半导体设备";
  if (/封装|封测|华天科技|长电科技|甬矽电子|通富微电|晶方科技/.test(text)) return "半导体封装";
  if (/半导体材料|光刻胶|硅片|硅材料|CMP抛光|靶材/.test(text)) return "半导体材料";
  if (/CPO|光模块|光通信/.test(text)) return "CPO/光模块";
  if (/存储|HBM|DDR|兆易|澜起|佰维|江波龙/.test(text)) return "存储/HBM";
  if (/AI应用|视频生成|办公|软件|传媒/.test(text)) return "AI应用";
  if (/化学制药|创新药|原料药|医药/.test(text)) return "创新药/CRO";
  if (/券商|证券|保险|白酒|畜牧|权重/.test(text)) return "金融/消费权重";
  return name;
}

function themeSubDirections(item) {
  const name = trendName(item);
  const text = [name, item?.status, item?.continuity, item?.risk, ...themeStockText(item)].join(" ");
  const rules = [
    ["汽车零部件", /汽车零部件|汽车零部|飞龙股份|圣龙股份|明新旭腾|晋拓股份/],
    ["机器人", /机器人|绿的谐波|埃斯顿|中大力德|优必选/],
    ["通用设备", /通用设备|日发精机|夏厦精密|杭齿前进|丰光精密/],
    ["自动化设备", /自动化设备|步科股份|雷赛智能|中控技术|汇川技术/],
    ["半导体设备", /半导体设备|北方华创|中微公司|华海清科|芯源微|拓荆科技/],
    ["半导体封装", /封装|封测|华天科技|长电科技|甬矽电子|通富微电|晶方科技/],
    ["半导体材料", /半导体材料|雅克科技|安集科技|江丰电子|中巨芯|南大光电|晶瑞电材/],
    ["CPO/光模块", /CPO|光模块|新易盛|中际旭创|天孚通信|光迅科技/],
    ["存储/HBM", /存储|HBM|兆易创新|澜起科技|佰维存储|江波龙/],
    ["PCB材料", /PCB|电子布|玻纤|覆铜板|中国巨石|国际复材|生益科技|沪电股份|胜宏科技/],
    ["AI应用", /AI应用|视频生成|昆仑万维|金山办公|智谱|商汤|快手/],
    ["医药", /化学制药|创新药|原料药|恒瑞|科伦|百济|艾力斯/],
    ["老登切换", /券商|证券|保险|白酒|畜牧|权重/]
  ];
  return rules.filter(([, re]) => re.test(text)).map(([label]) => label).slice(0, 6);
}

function renderThemeSubTags(item) {
  const tags = themeSubDirections(item);
  return tags.length ? `<div class="topic-related theme-subtags">${tags.map(tag => `<span>${escapeHtml(tag)}</span>`).join("")}</div>` : "";
}

function themeStockText(item) {
  const stocks = item?.stocks || item?.leaders || item?.representatives || [];
  if (!Array.isArray(stocks)) return [String(stocks || "")];
  return stocks.map(stock => typeof stock === "string" ? stock : (stock?.name || stock?.symbol || stock?.code || "")).filter(Boolean);
}

function trendStatus(item) {
  if (!item || typeof item === "string") return "";
  return item.status || item.state || item.judgement || item.action || "";
}

function intradaySentimentLabel(key) {
  return {
    market: "大盘",
    limit_up_count: "涨停数",
    limit_down_count: "跌停数",
    limit_diff: "涨跌停差值",
    broken_limit_count: "炸板数",
    limit_up_pct_estimated: "涨停占比估算",
    limit_down_pct_estimated: "跌停占比估算",
    compare_with_last: "较上一时点",
    limit_ratio: "涨跌停比",
    judgement: "情绪判断",
    interpretation: "解读",
    silan_micro: "士兰微",
    nanda_opto: "南大光电"
  }[key] || key.replace(/_/g, " ");
}

function externalLabel(key) {
  return {
    nikkei225_change_pct: "日经225",
    kospi_change_pct: "韩国KOSPI",
    samsung_change_pct: "三星电子",
    sk_hynix_change_pct: "SK海力士",
    tokyo_electron_change_pct: "东京电子",
    advantest_change_pct: "Advantest",
    judgement: "判断",
    indices: "指数",
    hot_sectors: "强势方向",
    weak_sectors: "弱势方向",
    conclusion: "结论",
    reason: "原因"
  }[key] || key.replace(/_/g, " ");
}

function formatDisplayValue(value) {
  if (Array.isArray(value)) return value.map(formatDisplayValue).join("、");
  if (value && typeof value === "object") {
    return Object.entries(value)
      .map(([k, v]) => `${externalLabel(k)}：${formatDisplayValue(v)}`)
      .join("；");
  }
  if (typeof value === "number") return `${value > 0 ? "+" : ""}${value.toFixed(2).replace(/\.00$/, "")}`;
  return String(value ?? "");
}

function formatMarketTag(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  const name = item.name || item.symbol || item.market || item.sector || item.source_asset || "";
  const pct = item.change_pct !== undefined ? ` ${formatPct(item.change_pct)}` : "";
  const status = item.status || item.strength || item.note || item.impact || "";
  return `${name}${pct}${status ? `：${status}` : ""}`;
}

function formatPct(value) {
  if (typeof value === "string") return value;
  if (typeof value !== "number") return "--";
  return `${value > 0 ? "+" : ""}${value}%`;
}

function pctClass(value) {
  if (typeof value === "string") return value.trim().startsWith("-") ? "down" : "up";
  return typeof value === "number" && value < 0 ? "down" : "up";
}

function renderIndexRow(indices) {
  if (Array.isArray(indices)) {
    return indices.map(i => {
      const v = i.change_pct !== undefined ? i.change_pct : i.pct;
      const note = i.note ? ` <span class="muted">${escapeHtml(i.note)}</span>` : "";
      const close = i.close !== undefined ? ` <span class="muted">${formatIndexClose(i.close)}</span>` : "";
      return `<span class="index-item">${escapeHtml(i.name || i.market || "指数")}${close} <span class="${pctClass(v)}">${formatPct(v)}</span>${note}</span>`;
    }).join("");
  }
  return Object.entries(indices).map(([name, v]) => {
    const value = typeof v === "object" && v !== null ? (v.change_pct ?? v.pct ?? v.value) : v;
    const close = typeof v === "object" && v !== null && v.close !== undefined ? ` <span class="muted">${formatIndexClose(v.close)}</span>` : "";
    return `<span class="index-item">${escapeHtml(externalLabel(name))}${close} <span class="${pctClass(value)}">${formatPct(value)}</span></span>`;
  }).join("");
}

function formatIndexClose(value) {
  return typeof value === "number" ? value.toFixed(2) : escapeHtml(value);
}

function splitPremarketText(text) {
  if (Array.isArray(text)) return text.flatMap(splitPremarketText);
  const raw = String(text || "").trim();
  if (!raw) return [];
  return raw
    .replace(/；/g, "。\n")
    .replace(/; /g, "。\n")
    .split(/\n|(?<=。)/)
    .map(s => s.trim().replace(/。$/, ""))
    .filter(Boolean);
}

function renderBulletList(items, className = "news-list") {
  const list = (items || []).map(item => String(item || "").trim()).filter(Boolean);
  if (!list.length) return "";
  return `<ul class="${className}">${list.map(item => `<li>${escapeHtml(investorText(item))}</li>`).join("")}</ul>`;
}

function takePremarketPoints(text, limit = 2, maxLength = null) {
  return splitPremarketText(text)
    .slice(0, limit)
    .map(item => maxLength ? truncateText(item, maxLength) : item);
}

function summarizePremarketStrategy(text) {
  const raw = String(text || "");
  if (raw.includes("扩产+技术迭代") || raw.includes("BOM/token")) {
    return [
      "核心结论：扩产/技术迭代逻辑只算部分确认偏弱，今日先看风险释放，不预设修复。",
      "板块判断：半导体硬件不作日内强主线；观察AI应用、创新药、低位资源，风险在设备材料、存储、PCB/CPO。",
      "判断依据：看半导体跌停是否收缩、北方/雅克是否开板、港股中芯/华虹是否止跌；核心继续封跌停则维持风险线。"
    ];
  }
  const blocks = raw.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  const core = blocks.find(b => b.startsWith("1）")) || blocks[0] || "";
  const verify = blocks.find(b => b.startsWith("5）")) || "";
  const upgrade = blocks.find(b => b.startsWith("3）")) || "";
  return [
    core.replace(/^1）一句话结论[:：]?/, "核心结论："),
    upgrade.replace(/^3）板块升降级[:：]?/, "板块判断："),
    verify.replace(/^5）今日重点验证指标和失效条件[:：]?/, "验证条件：")
  ].filter(Boolean);
}

function truncateText(text, maxLength = 140) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  return raw.length > maxLength ? `${raw.slice(0, maxLength)}...` : raw;
}

function renderMappingChain(items) {
  if (!items || !items.length) return "";
  return '<ul class="news-list mapping-chain">' + items.slice(0, 2).map(item => {
    if (typeof item === "string") return `<li>${escapeHtml(item)}</li>`;
    const source = item.source_asset || item.source || item.name || "映射标的";
    const pct = item.change_pct !== undefined ? ` ${formatPct(item.change_pct)}` : "";
    const reason = item.reason ? `：${escapeHtml(item.reason)}` : "";
    const target = item.a_share_mapping || item.target || item.mapping || "";
    const logic = item.mapping_logic || item.logic || "";
    return `<li><b>${escapeHtml(source)}${escapeHtml(pct)}</b>${reason}${target ? `<br><span class="muted">→ ${escapeHtml(target)}</span>` : ""}${logic ? `<br><span class="muted">逻辑：${escapeHtml(logic)}</span>` : ""}</li>`;
  }).join("") + '</ul>';
}

/* =========================
   盘前简报
========================= */
function premarketPlanState(data, now = new Date()) {
  const hasTradeDate = Object.prototype.hasOwnProperty.call(data, 'trade_date');
  const raw = String(hasTradeDate ? data.trade_date : (data.date || ''));
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) && !Number.isNaN(Date.parse(raw)) && new Date(`${raw}T12:00:00Z`).toISOString().slice(0, 10) === raw ? raw : '';
  const clock = shanghaiClock(now);
  const analysisMs = Math.max(parseTimestampMs(data.analysis_time), parseTimestampMs(data.timestamp));
  if (hasTradeDate && Object.prototype.hasOwnProperty.call(data, 'date') && data.trade_date !== data.date) return {date: '', state: 'unknown', label: '适用交易日待核对'};
  if (!parseTimestampMs(data.timestamp)) return {date, state: 'unknown', label: '分析时间待确认'};
  if (analysisMs > now.getTime() + 120000) return {date, state: 'uncertain', label: '分析时间异常，等待核对'};
  if (!date) return {date: '', state: 'unknown', label: '适用交易日待确认'};
  if (date > clock.date) return {date, state: 'upcoming', label: '待开盘验证的预案'};
  if (date < clock.date || clock.minute >= 690) return {date, state: 'historical', label: '盘前预案回看'};
  return {date, state: 'pending', label: '盘前预案，仍需竞价和开盘确认'};
}

function renderUpcomingPlanLink() {
  const data = cached('data/premarket.json');
  if (!data) return '';
  const plan = premarketPlanState(data);
  if (liveSession() && plan.date===shanghaiClock().date && plan.state==="pending" &&
      !data.opening_brief?.historical && data.opening_brief?.plans?.length)
    return '<div class="plan-notice"><b>盘中验证</b><a href="#section-alerts">查看盘前关注的方向有没有走强 →</a></div>';
  if (!['upcoming', 'pending'].includes(plan.state)) return '';
  return `<div class="plan-notice"><b>${escapeHtml(plan.date)} 盘前预案已准备</b><span>尚未确认的观察计划；下方行情仍以各自时间为准。</span><a href="#section-premarket">查看关注方向和验证条件 →</a></div>`;
}

function renderPremarketPlanMeta(data) {
  const plan = premarketPlanState(data);
  return `<div class="plan-notice"><b>${escapeHtml(plan.date || '日期待确认')} · ${escapeHtml(plan.label)}</b><span>分析时间：${escapeHtml(formatUpdateTime(data.analysis_time || data.timestamp) || '待确认')}（北京时间）。预案中的条件不代表已经触发。</span></div>`;
}

function renderPremarketConditions(data) {
  return [
    ['opening_plan', '开盘后按什么顺序观察', ''],
    ['invalidation_conditions', '出现这些情况，原判断失效', 'risk']
  ].map(([key, title, cls]) => {
    const rows = arrayTextItems(data[key]);
    return rows.length ? `<div class="subsection premarket-conditions ${cls}"><h3>${title}</h3>${renderBulletList(rows.map(userFacingText), 'premarket-points')}</div>` : '';
  }).join('');
}

function renderPremarketMappings(items, title) {
  if (!Array.isArray(items) || !items.length) return '';
  const stockNames = value => arrayTextItems(value).map(userFacingText).join(' / ');
  return `<div class="subsection"><h3>${escapeHtml(title)}</h3><p class="muted">消息与相关公司的对应关系，仅为观察清单；是否成立仍看确认与失效条件。</p><div class="mapping-grid">${items.map(item => {
    if (!item || typeof item !== 'object') return '';
    return `<article class="mapping-card"><h4>${escapeHtml(userFacingText(item.theme || item.name || '待确认方向'))}</h4>
      ${item.read ? `<p>${escapeHtml(userFacingText(item.read))}</p>` : ''}
      ${item.core ? `<p><b>重点观察</b> ${escapeHtml(stockNames(item.core))}</p>` : ''}
      ${item.elastic ? `<p><b>同方向观察</b> ${escapeHtml(stockNames(item.elastic))}</p>` : ''}
      ${item.pressure ? `<p class="mapping-risk"><b>风险提示</b> ${escapeHtml(stockNames(item.pressure))}</p>` : ''}</article>`;
  }).join('')}</div></div>`;
}

function renderPremarketNews(items) {
  if (!Array.isArray(items) || !items.length) return '';
  return `<details class="investor-details"><summary>周末消息与来源（${items.length}条）</summary><ul class="news-list">${items.map(item => {
    if (typeof item === 'string') return `<li>${escapeHtml(userFacingText(item))}</li>`;
    const url = /^https?:\/\//i.test(item?.url || '') ? item.url : '';
    return `<li>${escapeHtml(userFacingText(item?.text || item?.title || ''))}${item?.source ? `<br><span class="muted">来源：${escapeHtml(item.source)}</span>` : ''}${url ? ` · <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">查看原文</a>` : ''}</li>`;
  }).join('')}</ul></details>`;
}

function openingBrief(data) {
  const brief = data.opening_brief;
  if (!brief) return "";
  const esc = escapeHtml;
  let html = '<div class="subsection"><h3>' + esc(data.trade_date) + (brief.historical ? ' · 开盘前消息回看（事后补查）' : ' · 开盘先看什么') + '</h3>';
  if (brief.historical) html += '<p class="muted">下列消息和观察条件为事后整理，不是当时发出的提醒。</p>';
  const index = brief.quotes.filter(q => q.group === "美股" && /^(道琼斯|标普500|纳斯达克)$/.test(q.name));
  if (index.length) {
    const up = index.filter(q=>q.pct>0).length, down = index.filter(q=>q.pct<0).length;
    html += '<b>' + (down===3 ? "美股三大指数收跌，先看A股能否低开后企稳。" :
      up===3 ? "美股三大指数收涨，先看A股高开后能否稳住。" : "隔夜美股：") + '</b> ';
  }
  for (const group of ["美股", "日韩", "港股竞价"]) {
    const rows = brief.quotes.filter(q => q.group === group);
    if (rows.length) html += '<p>' + esc(group + " · " + rows.map(q => q.name + formatPct(q.pct) + " " + q.at.slice(11,16)).join("　")) + '</p>';
    else html += '<span class="muted">' + (group==="日韩" ? "日经225、韩国综合指数暂无盘前报价。 " : group + '暂无盘前报价　') + '</span>';
  }
  if (brief.prior.length) html += '<p>' + esc(brief.previous + " 行业表现 · " + brief.prior.join(" ")) + '</p>';
  if (brief.lesson && !brief.historical) html+='<p class="recap-cell next"><b>上次复盘提醒 · '+esc(brief.previous)+'</b> '+esc(brief.lesson)+'</p>';
  if (brief.auction.length) {
    const rows = brief.auction;
    html += '<p>' + esc("A股竞价 · 跟踪的" + rows.length + "只中，" + rows.filter(q=>q.change_pct>0).length + "只高开、" +
      rows.filter(q=>q.change_pct<0).length + "只低开。" + [rows[0],rows[rows.length-1]].map(q=>q.name + formatPct(q.change_pct)).join("，")) + '</p>';
  }
  html += '<div class="opportunity-watch-grid">' + brief.plans.map(q =>
    '<div class="opportunity-watch-card"><b>' + esc(q.theme + " · " + q.stance) + '</b><p>' + esc(q.why) +
    '</p>' + (q.link ? '<p>'+esc(q.link)+'</p>' : '') + esc(q.watch) + '<p class="down">' + esc(q.stop) + '</p></div>').join("") + '</div>';
  if (brief.news.length) html += '<h3>隔夜至开盘前 · 东方财富快讯</h3><ul class="news-list">' +
    brief.news.map(q => '<li>' + esc(q.at.slice(5,16).replace("T"," ") + " " + q.group + " · ") +
      (/^https:\/\/finance\.eastmoney\.com\/a\/\d+\.html$/.test(q.url) ? '<a target="_blank" rel="noopener noreferrer" href="' +
      esc(q.url) + '">' + esc(q.title) + '</a>' : esc(q.title)) + " " + esc(q.codes.join("、")) + '</li>').join("") + '</ul>';
  else html += '<p>盘前新闻暂未取到，先看已更新的行情。</p>';
  return html + '</div>';
}

function renderPremarket(data) {
  updatePanelMeta("premarket", data.opening_brief?.historical ? data.timestamp : data.opening_brief?.ready_at || data.timestamp);
  const el = document.getElementById("premarket");
  let html = "";
  const concisePremarket = typeof data.strategy === "string";
  html += openingBrief(data);
  if (data.opening_brief && data.generation_mode === "automatic_stage_guard" && !data.a_share_mapping?.length && !data.hk_mapping?.length) {
    const asia = data.us_overnight?.japan_korea || {};
    const extra = [...(asia.indices || []), ...(asia.stocks || []), ...(data.hk_followup?.indices || []), ...(data.hk_followup?.stocks || []), ...(data.hk_followup?.quotes || [])]
      .filter(q => q.available_at?.slice(0,10) === data.trade_date && q.available_at.slice(11,16) >= "09:30" &&
        q.quote_time?.slice(0,10) === data.trade_date && Number.isFinite(q.change_pct) && q.source);
    if (extra.length) html += '<details><summary>开盘后补充的海外行情</summary>' + extra.map(q =>
      '<p>' + escapeHtml(q.name + formatPct(q.change_pct) + " · 报价 " + formatUpdateTime(q.quote_time) +
      " · 取得 " + formatUpdateTime(q.available_at)) + '</p>').join("") + '</details>';
    el.innerHTML = html;
    return;
  }
  html += renderPremarketPlanMeta(data);
  html += renderPremarketDecision(data);
  html += renderPremarketConditions(data);
  if (data.external_updated_at) {
    html += `<p class="muted">外盘行情补充：${escapeHtml(String(data.external_updated_at).replace('T', ' ').slice(0, 16))}；各条行情时间见下方，未改写原盘前分析时间。</p>`;
  }

  // === Codex 格式: 集合竞价 + 情绪判断 ===
  {
    const ctx = data.market_context || {};
    // 竞价情绪
    {
      const mood = (ctx.limit_diff || 0) >= 0 ? 'up' : 'down';
      html += '<div class="subsection"><h3>⚡ 集合竞价确认</h3>';
      if (typeof ctx.limit_up_count === 'number' && typeof ctx.limit_down_count === 'number') {
        html += `<div class="breadth">涨停 <b>${ctx.limit_up_count}</b> / 跌停 <b>${ctx.limit_down_count}</b> · 差值 <span class="${mood}">${ctx.limit_diff ?? ctx.limit_up_count - ctx.limit_down_count}</span> · 涨停:跌停 <b>${ctx.limit_ratio ?? '—'}</b>${ctx.denominator ? `<span class="muted"> (${escapeHtml(ctx.denominator)})</span>` : ''}</div>`;
      } else {
        const waiting = premarketPlanState(data).state === 'upcoming' || (premarketPlanState(data).date === shanghaiClock().date && shanghaiClock().minute < 565);
        html += `<p class="muted"><b>${waiting ? '待竞价' : '竞价统计待补充'}</b> · 尚未取得集合竞价涨跌停统计，不能据此判断开盘情绪。</p>`;
      }
      html += '</div>';
    }
    if (ctx.open_style || ctx.sentiment_judgement || ctx.benefit_themes || ctx.risk_points) {
      html += '<div class="subsection"><h3>🧭 开盘情绪预判</h3>';
      if (ctx.open_style || ctx.sentiment_judgement) {
        html += `<div class="theme-item premarket-lead"><b>${escapeHtml(ctx.open_style || "待判断")}</b></div>`;
        if (ctx.sentiment_judgement) {
          html += renderBulletList(takePremarketPoints(ctx.sentiment_judgement, 4), "premarket-points");
        }
      }
      if (ctx.benefit_themes) {
        html += '<div class="tag-row">受益：' + ctx.benefit_themes.slice(0, 5).map(s => `<span class="tag">${escapeHtml(s)}</span>`).join(" ") + '</div>';
      }
      if (ctx.risk_points) {
        html += '<div class="tag-row">风险：' + ctx.risk_points.slice(0, 5).map(s => `<span class="tag">${escapeHtml(s)}</span>`).join(" ") + '</div>';
      }
      html += '</div>';
    }

    // 总结
    if (data.strategy && typeof data.strategy === 'string') {
      html += `<div class="subsection"><h3>📋 盘前研判</h3>${renderBulletList(summarizePremarketStrategy(data.strategy), "premarket-points")}</div>`;
    }
    if (data.summary && !String(data.summary).includes('日韩早盘见下方')) {
      html += `<div class="subsection"><h3>💡 操作思路</h3>${renderBulletList(takePremarketPoints(data.summary, 4), "premarket-points")}</div>`;
    }

    // 强主线/观察线/风险线 三栏
    if (data.strong_lines || data.watch_lines || data.risk_lines) {
      html += '<div class="subsection"><div class="line-grid">';
      if (data.strong_lines?.length) {
        html += '<div><h3>🔥 预案重点方向 · 待确认</h3>' + renderBulletList(data.strong_lines.map(userFacingText), "news-list strong") + '</div>';
      }
      if (data.watch_lines?.length && !data.watch_lines.every(line => /港股竞价、A股集合竞价/.test(String(line)))) {
        html += '<div><h3>👀 观察线</h3>' + renderBulletList(data.watch_lines.map(userFacingText), "news-list") + '</div>';
      }
      if (data.risk_lines?.length && !data.risk_lines.every(line => /竞价事实到位前禁止/.test(String(line)))) {
        html += '<div><h3>⚠️ 风险线</h3>' + renderBulletList(data.risk_lines.map(userFacingText), "news-list risk") + '</div>';
      }
      html += '</div></div>';
    }

    // 来源
    if (data.sources) {
      const sources = data.sources
        .map(s => typeof s === "string" ? { name: "", url: s } : (s || {}))
        .map(s => ({ name: cleanShortNote(s.name || s.title || s.source || ""), url: s.url || s.href || "" }))
        .filter(s => s.name);
      if (sources.length) {
        html += '<div class="subsection"><span class="muted" style="font-size:11px">数据源：' + sources.map(s => s.url ? `<a href="${s.url}" target="_blank" style="color:#58A6FF">${escapeHtml(s.name)}</a>` : escapeHtml(s.name)).join(" · ") + '</span></div>';
      }
    }
  }

  // === 旧格式兼容: 美股隔夜 + 要闻 + 策略卡片 ===
  if (data.us_overnight) {
    html += '<div class="subsection"><h3>🇺🇸 隔夜外部环境</h3>';
    if (data.external_data_notice) {
      html += `<p class="muted">${escapeHtml(data.external_data_notice)}</p>`;
    }
    if (data.external_refresh_notice) {
      html += `<p class="muted">${escapeHtml(data.external_refresh_notice)}</p>`;
    }
    if (data.us_overnight.conclusion) {
      html += renderBulletList(takePremarketPoints(data.us_overnight.conclusion, 4), "premarket-points");
    }
    if (data.us_overnight.indices) {
      html += '<div class="index-row">' + renderIndexRow(data.us_overnight.indices) + '</div>';
    }
    if (data.us_overnight.reason) {
      html += renderBulletList(takePremarketPoints(data.us_overnight.reason, 3), "premarket-points compact");
    }
    if (data.us_overnight.tech_stocks?.length) {
      html += '<div class="tag-row">重点科技股：' + data.us_overnight.tech_stocks.map(s => `<span class="tag">${escapeHtml(formatMarketTag(s))}</span>`).join(" ") + '</div>';
    }
    if (data.us_overnight.japan_korea) {
      html += renderJapanKoreaMorning(data.us_overnight.japan_korea);
    }
    if (data.us_overnight.hot_sectors?.length) {
      html += '<div class="tag-row">热点：' + data.us_overnight.hot_sectors.map(s => `<span class="tag">${escapeHtml(s)}</span>`).join(" ") + '</div>';
    }
    if (data.us_overnight.weak_sectors?.length) {
      html += '<div class="tag-row">弱势：' + data.us_overnight.weak_sectors.map(s => `<span class="tag">${escapeHtml(s)}</span>`).join(" ") + '</div>';
    }
    if (data.us_overnight.impact_to_a_share) {
      html += `<h3>A股影响</h3>${renderBulletList(takePremarketPoints(data.us_overnight.impact_to_a_share, 4), "premarket-points")}`;
    }
    if (data.us_overnight.mapping_chain && !concisePremarket) {
      html += '<h3>科技映射链</h3>' + renderMappingChain(data.us_overnight.mapping_chain);
    }
    html += '</div>';
  }
  if (data.hk_auction) {
    html += '<div class="subsection"><h3>🇭🇰 港股竞价</h3>';
    if (data.hk_auction.indices) {
      html += '<div class="index-row">' + renderIndexRow(data.hk_auction.indices) + '</div>';
    }
    if (data.hk_auction.sectors?.length) {
      html += '<div class="tag-row">板块：' + data.hk_auction.sectors.map(s => `<span class="tag">${escapeHtml(formatMarketTag(s))}</span>`).join(" ") + '</div>';
    }
    if (data.hk_auction.stocks?.length) {
      html += '<div class="tag-row">代表股：' + data.hk_auction.stocks.slice(0, 6).map(s => `<span class="tag">${escapeHtml(formatMarketTag(s))}</span>`).join(" ") + '</div>';
    }
    if (data.hk_auction.sentiment) {
      html += renderBulletList(takePremarketPoints(data.hk_auction.sentiment, 4), "premarket-points");
    }
    if (data.hk_auction.mapping_chain && !concisePremarket) {
      html += '<h3>港股映射</h3>' + renderMappingChain(data.hk_auction.mapping_chain);
    }
    html += '</div>';
  }
  if (data.hk_followup) {
    html += '<div class="subsection"><h3>🇭🇰 港股开盘后补充</h3>';
    html += `<p class="muted">${escapeHtml(data.hk_followup.note || "开盘后行情，不替代盘前竞价记录。")}</p>`;
    html += '<div class="index-row">' + renderIndexRow(data.hk_followup.indices || []) + '</div>';
    html += '<div class="tag-row">' + (data.hk_followup.stocks || []).map(s => `<span class="tag">${escapeHtml(formatMarketTag(s))}</span>`).join(' ') + '</div></div>';
  }
  if (data.overnight_news?.length && !concisePremarket) {
    html += '<div class="subsection"><h3>📰 隔夜要闻</h3>';
    html += renderBulletList(data.overnight_news.slice(0, 6).map(n => typeof n === "string" ? n : n.text || n.title || ""), "news-list");
    html += '</div>';
  }
  html += renderPremarketMappings(data.a_share_mapping, "A股：关注哪些公司、为什么");
  html += renderPremarketMappings(data.hk_mapping, "港股：关注哪些公司、为什么");
  html += renderPremarketNews(data.weekend_news);
  if (data.strategy && Array.isArray(data.strategy)) {
    html += '<div class="subsection"><h3>🎯 预案中的操作思路</h3><div class="grid">';
    html += data.strategy.map(s => {
      const actionCls = (s.action || "").includes("加") ? "action-buy" : (s.action || "").includes("减") ? "action-sell" : "action-hold";
      return `<div class="card strategy-card ${actionCls}"><div class="card-head"><span class="badge ${actionCls}">${escapeHtml(userFacingText(s.action))}</span></div><div class="card-body">${arrayTextItems(s.logic).map(l=>'· '+escapeHtml(userFacingText(l))).join("<br>")}</div>${s.target?`<div class="card-body muted">关注：${escapeHtml(userFacingText(s.target))}</div>`:""}</div>`;
    }).join("");
    html += '</div></div>';
  }

  el.innerHTML = html || '<div class="empty">盘前数据待更新</div>';
}

function renderJapanKoreaMorning(jk) {
  const fallback = renderJapanKoreaDegraded();
  if (typeof jk === "string") {
    const degraded = /降级|未核实|待确认|再确认|乱码|decode|failed|error/i.test(jk) || hasMojibake(jk);
    if (degraded) {
      return renderJapanKoreaDegraded();
    }
    const tags = japanKoreaTextTags(jk);
    return tags.length
      ? '<div class="tag-row">日韩早盘：' + tags.map(s => `<span class="tag">${escapeHtml(s)}</span>`).join(" ") + '</div>'
      : fallback;
  }
  if (Array.isArray(jk)) {
    const rendered = jk.flatMap(s => {
      if (typeof s === "string") return japanKoreaTextTags(s);
      const tag = formatMarketTag(s);
      return tag ? [tag] : [];
    }).filter(v => v && !hasMojibake(v));
    return rendered.length
      ? '<div class="tag-row">日韩早盘：' + rendered.map(s => `<span class="tag">${escapeHtml(s)}</span>`).join(" ") + '</div>'
      : fallback;
  }
  if (jk && typeof jk === "object") {
    const rows = [...(Array.isArray(jk.indices) ? jk.indices : []), ...(Array.isArray(jk.stocks) ? jk.stocks : [])];
    if (rows.length) {
      return '<h3>日韩早盘</h3><div class="index-row">' + renderIndexRow(rows) + '</div>';
    }
    const statusText = JSON.stringify(jk);
    if (/降级|未核实|待确认|再确认|乱码|decode|failed|error/i.test(statusText) || hasMojibake(statusText)) {
      return renderJapanKoreaDegraded(jk.pending_confirmation || jk.confirm_list || jk.watch || jk.watch_list);
    }
    const allowedKeys = new Set([
      "nikkei225_change_pct",
      "kospi_change_pct",
      "samsung_change_pct",
      "sk_hynix_change_pct",
      "tokyo_electron_change_pct",
      "advantest_change_pct",
      "judgement"
    ]);
    const tags = Object.entries(jk)
      .filter(([k, v]) => allowedKeys.has(k) && v !== undefined && v !== null && !hasMojibake(v))
      .map(([k, v]) => `<span class="tag">${escapeHtml(externalLabel(k))}：${escapeHtml(formatDisplayValue(v))}</span>`);
    return tags.length ? '<div class="tag-row">日韩早盘：' + tags.join(" ") + '</div>' : fallback;
  }
  return "";
}

function japanKoreaTextTags(text) {
  if (!text || hasMojibake(text)) return [];
  const raw = String(text);
  const rules = [
    ["日经225", /(?:日经(?:225)?|Nikkei(?:\s*225)?)[：:\s]*([+-]?\d+(?:\.\d+)?%?)/i],
    ["韩国KOSPI", /(?:韩国\s*)?KOSPI[：:\s]*([+-]?\d+(?:\.\d+)?%?)/i],
    ["三星电子", /(?:三星(?:电子)?|Samsung(?:\s*Electronics)?)[：:\s]*([+-]?\d+(?:\.\d+)?%?)/i],
    ["SK海力士", /(?:SK\s*海力士|SK\s*Hynix)[：:\s]*([+-]?\d+(?:\.\d+)?%?)/i],
    ["东京电子", /(?:东京电子|Tokyo\s*Electron)[：:\s]*([+-]?\d+(?:\.\d+)?%?)/i],
    ["Advantest", /Advantest[：:\s]*([+-]?\d+(?:\.\d+)?%?)/i]
  ];
  return rules.map(([label, re]) => {
    const match = raw.match(re);
    if (!match) return "";
    const value = match[1].includes("%") ? match[1] : `${match[1]}%`;
    return `${label}：${value}`;
  }).filter(Boolean);
}

function normalizeJapanKoreaWatchList(value) {
  const defaults = ["日经225", "韩国KOSPI", "三星电子", "SK海力士", "东京电子", "Advantest"];
  const list = Array.isArray(value)
    ? value
    : String(value || "").split(/[、,，/／\s]+/);
  const cleaned = list
    .map(item => cleanShortNote(item))
    .filter(item => item && !hasMojibake(item) && !/降级|未核实|待确认|再确认|decode|failed|error/i.test(item));
  return cleaned.length ? cleaned.slice(0, 6) : defaults;
}

function renderJapanKoreaDegraded(confirmList) {
  const watchList = normalizeJapanKoreaWatchList(confirmList);
  return `<div class="source-note source-note-warning">
    <b>日韩早盘：待复核</b>
    <span>实时源未取得可靠行情，页面不展示未核实数值。</span>
    <span>复核清单：${watchList.map(item => escapeHtml(item)).join(" / ")}</span>
  </div>`;
}

function extractAfter(text, marker) {
  if (!text || !marker) return "";
  const idx = String(text).indexOf(marker);
  if (idx < 0) return "";
  return String(text).slice(idx + marker.length);
}

function cleanShortNote(text) {
  return String(text || "")
    .replace(/^[：:，,；;\s]+/, "")
    .replace(/[。；;\s]+$/, "")
    .trim();
}

function renderPremarketDecision(data) {
  const ctx = data.market_context || {};
  const style = ctx.open_style || inferPremarketStyle(data) || "等待A股确认";
  const riskPoints = ctx.risk_points || data.risk_lines || [];
  const watchLines = ctx.benefit_themes || data.watch_lines || data.strong_lines || [];
  const strongLines = data.strong_lines || [];
  const verify = ctx.sentiment_judgement || data.summary || "";
  const tone = /防御|风险|压制|弱|分化/.test(style + " " + verify) ? "warn" : /进攻|提振|强/.test(style + " " + verify) ? "good" : "neutral";
  const primary = watchLines.find(line => !/暂无|港股竞价、A股集合竞价/.test(String(line))) || strongLines.find(line => !/暂无/.test(String(line))) || "重点方向暂未确认";
  const risk = riskPoints[0] || "风险资料待补充";
  const news = Array.isArray(data.overnight_news) ? data.overnight_news[0] : null;
  const newsText = news ? (news.text || news.title || "") : "";
  const relatedTags = positiveRelatedTopicTags(primary, watchLines.join(" "), strongLines.join(" "), newsText, verify);

  return `<div class="decision-strip premarket-decision">
    <div class="decision-card ${tone}">
      <span class="decision-label">核心结论</span>
      <b>${escapeHtml(style)}</b>
      <span>${escapeHtml(data.summary || verify || "等待早盘结论")}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">重点方向</span>
      <b>${escapeHtml(relatedTags[0] || userFacingText(primary))}</b>
      <span>${escapeHtml(relatedTags.slice(1).join(" / ") || (primary === "重点方向暂未确认" ? "开盘后看相关板块和代表股是否一起走强。" : "等待开盘验证"))}</span>
    </div>
    <div class="decision-card risk">
      <span class="decision-label">需要小心</span>
      <b>${escapeHtml(userFacingText(risk))}</b>
      <span>${escapeHtml(userFacingText(riskPoints.slice(1, 3).join("；")))}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">接下来确认什么</span>
      <b>${escapeHtml(ctx.limit_up_count == null ? "等待竞价与开盘确认" : "看竞价强弱")}</b>
      <span>${escapeHtml(userFacingText(arrayTextItems(data.action_conditions).join("；") || newsText || verify || "等待具体确认条件"))}</span>
    </div>
  </div>`;
}

function inferPremarketStyle(data) {
  // Rendering is not a model: negations such as “不能判断强弱” are not bullish.
  // Only explicitly supplied open_style can determine the trading stance.
  if (typeof data.open_style === 'string') return data.open_style;
  return "";
}

/* =========================
   午盘盘前（11:30午间产出）
========================= */
function renderMidday(data) {
  updatePanelMeta("midday", data.timestamp);
  const el = document.getElementById("midday");
  let html = "";
  html += renderMiddayDecision(data);

  // 上午数据快照
  if (data.morning_snapshot) {
    html += '<div class="subsection"><h3>📈 上午快照</h3><div class="breadth">';
    if (typeof data.morning_snapshot === 'string') {
      html += data.morning_snapshot;
    } else {
      const ms = data.morning_snapshot;
      if (ms.indices) {
        html += ms.indices.map(i => {
          const p = parseFloat(i.change_pct ?? i.pct) || 0;
          const cls = p >= 0 ? 'up' : 'down';
          return `<span style="margin-right:12px"><b>${i.name}</b> <span class="${cls}">${p > 0 ? '+' : ''}${p.toFixed(2)}%</span></span>`;
        }).join('');
      }
      const breadth = ms.breadth || ms.sentiment;
      if (breadth) {
        const limitUpCount = breadth.effective_limit_up_count ?? breadth.limit_up ?? breadth.limit_up_count ?? '?';
        const limitDownCount = breadth.limit_down ?? breadth.limit_down_count ?? '?';
        html += `<br><span style="font-size:12px">涨停${limitUpCount}家 跌停${limitDownCount}家${breadth.break_board_count ? ` 炸板${breadth.break_board_count}家` : ""}</span>`;
      }
    }
    html += '</div></div>';
  }

  // 上午复盘
  if (data.morning_review) {
    html += '<div class="subsection"><h3>📋 上午复盘</h3>';
    const mr = data.morning_review;
    if (mr.one_sentence) html += `<div class="breadth">${mr.one_sentence}</div>`;
    if (mr.main_trends) {
      html += mr.main_trends.map(t =>
        `<div class="theme-item ${(t.status||'').includes('强')?'strong-theme':''}"><b>${escapeHtml(t.name)}</b> <span class="muted">— ${escapeHtml(t.status || "")}</span>${t.evidence ? renderEvidenceDetails(t.evidence) : ""}</div>`
      ).join('');
    }
    html += '</div>';
  }

  // 下午信号
  if (data.afternoon_watch?.length) {
    const watchItems = arrayTextItems(data.afternoon_watch);
    html += '<div class="subsection"><h3>🔮 下午信号</h3><ul class="news-list">';
    html += watchItems.map(w => `<li>${escapeHtml(w)}</li>`).join('');
    html += '</ul></div>';
  }

  // 风险提示
  const risks = data.risk || data.risks;
  if (risks?.length) {
    const riskItems = arrayTextItems(risks);
    html += '<div class="subsection"><h3>⚠️ 下午风险</h3><ul class="news-list risk">';
    html += riskItems.map(r => `<li>${escapeHtml(r)}</li>`).join('');
    html += '</ul></div>';
  }

  // 旧格式兼容（纯文本）
  if (!html && data.content) {
    html = `<pre style="white-space:pre-wrap;font-size:13px">${data.content}</pre>`;
  }

  const day = signalDate(data.timestamp);
  const historical = day && day !== shanghaiClock().date;
  el.innerHTML = historical ? `<div class="empty">今日午盘判断尚未产生。</div><details><summary>${escapeHtml(day)} 午盘记录（仅供回看）</summary>${html}</details>` : (html || '<div class="empty">午间休市后更新</div>');
}

function renderMiddayDecision(data) {
  if (data.status === "midday_index_review" && !data.historical_backfill) {
    return '<div class="plan-notice"><b>午间判断 · 只看指数</b><span>'+escapeHtml(data.index_view)+'</span></div>';
  }
  if (data.status === "midday_facts_only") {
    const label = data.historical_backfill ? "午间收盘回看" : "午间收盘";
    return '<div class="plan-notice"><b>' + label + '</b><span>11:30 行情 · ' +
      escapeHtml(formatUpdateTime(data.timestamp)) + (data.historical_backfill ? '补录，不是午后开盘前的提醒。' : '更新。') + '</span></div>';
  }
  if (data.historical_backfill && data.evaluation_eligible === false) {
    return `<div class="plan-notice"><b>历史记录 · 当时数据不完整</b><span>这是事后补充的事实摘要，不补造当时的午后判断或操作建议。${escapeHtml(userFacingText(data.summary || data.morning_review?.one_sentence || ''))}</span></div>`;
  }
  const review = data.morning_review || {};
  const trends = Array.isArray(review.main_trends) ? review.main_trends : [];
  const strong = trends.find(t => /强/.test(t.status || "")) || trends[0];
  const groups = middayTrendGroups(trends);
  const watch = arrayTextItems(data.afternoon_watch);
  const risks = data.risk || data.risks || [];
  const sentiment = data.morning_snapshot?.sentiment || {};
  const limitUp = Number(sentiment.limit_up_count || sentiment.limit_up || 0);
  const limitDown = Number(sentiment.limit_down_count || sentiment.limit_down || 0);
  const broken = Number(sentiment.break_board_count || sentiment.broken_limit_count || 0);
  const mood = broken >= 30 || limitDown >= 15 ? "分歧警戒" : limitUp >= 60 && limitDown <= 10 ? "午后可攻可守" : "等待确认";
  const riskText = arrayTextItems(risks)[0] || "暂未给出风险阈值";
  const strongTitle = groups.strong[0] || "等待强方向确认";
  const strongDetail = groups.strong.slice(1, 4).join(" / ") || `涨停${limitUp || "-"} / 跌停${limitDown || "-"} / 炸板${broken || "-"}`;
  const riskTitle = groups.risk[0] || (risks.length ? "先盯分歧" : "暂无明确");
  const riskDetail = groups.riskDetails[0] || groups.risk.slice(1, 3).join(" / ") || riskText;
  return `<div class="decision-strip midday-decision">
    <div class="decision-card primary">
      <span class="decision-label">核心结论</span>
      <b>${escapeHtml(strong && themeDisplayName(strong) !== "未命名主线" ? themeDisplayName(strong) : "主线暂未确认")}</b>
      <span>${escapeHtml(strong?.status || review.one_sentence || "暂无")}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">上午强方向</span>
      <b>${escapeHtml(strongTitle)}</b>
      <span>${escapeHtml(strongDetail.replace(/今天/g, '当日'))}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">下午验证</span>
      <b>${escapeHtml(watch.length ? `看${Math.min(watch.length, 3)}个信号` : "等待信号")}</b>
      <span>${escapeHtml(watch.slice(0, 2).join("；") || "无")}</span>
    </div>
    <div class="decision-card risk">
      <span class="decision-label">风险方向</span>
      <b>${escapeHtml(riskTitle)}</b>
      <span>${escapeHtml(riskDetail)}</span>
    </div>
  </div>`;
}

function middayTrendGroups(trends) {
  const strong = [];
  const risk = [];
  const riskDetails = [];
  const verify = [];
  for (const trend of trends || []) {
    const name = themeDisplayName(trend);
    const statusText = [trendName(trend), trend?.status, trend?.reason].join(" ");
    const evidenceText = arrayTextItems(trend?.evidence).join(" ");
    const text = [statusText, evidenceText].join(" ");
    if (/未触发/.test(text)) {
      continue;
    }
    if (/风险线|主要风险|负反馈|跌停|不参与|回避|反抽失败|退潮|走弱/.test(statusText)) {
      risk.push(name);
      if (Array.isArray(trend?.evidence) && trend.evidence[0]) riskDetails.push(displaySignalText(trend.evidence[0]));
    } else if (
      /强主线|确认|观察偏强|观察线偏强|资金回流|扩散/.test(statusText) &&
      !/不扩散|扩散不足|不升级|不是强主线|轮动但不扩散/.test(statusText)
    ) {
      strong.push(name);
    } else if (/验证|观察|博弈|反抽/.test(text)) {
      verify.push(name);
    }
  }
  return {
    strong: uniqueClean(strong),
    risk: uniqueClean(risk),
    riskDetails: uniqueClean(riskDetails),
    verify: uniqueClean(verify)
  };
}

/* =========================
   午盘盘后
========================= */
function renderPostmarket(data) {
  updatePanelMeta("postmarket", data.timestamp);
  renderSignalReview(cached("data/signal-review.json"));
  const el = document.getElementById("postmarket");
  let html = "";
  const top = document.getElementById("postmarket-top");
  if (top) top.innerHTML = renderPostmarketDecision(data);
  else html += renderPostmarketDecision(data);
  const reps = (data.review?.evidence || []).filter(q => q.type==="representative_stock" && typeof q.value === "number");
  if (reps.length) html += '<div class="subsection"><h3>观察池收盘表现</h3>' +
    escapeHtml(reps.map(q => q.name + " " + String(q.code).slice(-6) + " " + formatPct(q.value)).join("　")) + '</div>';
  html += '<details><summary>全天情绪与涨跌停明细</summary>'+renderPostmarketSentimentIndicator(data.sentiment_indicator)+'</details>';
  if (data.hk_close_followup?.quotes?.length) {
    const hk = data.hk_close_followup;
    html += `<details><summary>港股收盘 · ${escapeHtml(hk.summary || "")}</summary>` +
      hk.quotes.map(row => `<div class="evidence-line">${escapeHtml(row.name)} ${escapeHtml(row.code || '')}：${escapeHtml(String(row.change_pct))}% · ${escapeHtml(formatUpdateTime(row.quote_time))} · ${escapeHtml(row.source || '')}</div>`).join('') +
      `<p class="muted">${escapeHtml(hk.note || "")}</p></details>`;
  }

  // === Codex 格式: hotspots + review ===
  if (data.hotspots || data.review) {
    // 摘要
    if (data.index?.summary && data.index.summary !== data.review?.one_sentence) {
      const summary = String(data.index.summary).replace("按上证与深证成指口径估算约","约");
      html += `<div class="subsection"><h3>收盘与成交额</h3><div class="breadth">${escapeHtml(summary)}</div></div>`;
    }

    // 一句话总结
    if (data.review?.one_sentence && data.review.one_sentence !== data.index?.summary && data.review.one_sentence !== data.review.summary) {
      html += `<div class="subsection"><h3>📋 收盘总结</h3><div class="breadth">${data.review.one_sentence}</div></div>`;
    }

    // 收盘竞价/尾盘补丁
    if (data.closing_auction_patch) {
      const cap = data.closing_auction_patch;
      html += '<div class="subsection closing-auction"><h3>⏱️ 尾盘表现</h3>';
      if (cap.summary) html += `<div class="breadth">${escapeHtml(cap.summary)}</div>`;
      if (cap.signals?.length) {
        html += '<ul class="news-list">' + cap.signals.map(s => `<li>${escapeHtml((typeof s === "string" ? s : `${s.name || s.signal || "尾盘信号"}：${s.detail || s.text || s.impact || ""}`).replace(/缺少的14:30历史快照未补造。?/g, "14:30行情缺失，尾盘变化暂无法确认。"))}</li>`).join('') + '</ul>';
      }
      if (cap.impact) html += `<div class="evidence-line"><b>影响：</b>${escapeHtml(cap.impact)}</div>`;
      if (cap.watch_next_day?.length) html += `<div class="evidence-line"><b>次日验证：</b>${formatEvidenceList(cap.watch_next_day)}</div>`;
      html += '</div>';
    }

    // 涨跌统计（新格式：index.market_breadth；旧格式：index 顶层）
    if (data.index) {
      const mb = data.index.market_breadth || {};
      const breadth = data.market_breadth || {};
      const stats = [
        { k: '上涨', v: breadth.advance_count },
        { k: '下跌', v: breadth.decline_count },
        { k: '平盘', v: breadth.flat_count },
        { k: '涨停', v: mb.limit_up ?? breadth.limit_up_count ?? data.index['涨停'] },
        { k: '跌停', v: mb.limit_down ?? breadth.limit_down_count ?? data.index['跌停'] },
        { k: '炸板', v: mb.broken_board ?? breadth.broken_board_count ?? data.index['炸板'] },
        { k: '5%-8%', v: mb.up5_8 ?? data.index['涨幅5%至不足8%'] },
        { k: '8%+', v: mb.up8 ?? data.index['涨幅8%以上'] },
        { k: '跌5%+', v: mb.down5 },
        { k: '涨跌比', v: mb.limit_up_down_ratio ? mb.limit_up_down_ratio.toFixed(1) : null },
      ].filter(x => x.v !== undefined && x.v !== null);
      if (stats.length) {
        html += '<div class="subsection"><h3>📊 涨跌统计</h3><div class="index-row">';
        html += stats.map(s => `<span class="index-item"><b>${s.k}</b> <span class="${/跌|炸/.test(s.k) ? 'down' : /平/.test(s.k) ? 'muted' : 'up'}">${s.v}</span></span>`).join('');
        if (breadth.missing_quote_count) html += `<span class="muted">${escapeHtml(String(breadth.missing_quote_count))}只暂无有效报价，未计入涨跌家数</span>`;
        html += '</div></div>';
      }
    }

    // 强/弱线分布（新格式：strong_lines/weak_lines 字符串数组；旧格式：limit_pool_industries 对象数组）
    if (data.review?.strong_lines || data.review?.weak_lines) {
      html += '<div class="subsection"><h3>📈 强弱线分布</h3>';
      if (data.review.strong_lines?.length) {
        html += '<div style="margin-bottom:8px"><b class="up">✅ 强线</b><br>';
        html += data.review.strong_lines.map(l => `<span style="font-size:11px;margin-right:10px">• ${l}</span>`).join('');
        html += '</div>';
      }
      if (data.review.weak_lines?.length) {
        html += '<div><b class="down">🔻 弱线</b><br>';
        html += data.review.weak_lines.map(l => `<span style="font-size:11px;margin-right:10px">• ${l}</span>`).join('');
        html += '</div>';
      }
      html += '</div>';
    }

    // 涨停行业分布（旧格式兼容）
    if (data.review?.limit_pool_industries) {
      html += '<div class="subsection"><h3>🏭 涨停行业分布</h3><div class="index-row">';
      html += data.review.limit_pool_industries.slice(0,6).map(i =>
        `<span class="index-item">${i.industry} <b>${i.limit_up_count}</b>家</span>`
      ).join('');
      html += '</div></div>';
    }

    // 收盘总评证据
    if (data.review?.evidence?.length) {
      html += '<div class="subsection"><h3>🧾 总评证据</h3><div class="evidence-list">';
      html += data.review.evidence.map(e => `<div class="evidence-line">${escapeHtml(typeof e === "string" ? e : `${e.label || e.name || "证据"}：${e.detail || e.text || e.value || ""}`)}</div>`).join('');
      html += '</div></div>';
    }

    // 主线研判
    if (data.hotspots) {
      html += '<div class="subsection"><h3>🔥 主线研判</h3>';
      html += data.hotspots.map(h => {
        const cls = (h.status||'').includes('强') ? 'strong-theme' : (h.status||'').includes('潮') ? 'sentiment' : '';
        // 新格式：stocks数组（含name/pct）；旧格式：representatives/continuity
        let detail = '';
        if (h.stocks && h.stocks.length) {
          detail = h.stocks.slice(0,8).map(s => {
            if (typeof s === "string") {
              return `<span style="font-size:11px;margin-right:8px">${escapeHtml(s)}</span>`;
            }
            const pct = s.pct ?? s.change_pct;
            if (pct === undefined) {
              return `<span style="font-size:11px;margin-right:8px">${escapeHtml(s.name || s.symbol || "未命名")}</span>`;
            }
            const pctCls = pct >= 0 ? 'up' : 'down';
            return `<span style="font-size:11px;margin-right:8px">${escapeHtml(s.name || s.symbol || "未命名")} <span class="${pctCls}">${pct > 0 ? '+' : ''}${pct}%</span></span>`;
          }).join('');
        } else {
          const reps = (h.representatives||[]).slice(0,6).join('、');
          detail = (h.count_summary ? `<span style="font-size:12px">${h.count_summary}</span><br>` : '') +
            (reps ? `<span style="font-size:11px;color:#8B949E">代表：${reps}</span>` : '') +
            (h.continuity ? `<br><span style="font-size:11px">${h.continuity}</span>` : '');
        }
        const evidence = h.evidence ? renderEvidenceDetails(h.evidence) : '';
        const riskNote = h.risk ? `<br><span style="font-size:10px;color:#FF6B6B">⚠ ${escapeHtml(h.risk)}</span>` : '';
        return `<div class="theme-item ${cls}">
          <b>${escapeHtml(h.name)}</b> <span class="muted">— ${escapeHtml(h.status || '')}</span>
          ${detail ? `<br>${detail}` : ''}
          ${evidence}
          ${riskNote}
        </div>`;
      }).join('');
      html += '</div>';
    }

    // 强弱股分布（Codex groups 新字段）
    if (data.groups) {
      const g = data.groups;
      html += '<div class="subsection"><h3>📊 强弱分布</h3><div class="index-row" style="flex-wrap:wrap;gap:4px">';
      if (g.up_8_plus_count) html += `<span class="index-item">8%+ <b class="up">${g.up_8_plus_count}</b>家</span>`;
      if (g.up_5_to_8_count) html += `<span class="index-item">5%-8% <b class="up">${g.up_5_to_8_count}</b>家</span>`;
      if (g.down_5_plus_count) html += `<span class="index-item">跌5%+ <b class="down">${g.down_5_plus_count}</b>家</span>`;
      html += '</div></div>';
    }

    // 次日观察
    if (data.next_day_watch) {
      html += '<div class="subsection"><h3>🔮 次日观察</h3><ul class="news-list">';
      html += data.next_day_watch.map(w => `<li>${w}</li>`).join('');
      html += '</ul></div>';
    }

    // 风险
    const risks = data.risk || data.risks;
    if (risks) {
      html += '<div class="subsection"><h3>⚠️ 风险</h3><ul class="news-list risk">';
      if (Array.isArray(risks)) {
        html += risks.map(r => `<li>${typeof r === "string" ? r : r.text}</li>`).join('');
      } else {
        html += `<li>${risks}</li>`;
      }
      html += '</ul></div>';
    }

    el.innerHTML = html;
    return;
  }

  // === 旧格式兼容 ===
  if (data.index) {
    html += '<div class="subsection"><h3>📈 收盘指数</h3><div class="index-row">';
    html += Object.entries(data.index).map(([name, v]) => {
      const label = { shanghai: "上证", shenzhen: "深证", chuangye: "创业板", kechuang: "科创板", hang_seng: "恒生", hstech: "恒生科技" }[name] || name;
      return `<span class="index-item"><b>${label}</b> <span class="${v >= 0 ? 'up' : 'down'}">${v > 0 ? '+' : ''}${v}%</span></span>`;
    }).join("");
    html += '</div></div>';
  }
  if (data.strong_themes) {
    html += '<div class="subsection"><h3>🔥 强主线</h3><div class="theme-list">';
    html += data.strong_themes.map(t => `<div class="theme-item strong-theme"><b>${t.name}</b>${t.reason?`<span class="muted"> — ${t.reason}</span>`:''}</div>`).join('');
    html += '</div></div>';
  }
  if (data.watch_themes) {
    html += '<div class="subsection"><h3>👀 观察线</h3><div class="theme-list">';
    html += data.watch_themes.map(t => `<div class="theme-item">${typeof t==="string"?t:t.name}</div>`).join('');
    html += '</div></div>';
  }
  if (data.risks) {
    html += '<div class="subsection"><h3>⚠️ 风险提示</h3><ul class="news-list risk">';
    html += data.risks.map(r => `<li>${typeof r==="string"?r:r.text||r.desc}</li>`).join('');
    html += '</ul></div>';
  }

  el.innerHTML = html || '<div class="empty">盘后数据待更新</div>';
}

function renderPostmarketSentimentIndicator(indicator) {
  if (!indicator) return '';
  if (indicator.method_version !== 'v1_sentiment_five_factors_20260911' || availableNumber(indicator.score) === null) {
    const rows = Array.isArray(indicator.components) ? indicator.components : [];
    return `<div class="subsection"><h3>市场情绪</h3><p>统计尚不足以给出可比较的情绪温度，先看已取得的事实。</p>${rows.map(row => `<p>${escapeHtml(investorText(row.evidence || row.detail || row.name || ''))}</p>`).join('')}<p>${escapeHtml((indicator.missing_components || []).join('、'))}</p></div>`;
  }
  const score = Math.max(0, Math.min(100, Number(indicator.score)));
  const level = indicator.level || "待分档";
  const direction = indicator.direction || indicator.interpretation || "";
  const components = Array.isArray(indicator.components) ? indicator.components : [];
  const tone = score >= 75 ? "hot" : score >= 60 ? "warm" : score >= 45 ? "mixed" : score >= 30 ? "cool" : "cold";
  const componentHtml = components.map(item => {
    const componentScore = availableNumber(item.score);
    const scoreText = componentScore !== null ? componentScore.toFixed(1) : "待更新";
    const weightText = Number.isFinite(Number(item.weight_pct)) ? ` · 权重${Number(item.weight_pct)}%` : "";
    return `<div class="sentiment-component">
      <span>${escapeHtml(item.name || "分项")}${escapeHtml(weightText)}</span>
      <b>${escapeHtml(scoreText)}</b>
      <small>${escapeHtml(investorText(item.evidence || item.detail || ""))}</small>
    </div>`;
  }).join("");
  return `<div class="subsection sentiment-temperature ${tone}">
    <div class="sentiment-temperature-head">
      <div><h3>${escapeHtml(indicator.name || "市场情绪温度")}</h3><span>${escapeHtml(level)}</span></div>
      <div class="sentiment-temperature-score"><b>${score.toFixed(1)}分</b><span>/100</span></div>
    </div>
    <div class="sentiment-temperature-track" role="img" aria-label="${escapeHtml(`${indicator.name || "市场情绪温度"} ${score.toFixed(1)}分`)}"><span style="width:${score}%"></span></div>
    ${direction ? `<div class="sentiment-temperature-direction">${escapeHtml(direction)}</div>` : ""}
    ${indicator.display_note ? `<p>${escapeHtml(indicator.display_note)}</p>` : ""}
    ${componentHtml || indicator.method ? `<details class="evidence-details"><summary>查看情绪依据与计算口径</summary>${componentHtml ? `<div class="sentiment-components">${componentHtml}</div>` : ""}${indicator.method ? `<div class="evidence-line">${escapeHtml(indicator.method)}</div>` : ""}</details>` : ""}
  </div>`;
}

function renderPostmarketDecision(data) {
  const hotspots = Array.isArray(data.hotspots) ? data.hotspots : [];
  const riskLine = hotspots.find(isExplicitRiskLine);
  const strong = hotspots.find(h => h.type === 'strong_line' && !isExplicitRiskLine(h)) || hotspots.find(h => !isExplicitRiskLine(h));
  const patch = data.closing_auction_patch || {};
  const watch = data.next_day_watch || patch.watch_next_day || [];
  const reviewText = (data.review?.summary || data.review?.one_sentence || data.index?.summary || "").replace("个股宽度与部分指数表现不同步", "指数和多数股票走势不同");
  const mb = data.index?.market_breadth || {};
  const limitUp = mb.limit_up ?? data.market_breadth?.limit_up_count ?? data.index?.["涨停"];
  const limitDown = mb.limit_down ?? data.market_breadth?.limit_down_count ?? data.index?.["跌停"];
  const broken = mb.broken_board ?? data.market_breadth?.broken_board_count ?? data.index?.["炸板"];
  const tone = /负反馈|不支持|风险|分歧/.test([patch.summary, patch.impact, reviewText].join(" ")) ? "warn" : /强|支持|扩散/.test([patch.summary, patch.impact, reviewText].join(" ")) ? "good" : "neutral";
  const strongDetail = postmarketStrongDetail(strong, reviewText);
  const riskDetail = postmarketRiskDetail(riskLine);
  const watchItems = postmarketWatchItems(watch, limitUp, limitDown, broken);

  return `<div class="decision-strip postmarket-decision">
    <div class="decision-card primary">
      <span class="decision-label">收盘结论</span>
      <b>${escapeHtml(reviewText || "等待收盘复盘")}</b>
      <span>${escapeHtml(patch.impact || "等待尾盘校验")}</span>
    </div>
    <div class="decision-card ${tone}">
      <span class="decision-label">${strong?.type === 'strong_line' ? '强主线' : '相对强势观察'}</span>
      <b>${escapeHtml(strong ? (strong.name || trendName(strong)) : "等待主线确认")}</b>
      <span>${escapeHtml(strongDetail)}</span>
    </div>
    <div class="decision-card risk">
      <span class="decision-label">风险线</span>
      <b>${escapeHtml(riskLine ? (riskLine.name || trendName(riskLine)) : (data.risk?.length ? '仍有需要防范的风险' : '风险信息待补充'))}</b>
      <span>${escapeHtml(investorText(riskLine ? riskDetail : (data.risk?.[0] || '没有完整风险依据，不能理解为没有风险')))}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">下一交易日看点</span>
      <b>${escapeHtml(watchItems.length ? `看${Math.min(watchItems.length, 4)}个条件` : "等待确认")}</b>
      <ul class="decision-mini-list">${watchItems.slice(0, 4).map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul>
    </div>
  </div>`;
}

function isExplicitRiskLine(item) {
  if (item.type === 'risk_line' || item.role === 'risk_line') return true;
  if (item.type === 'watch_line' || item.type === 'strong_line') return false;
  return /风险线|相对弱势|退潮|排名居后|弱化/.test([item.name, item.status, item.continuity].join(' '));
}

function postmarketStrongDetail(strong, fallback) {
  if (!strong) return fallback || "暂无强线";
  const evidence = Array.isArray(strong.evidence) ? displaySignalText(strong.evidence[0]) : "";
  const parts = [
    strong.status,
    evidence || strong.continuity
  ].filter(Boolean);
  return parts.join("；");
}

function postmarketRiskDetail(riskLine) {
  if (!riskLine) return "看炸板/跌停是否继续扩大";
  const evidence = Array.isArray(riskLine.evidence) ? displaySignalText(riskLine.evidence[0]) : "";
  return riskLine.risk || evidence || riskLine.status || "风险线待确认";
}

function postmarketWatchItems(watch, limitUp, limitDown, broken) {
  const rows = Array.isArray(watch) ? watch : [];
  if (rows.length) return rows.map(item => typeof item === "string" ? item : (item.text || item.title || item.name || "")).filter(Boolean);
  return [`涨停${limitUp ?? "待更新"} / 跌停${limitDown ?? "待更新"} / 炸板${broken ?? "待更新"}`];
}

/* =========================
   晚间舆情
========================= */
function renderEvening(data) {
  updatePanelMeta("evening", data.timestamp);
  const el = document.getElementById("evening");

  let html = "";
  if (data.historical_backfill && data.trade_date) {
    const original = signalDate(data.original_evening_at)===data.trade_date && parseTimestampMs(data.original_evening_at)<parseTimestampMs(data.timestamp);
    html += '<p class="muted">'+escapeHtml(original ?
      formatUpdateTime(data.original_evening_at)+" 晚报 · "+formatUpdateTime(data.timestamp)+" 补充隔夜消息" :
      data.trade_date+" 晚间材料为事后补充，不是当晚提醒。")+'</p>';
  }
  const news = data.news || [];
  const p0Alerts = data.p0_alerts || [];
  const filteredNews = news.filter(item => !isCoveredByP0(item, p0Alerts));
  const summary = data.sentiment_summary || {};
  const counts = sentimentCounts(filteredNews, summary.counts || {});
  html += renderEveningDecision(data, filteredNews, p0Alerts, counts);

  if (summary.headline || summary.overall) {
    html += `<div class="sentiment-brief">
      <div class="sentiment-title">
        <span class="badge sentiment-overall">${escapeHtml(summary.overall || "待判断")}</span>
        <b>${escapeHtml(summary.headline || "晚间舆情待研判")}</b>
      </div>
      <div class="sentiment-counts">
        <span class="sentiment-pill positive">正面 ${counts["正面"] || 0}</span>
        <span class="sentiment-pill negative">负面 ${counts["负面"] || 0}</span>
        <span class="sentiment-pill neutral">中性 ${counts["中性"] || 0}</span>
      </div>
    </div>`;
  }

  const groups = [
    ["正面", "偏正面", "positive"],
    ["负面", "偏负面", "negative"],
    ["中性", "中性 / 待验证", "neutral"]
  ];

  if (p0Alerts.length) {
    html += '<div class="p0-alerts"><h3>🚨 晚间 P0</h3>';
    html += p0Alerts.map(renderP0Alert).join('');
    html += '</div>';
  }

  if (filteredNews.length) {
    html += '<div class="sentiment-grid">';
    html += groups.map(([key, title, cls]) => {
      const items = filteredNews.filter(n => (typeof n === "string" ? "中性" : n.sentiment || "中性") === key);
      const first = items.slice(0, 1).map(renderEveningItem).join("");
      const rest = items.slice(1).map(renderEveningItem).join("");
      return `<div class="sentiment-col ${cls}">
        <h3>${title}</h3>
        ${items.length ? first + (rest ? `<details class="compact-details"><summary>展开更多 ${items.length - 1} 条</summary>${rest}</details>` : "") : '<div class="empty-sm">暂无</div>'}
      </div>`;
    }).join("");
    html += '</div>';
  }

  el.innerHTML = html || '<div class="empty">晚间舆情待更新</div>';
}

function sentimentCounts(news, fallback) {
  if (!news.length && fallback) return fallback;
  return news.reduce((acc, item) => {
    const key = typeof item === "string" ? "中性" : item.sentiment || "中性";
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, { "正面": 0, "负面": 0, "中性": 0 });
}

function isCoveredByP0(newsItem, p0Alerts) {
  if (!p0Alerts.length) return false;
  const fields = eveningDedupeFields(newsItem).filter(v => normalizeEveningText(v).length >= 2);
  if (!fields.length) return false;
  return p0Alerts.some(alert => {
    const haystack = normalizeEveningText(eveningDedupeFields(alert).join(" "));
    return fields.some(field => {
      const needle = normalizeEveningText(field);
      if (!needle) return false;
      return haystack.includes(needle) ||
        (needle.length >= 10 && haystack.includes(needle.slice(0, 10))) ||
        (needle.length >= 16 && haystack.includes(needle.slice(0, 16))) ||
        hasEveningTextOverlap(needle, haystack);
    });
  });
}

function hasEveningTextOverlap(needle, haystack) {
  if (needle.length < 12) return haystack.includes(needle);
  const grams = new Set();
  for (let i = 0; i <= needle.length - 4; i += 2) {
    const gram = needle.slice(i, i + 4);
    if (!/^\d+$/.test(gram)) grams.add(gram);
  }
  if (!grams.size) return false;
  let hits = 0;
  grams.forEach(gram => {
    if (haystack.includes(gram)) hits += 1;
  });
  return hits >= 3 || hits / grams.size >= 0.35;
}

function eveningDedupeFields(item) {
  if (typeof item === "string") return [item];
  const evidence = Array.isArray(item.evidence)
    ? item.evidence.map(e => typeof e === "string" ? e : e.detail || e.text || e.source || "").join(" ")
    : "";
  return [
    item.title,
    item.text,
    item.stock,
    item.tag,
    item.why_p0,
    item.impact,
    item.mapping,
    evidence
  ].filter(Boolean);
}

function normalizeEveningText(value) {
  return String(value || "")
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, "")
    .toLowerCase();
}

function renderEveningItem(item) {
  if (typeof item === "string") {
    return `<div class="sentiment-item neutral"><div class="sentiment-text">${escapeHtml(item)}</div></div>`;
  }
  const sentiment = item.sentiment || "中性";
  const cls = sentiment === "正面" ? "positive" : sentiment === "负面" ? "negative" : "neutral";
  const title = item.stock ? `${item.stock} · ${item.tag || "公告"}` : (item.tag || "舆情");
  const sourceUrl = /^https?:\/\//i.test(String(item.source || "")) ? String(item.source) : "";
  const source = sourceUrl ? `<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">查看原文</a>` : (item.source ? `<span class="muted">${escapeHtml(item.source)}</span>` : "");
  const takeaway = item.takeaway || item.impact || "";
  const evidence = item.evidence ? renderEvidenceDetails(item.evidence) : "";
  const verify = item.verify_next_day ? `<div class="sentiment-verify">验证：${formatEvidenceList(item.verify_next_day)}</div>` : "";
  return `<div class="sentiment-item ${cls}">
    <div class="sentiment-item-head">
      <span class="tag">${escapeHtml(title)}</span>
      ${source}
    </div>
    <div class="sentiment-text">${escapeHtml(item.text || item.title || "")}</div>
    ${takeaway ? `<div class="sentiment-takeaway">${escapeHtml(takeaway)}</div>` : ""}
    ${evidence}
    ${verify}
  </div>`;
}

function renderP0Alert(item) {
  const severity = item.severity || "P0";
  const title = item.title || item.text || "晚间 P0";
  const why = item.why_p0 || item.impact || "";
  const evidence = item.evidence ? renderEvidenceDetails(item.evidence) : "";
  const watch = item.watch_next_day ? `<div class="sentiment-verify">次日观察：${formatEvidenceList(item.watch_next_day)}</div>` : "";
  return `<div class="sentiment-item p0">
    <div class="sentiment-item-head">
      <span class="tag">${escapeHtml(severity)}</span>
      ${item.source ? `<span class="muted">${escapeHtml(item.source)}</span>` : ""}
    </div>
    <div class="sentiment-text"><b>${escapeHtml(title)}</b></div>
    ${why ? `<div class="sentiment-takeaway">${escapeHtml(why)}</div>` : ""}
    ${evidence}
    ${watch}
  </div>`;
}

function renderEveningDecision(data, news, p0Alerts, counts) {
  const topP0 = p0Alerts[0];
  const riskP0 = p0Alerts.find(item => /风险|压制|下线|减持|弱|监管/.test([item.title, item.why_p0].join(" "))) || topP0;
  const positive = counts["正面"] || 0;
  const negative = counts["负面"] || 0;
  const neutral = counts["中性"] || 0;
  const overall = data.sentiment_summary?.overall || (p0Alerts.length ? "重要消息优先" : positive > negative ? "偏正面" : negative > positive ? "偏负面" : "中性");
  const watch = topP0?.watch_next_day || news.find(n => Array.isArray(n.verify_next_day))?.verify_next_day || [];
  const tone = /负|风险|P0|警惕/.test(overall) || p0Alerts.length ? "warn" : /正/.test(overall) ? "good" : "neutral";
  const relatedTags = positiveRelatedTopicTags(p0Alerts.map(p => [p.title, p.why_p0].join(" ")).join(" "), news.map(n => [n.title, n.text, n.tag].join(" ")).join(" "));
  return `<div class="decision-strip evening-decision">
    <div class="decision-card ${tone}">
      <span class="decision-label">核心结论</span>
      <b>${escapeHtml(overall)}</b>
      <span>重点提醒${p0Alerts.length}条 · 其他消息：正面${positive}条、负面${negative}条、待观察${neutral}条</span>
    </div>
    <div class="decision-card primary">
      <span class="decision-label">关联题材</span>
      <b>${escapeHtml(relatedTags[0] || topP0?.title || "暂无重要消息")}</b>
      <span>${escapeHtml(relatedTags.slice(1).join(" / ") || topP0?.why_p0 || "等待晚间新增舆情")}</span>
    </div>
    <div class="decision-card risk">
      <span class="decision-label">需要小心</span>
      <b>${escapeHtml(riskP0?.title || "暂未形成明确风险结论")}</b>
      <span>${escapeHtml(riskP0?.why_p0 || "看核心观察池是否批量高低开")}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">下一步验证</span>
      <b>${escapeHtml(watch.length ? `看${Math.min(watch.length, 3)}个信号` : "等待验证")}</b>
      <span>${escapeHtml(watch.slice(0, 2).join("；") || "看9:25竞价、核心池高低开和风格切换")}</span>
    </div>
  </div>`;
}

function renderEvidenceDetails(value) {
  const count = Array.isArray(value) ? value.length : 1;
  const summary = Array.isArray(value) && value.length
    ? summarizeEvidence(value[0])
    : summarizeEvidence(value);
  return `<details class="evidence-details">
    <summary>证据 ${count} 条${summary ? ` · ${escapeHtml(summary)}` : ""}</summary>
    <div class="evidence-line">${formatEvidenceList(value)}</div>
  </details>`;
}

function summarizeEvidence(value) {
  if (!value) return "";
  if (typeof value === "object") return truncateText(structuredSignalText(value), 42);
  const raw = String(value);
  if (raw.includes("近5日涨停池对照")) return "近5日涨停池对照";
  return truncateText(raw, 42);
}

function formatEvidenceList(value) {
  if (Array.isArray(value)) {
    return value.map(v => {
      if (typeof v === "string") {
        return formatEvidenceString(v);
      }
      return escapeHtml(structuredSignalText(v));
    }).join('<br>');
  }
  if (value && typeof value === "object") {
    return escapeHtml(structuredSignalText(value));
  }
  return escapeHtml(value || "");
}

function formatEvidenceString(text) {
  const raw = String(text || "");
  if (raw.includes("近5日涨停池对照") && raw.includes("[{")) {
    const prefix = raw.split("[{")[0].replace(/[:：]\s*$/, "");
    const rows = parseLimitHistory(raw);
    if (rows.length) {
      return `<div>${escapeHtml(prefix)}</div><div class="history-table">${rows.map(row => {
        const industries = Object.entries(row.top_industries || {})
          .slice(0, 4)
          .map(([name, count]) => `${name}${count}`)
          .join(" / ");
        return `<div class="history-row"><span>${formatCompactDate(row.date)}</span><b>${row.limit_up_count || "--"}家</b><span>${escapeHtml(industries)}</span></div>`;
      }).join("")}</div>`;
    }
  }
  if (raw.length > 260 && (raw.includes("[{") || raw.includes("{'"))) {
    return escapeHtml(raw.substring(0, 160) + "...");
  }
  return escapeHtml(raw);
}

function parseLimitHistory(text) {
  try {
    const start = text.indexOf("[{");
    if (start < 0) return [];
    const jsonish = text.slice(start)
      .replace(/'/g, '"')
      .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":');
    const parsed = JSON.parse(jsonish);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function formatCompactDate(value) {
  const s = String(value || "");
  if (/^\d{8}$/.test(s)) return `${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return escapeHtml(s);
}

/* =========================
   专题跟踪
========================= */
function renderTopics(data) {
  updatePanelMeta("topics", data.timestamp);
  const el = document.getElementById("topics");
  const topics = normalizeTopicsForDisplay(data.topics || []);
  if (!topics.length) { el.innerHTML = '<div class="empty">暂无专题跟踪</div>'; return; }

  const visible = pickVisibleTopics(topics);
  const hidden = topics.filter(t => !visible.includes(t));
  el.innerHTML = renderTopicsDecision(topics) + '<div class="grid">' + visible.map(t => renderTopicCard(t)).join("") + '</div>' +
    (hidden.length ? `<details class="compact-details topics-all"><summary>展开全部专题（${topics.length}）</summary><div class="grid">${hidden.map(t => renderTopicCard(t)).join("")}</div></details>` : "");
}

function topicResearchTimestamp(topic) {
  const field = ["analysis_time", "research_updated_at", "updated_at", "timestamp"].find(key => Object.prototype.hasOwnProperty.call(topic, key));
  return field ? topic[field] : "";
}

function topicNeedsReview(topic) {
  if (topic.update_scope === "closing_representatives_only" || topic.source_status === "invalidated") return true;
  const cutoff = isMarketOpenDate() ? shanghaiClock().date : String(cached('data/postmarket.json')?.trade_date || shanghaiClock().date);
  const awareStamp = value => {
    const raw = typeof value === "string" ? value.replace(/(T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, '$1:00$2') : value;
    return alertDeadlineMs(raw);
  };
  const research = awareStamp(topicResearchTimestamp(topic));
  const current = stamp => Number.isFinite(stamp) && stamp <= Date.now() && shanghaiClock(new Date(stamp)).date === cutoff;
  if (!current(research)) return true;
  if (Object.prototype.hasOwnProperty.call(topic, "source_as_of") && !current(awareStamp(topic.source_as_of))) return true;
  if (Object.prototype.hasOwnProperty.call(topic, "valid_until")) {
    const deadline = awareStamp(topic.valid_until);
    if (!Number.isFinite(deadline) || deadline <= Date.now() || deadline < research) return true;
  }
  return false;
}

function normalizeTopicsForDisplay(topics) {
  return topics.slice().sort((a, b) => {
    const freshDiff = Number(Boolean(b.updated_at || b.timestamp)) - Number(Boolean(a.updated_at || a.timestamp));
    if (freshDiff) return freshDiff;
    const timeDiff = new Date(b.updated_at || b.timestamp || 0).getTime() - new Date(a.updated_at || a.timestamp || 0).getTime();
    if (timeDiff) return timeDiff;
    const important = topicImportanceScore(b) - topicImportanceScore(a);
    if (important) return important;
    return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hans-CN");
  });
}

function topicImportanceScore(topic) {
  const text = [topic?.name, topic?.status, topic?.conclusion, topic?.action].join(" ");
  let score = 0;
  if (topic?.display === "integrated" || topic?.level === "母题材") score += 20;
  if (/强化|强主线|强分支/.test(text)) score += 12;
  if (/风险|退潮|回避/.test(text)) score += 8;
  if (/观察|资金博弈/.test(text)) score += 4;
  return score;
}

function renderTopicRepresentativeFacts(t) {
  const facts = t.representative_facts || (t.update_scope === "closing_representatives_only" ? t : null);
  if (!facts || typeof facts !== "object") return "";
  const summary = userFacingText(facts.summary || facts.conclusion || "");
  const evidence = arrayTextItems(facts.evidence);
  const quotes = (facts.representatives || []).filter(q=>q.name && q.source && Number.isFinite(q.change_pct)
    && q.quote_time && parseTimestampMs(q.quote_time)<=Date.now());
  return (quotes.length ? '<div class="evidence-line">'+quotes.map(q=>escapeHtml(q.name+" "+formatPct(q.change_pct)+" · "+formatUpdateTime(q.quote_time))).join("　")+'</div>' : '') +
    '<details class="alert-detail"><summary>查看代表股行情依据</summary><p>仅更新代表股行情，不等同于专题研究更新。</p><p>'+escapeHtml(summary)+'</p>'+
    evidence.map(row=>'<p>'+escapeHtml(row)+'</p>').join("")+'</details>';
}

function renderTopicCard(t) {
    if (topicNeedsReview(t)) return `<div class="card"><div class="card-head"><b>${escapeHtml(t.name)}</b></div><p>旧研究待复核 · ${escapeHtml(formatUpdateTime(topicResearchTimestamp(t)) || '研究时间未记录')}</p><p>先核对最新催化、行业表现和代表股；不沿用旧的买卖条件。</p><details><summary>查看当时的研究记录</summary><p>${escapeHtml(t.conclusion || t.core_view || '')}</p><p>${escapeHtml(t.action || '')}</p></details>${renderTopicRepresentativeFacts(t)}</div>`;
    const statusText = String(t.status || "");
    const statusCls = statusText.includes("强化") || statusText.includes("强主线") ? "strong" :
                      statusText.includes("弱化") || statusText.includes("退潮") || statusText.includes("风险") ? "sentiment" : "";
    const statusBadge = statusCls === "strong" ? "🔥" :
                        statusCls === "sentiment" ? "🔻" : "➖";
    const updatedAt = formatUpdateTime(topicResearchTimestamp(t));
    const conclusion = t.conclusion || t.core_view || "";
    const related = Array.isArray(t.related_topics) ? t.related_topics : [];
    return `<div class="card ${statusCls}">
      <div class="card-head"><b>${t.name}</b></div>
      ${updatedAt ? `<div class="card-updated"><span class="updated-dot"></span>已更新 · ${updatedAt}</div>` : ""}
      <div class="card-body">${statusBadge} ${escapeHtml(t.status || "观察")}</div>
      ${conclusion ? `<div class="topic-conclusion">${escapeHtml(conclusion)}</div>` : ""}
      ${related.length ? `<div class="topic-related">${related.slice(0, 6).map(v => `<span>${escapeHtml(v)}</span>`).join("")}</div>` : ""}
      ${t.action ? `<div class="card-body">${escapeHtml(t.action)}</div>` : ""}
      ${Array.isArray(t.representatives) ? t.representatives.map(row => `<div class="evidence-line">${escapeHtml(row.name)} ${escapeHtml(String(row.code || '').replace(/^(sh|sz)/, ''))}：${escapeHtml(String(row.change_pct))}% · ${escapeHtml(formatUpdateTime(row.quote_time))} · ${escapeHtml(String(row.source || '').replace('HTTP', ''))}</div>`).join('') : ''}
      ${renderTopicRepresentativeFacts(t)}
      ${t.risk ? `<p class="card-body">风险：${escapeHtml(t.risk)}</p>` : ''}
      ${t.invalidate ? `<p class="card-body">暂不参与的情况：${escapeHtml(t.invalidate)}</p>` : ''}
      ${t.note ? `<details class="alert-detail"><summary>更新依据</summary><div>${escapeHtml(t.note)}</div></details>` : ""}
      ${Array.isArray(t.history) && t.history.length ? `<details class="alert-detail"><summary>查看上一次研究记录</summary><div>${escapeHtml(t.history[t.history.length - 1].updated_at || '')}：${escapeHtml(t.history[t.history.length - 1].conclusion || '')}</div></details>` : ''}
    </div>`;
}

function pickVisibleTopics(topics) {
  const recent = topics.filter(t => !topicNeedsReview(t));
  if (recent.length < topics.length) return recent.slice(0, 3).concat(topics.filter(topicNeedsReview).slice(0, Math.max(0, 3 - recent.length)));
  const integrated = topics.filter(t => t.display === "integrated" || t.level === "母题材");
  if (integrated.length) return integrated.slice(0, 4);
  const focus = topics.find(t => /强化|强|观察|博弈/.test([t.status, t.action].join(" ")) && !/风险|弱|降级|回避/.test([t.status, t.action, t.note].join(" "))) || topics[0];
  const risk = topics.find(t => /风险|弱|降级|回避/.test([t.status, t.action, t.note].join(" ")));
  const pending = topics.find(t => t !== focus && t !== risk && /观察|待|验证/.test([t.status, t.action, t.note].join(" ")));
  const seen = new Set();
  return [focus, risk, pending].filter(Boolean).filter(t => {
    const key = t.name || JSON.stringify(t);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function renderTopicsDecision(topics) {
  const reviewCount = topics.filter(topicNeedsReview).length;
  topics = topics.filter(t => !topicNeedsReview(t));
  const integrated = topics.filter(t => t.display === "integrated" || t.level === "母题材");
  const decisionTopics = integrated.length ? integrated : topics;
  const riskTopics = decisionTopics.filter(t => t.type === "risk_line" || /风险|退潮|弱化|回避|转弱|未延续|下挫/.test(t.status||""));
  const focus = decisionTopics.find(t=>!riskTopics.includes(t));
  const risk = riskTopics[0];
  const updatedCount = topics.length;
  const watchText = focus?.action || "等待专题更新";
  return `<div class="decision-strip topics-decision">
    <div class="decision-card primary">
      <span class="decision-label">近期专题重点</span>
      <b>${escapeHtml(focus?.name || "暂无")}</b>
      <span>${escapeHtml(focus?.status || "观察")}</span>
    </div>
    <div class="decision-card action">
      <span class="decision-label">研究结论与下一步</span>
      <b>${escapeHtml(focus?.conclusion || focus?.action || "等待盘面确认")}</b>
      <span>${escapeHtml(watchText)}</span>
    </div>
    <div class="decision-card risk">
      <span class="decision-label">需要小心</span>
      <b>${escapeHtml(risk?.name || "暂无明确风险方向")}</b>
      <span>${escapeHtml(risk?.status || "")}</span>
    </div>
    <div class="decision-card neutral">
      <span class="decision-label">关联题材</span>
      <b>${integrated.length || updatedCount} 组近期研究 · ${reviewCount}组待复核</b>
      <span>${escapeHtml(decisionTopics.slice(0, 3).map(t => t.name).join(" / "))}</span>
    </div>
  </div>`;
}

/* =========================
   需求板块
========================= */
function renderRequirements(data) {
  updatePanelMeta("requirements", data.timestamp);
  const el = document.getElementById("requirements");
  if (!el) return;
  const items = data.requirements || [];
  if (!items.length) {
    el.innerHTML = '<div class="empty">暂无需求</div>';
    return;
  }

  const summary = data.summary ? `<div class="breadth">${escapeHtml(data.summary)}</div>` : "";
  const cards = items.map(item => {
    const priorityCls = item.priority === "P0" ? "p0" : item.priority === "P1" ? "p1" : "p2";
    const scope = (item.scope || []).map(v => `<span class="tag">${escapeHtml(v)}</span>`).join("");
    const acceptance = (item.acceptance || []).map(v => `<li>${escapeHtml(v)}</li>`).join("");
    const links = (item.links || []).map(v => `<span class="muted">${escapeHtml(v)}</span>`).join(" · ");
    return `<div class="requirement-card ${priorityCls}">
      <div class="requirement-head">
        <span class="badge ${priorityCls === "p0" ? "risk" : "watch"}">${escapeHtml(item.priority || "P2")}</span>
        <b>${escapeHtml(item.title || item.id || "未命名需求")}</b>
        <span class="requirement-status">${escapeHtml(item.status || "待处理")}</span>
      </div>
      <div class="card-body muted">${escapeHtml(item.id || "")} · ${escapeHtml(item.owner || "")}</div>
      ${scope ? `<div class="tag-row">${scope}</div>` : ""}
      ${acceptance ? `<ul class="requirement-list">${acceptance}</ul>` : ""}
      ${links ? `<div class="requirement-links">${links}</div>` : ""}
    </div>`;
  }).join("");

  el.innerHTML = summary + `<div class="requirements-grid">${cards}</div>`;
}

/* =========================
   数据源健康
========================= */
function renderSourceHealth(data) {
  updatePanelMeta("source-health", data.timestamp);
  const el = document.getElementById("source-health");
  if (!el) return;
  const sources = Array.isArray(data.sources)
    ? data.sources
    : Object.entries(data.sources || {}).map(([id, source]) => ({ id, ...(source || {}) }));
  const rules = data.rules || [];
  const sourceCards = sources.map(source => {
    const status = source.status || "unknown";
    const cls = status === "ok" ? "ok" : status === "degraded" ? "warn" : "bad";
    const label = status === "ok" ? "正常" : status === "degraded" ? "降级" : "异常";
    const cadence = source.cadence ? `<div class="source-meta">频率：${escapeHtml(source.cadence)}</div>` : "";
    const noteText = userFacingText(source.note || source.detail || "");
    const note = noteText ? `<div class="source-note">${escapeHtml(noteText)}</div>` : "";
    return `<div class="source-card ${cls}">
      <div class="source-head">
        <b>${escapeHtml(source.name || source.id || "未命名数据源")}</b>
        <span class="source-status">${label}</span>
      </div>
      <div class="source-meta">${escapeHtml(userFacingText(source.role || source.usage || source.detail || ""))}</div>
      ${cadence}
      ${note}
    </div>`;
  }).join("");
  const ruleList = rules.length ? `<div class="subsection"><h3>执行原则</h3>${renderBulletList(rules, "news-list")}</div>` : "";
  el.innerHTML = `
    <div class="source-grid">${sourceCards || '<div class="empty">数据源状态待更新</div>'}</div>
    ${ruleList}
  `;
}

/* =========================
   时间 / 状态
========================= */
function updateTime() {
  refreshTimeSensitiveAlerts();
  document.getElementById("status").innerText = loadFailures.size ? ([...loadFailures.values()].some(item => item.retained) ? "部分更新暂不可用 · 保留上次结果" : "部分数据待获取") : navigator.onLine ? (isMarketOpenDate() ? dataFreshness(dashboardEffectiveTimestamp()) : "休市 · 最近行情回看") : "网络未连接";
}
