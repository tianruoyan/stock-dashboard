#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "data", "runtime-smoke-report.json");
const BAD_LITERALS = ["[object Object]", "undefined", "None%", "NaN", "Infinity"];
const MOJIBAKE_RE = /[�ÃÂ]|(?:æ|å|ç|è|é)[A-Za-z0-9_\- ]{0,8}/;
const RAW_SOURCE_ERROR_RE = /Can not decode value starting with|JSON decode failed|proxy disconnect|failed with/i;
const TECHNICAL_SOURCE_ID_RE = /\b(ths_sina_or_akshare_quote_decode|tencent_hk_http|eastmoney_hk_akshare|official_policy_global_web_scan)\b/;
const OPTIONAL_FILES = new Set(["data/signal-review.json"]);
const REQUIRED_RENDER_TARGETS = [
  "dashboard-control",
  "watchlist-decision",
  "alerts-summary",
  "intraday-analysis",
  "intraday-indices",
  "premarket",
  "midday",
  "postmarket",
  "evening",
  "topics"
];

class FakeElement {
  constructor(tagName = "div", ownerDocument = null) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.attributes = {};
    this._id = "";
    this.className = "";
    this.innerHTML = "";
    this._textContent = "";
  }

  get id() {
    return this._id;
  }

  set id(value) {
    this._id = String(value || "");
    if (this._id && this.ownerDocument) {
      this.ownerDocument.elements.set(this._id, this);
    }
  }

  get textContent() {
    return this._textContent || this.innerHTML || this.children.map(child => child.textContent).join("");
  }

  set textContent(value) {
    this._textContent = String(value ?? "");
    this.innerHTML = "";
  }

  get innerText() {
    return this.textContent;
  }

  set innerText(value) {
    this.textContent = value;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index >= 0 ? this.parentNode.children[index + 1] || null : null;
  }

  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, reference) {
    child.parentNode = this;
    if (!reference) {
      this.children.push(child);
      return child;
    }
    const index = this.children.indexOf(reference);
    if (index < 0) {
      this.children.push(child);
    } else {
      this.children.splice(index, 0, child);
    }
    return child;
  }

  insertAdjacentElement(position, element) {
    if (position === "afterend" && this.parentNode) {
      const index = this.parentNode.children.indexOf(this);
      element.parentNode = this.parentNode;
      this.parentNode.children.splice(index + 1, 0, element);
      return element;
    }
    return this.appendChild(element);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = String(value);
  }

  closest(selector) {
    if (!selector.startsWith(".")) return null;
    const cls = selector.slice(1);
    let node = this;
    while (node) {
      if (node.hasClass(cls)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const results = [];
    const match = node => {
      if (selector.startsWith(".")) return node.hasClass(selector.slice(1));
      if (selector.startsWith("#")) return node.id === selector.slice(1);
      return node.tagName.toLowerCase() === selector.toLowerCase();
    };
    const walk = node => {
      for (const child of node.children) {
        if (match(child)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  hasClass(cls) {
    return String(this.className || "").split(/\s+/).includes(cls);
  }

  collectHtml() {
    return [
      this.innerHTML || "",
      this._textContent || "",
      ...this.children.map(child => child.collectHtml())
    ].join("");
  }
}

class FakeDocument {
  constructor(indexHtml) {
    this.elements = new Map();
    this.body = new FakeElement("body", this);
    this.buildFromIndex(indexHtml);
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  getElementById(id) {
    return this.elements.get(id) || null;
  }

  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }

  buildFromIndex(indexHtml) {
    const allIds = [...indexHtml.matchAll(/id="([^"]+)"/g)].map(match => match[1]);
    for (const id of allIds) {
      if (!this.elements.has(id)) {
        const el = this.createElement("div");
        el.id = id;
        this.body.appendChild(el);
      }
    }

    const sectionRe = /<section\b([^>]*)>([\s\S]*?)<\/section>/g;
    let sectionMatch;
    while ((sectionMatch = sectionRe.exec(indexHtml))) {
      const attrs = sectionMatch[1];
      const body = sectionMatch[2];
      const sectionId = firstMatch(attrs, /id="([^"]+)"/);
      if (!sectionId) continue;
      const section = this.getElementById(sectionId) || this.createElement("section");
      section.id = sectionId;
      section.className = firstMatch(attrs, /class="([^"]+)"/) || "panel";
      section.tagName = "SECTION";

      const h2 = this.createElement("h2");
      h2.textContent = stripTags(firstMatch(body, /<h2[^>]*>([\s\S]*?)<\/h2>/) || "");
      section.appendChild(h2);

      const childIds = [...body.matchAll(/id="([^"]+)"/g)].map(match => match[1]).filter(id => id !== sectionId);
      for (const id of childIds) {
        const child = this.getElementById(id) || this.createElement("div");
        child.id = id;
        if (child.parentNode && child.parentNode !== section) {
          child.parentNode.children = child.parentNode.children.filter(node => node !== child);
        }
        section.appendChild(child);
      }
    }

    const classMatches = [...indexHtml.matchAll(/class="([^"]*\bsector-grid\b[^"]*)"/g)];
    for (const match of classMatches) {
      const el = this.createElement("div");
      el.className = match[1];
      this.body.appendChild(el);
    }
  }
}

function firstMatch(text, re) {
  const match = String(text || "").match(re);
  return match ? match[1] : "";
}

function stripTags(text) {
  return String(text || "").replace(/<[^>]+>/g, "").trim();
}

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function readJsonIfExists(relPath) {
  try {
    return JSON.parse(readText(relPath));
  } catch {
    return {};
  }
}

function writeReport(report) {
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n", "utf8");
}

function nowIso() {
  const date = new Date();
  const offsetMs = 8 * 60 * 60 * 1000;
  return new Date(date.getTime() + offsetMs).toISOString().replace(/\.\d{3}Z$/, "+08:00");
}

function issue(severity, code, message, target = "") {
  return { severity, code, message, target };
}

async function main() {
  const issues = [];
  const consoleErrors = [];
  const indexHtml = readText("index.html");
  const appCode = readText("app.js");
  const document = new FakeDocument(indexHtml);
  const context = {
    document,
    window: {},
    navigator: { onLine: true },
    localStorage: {
      store: new Map(),
      getItem(key) {
        return this.store.has(key) ? this.store.get(key) : null;
      },
      setItem(key, value) {
        this.store.set(String(key), String(value));
      },
      removeItem(key) {
        this.store.delete(String(key));
      },
      clear() {
        this.store.clear();
      }
    },
    console: {
      log: () => {},
      warn: (...args) => consoleErrors.push(args.map(String).join(" ")),
      error: (...args) => consoleErrors.push(args.map(String).join(" "))
    },
    Date,
    JSON,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Set,
    Map,
    Promise,
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
    setTimeout: (fn, ms) => ms <= 12000 ? setTimeout(fn, ms) : 0,
    clearTimeout,
    fetch: async url => {
      const rel = String(url).split("?")[0].replace(/^\//, "");
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) {
        if (OPTIONAL_FILES.has(rel)) throw new Error(`optional missing: ${rel}`);
        throw new Error(`missing file: ${rel}`);
      }
      return {
        ok: true, status: 200,
        async json() {
          return JSON.parse(fs.readFileSync(abs, "utf8"));
        }
      };
    }
  };
  context.window = context;

  try {
    vm.runInNewContext(appCode, context, { filename: "app.js", timeout: 5000 });
    if (typeof context.updateAll === "function") {
      await context.updateAll();
      await Promise.resolve();
    } else {
      issues.push(issue("critical", "missing_update_all", "app.js 没有暴露 updateAll，无法执行运行时渲染"));
    }
  } catch (error) {
    issues.push(issue("critical", "runtime_exception", `${error.name}: ${error.message}`));
  }

  // Regression: accept the factual projection contract and structured risk text.
  if (typeof context.renderIntraday === 'function') {
    const target = document.getElementById('intraday-analysis'), saved = target.innerHTML;
    context.renderIntraday({main_trends:[{type:'fact',title:'回归测试主线',detail:'回归测试依据'}],summary:'事实摘要',indices:[]});
    if (!target.innerHTML.includes('回归测试主线') || !target.innerHTML.includes('回归测试依据')) {
      issues.push(issue('critical','fact_projection_not_rendered','事实型盘中主线没有渲染'));
    }
    target.innerHTML = saved;
    context.renderIntraday(readJsonIfExists('data/intraday.json'));
    const groups = context.middayTrendGroups([{name:'风险方向',status:'走弱',evidence:[{detail:'核心股继续下跌',metric:'pct',value:-2}]}]);
    if (groups.riskDetails[0] !== '核心股继续下跌' || context.arrayTextItems('字符串风险')[0] !== '字符串风险') {
      issues.push(issue('critical','structured_risk_rendering','午盘风险没有转换为可读文字'));
    }
    const old = new Date(Date.now()-3*86400000).toISOString();
    if (!context.dataFreshness(old).includes('历史') || !context.dataFreshness(new Date(Date.now()+3600000).toISOString()).includes('超前')) {
      issues.push(issue('critical','fact_time_freshness','历史或未来行情被当成实时行情'));
    }
    const expected = context.dashboardEvidenceRows()[0]?.timestamp;
    if (expected && context.dashboardEffectiveTimestamp() !== expected) {
      issues.push(issue('critical','derived_time_as_quote','衍生报告生成时间覆盖了行情时间'));
    }
  }

  if (typeof context.intradayCounts === 'function') {
    const check = (condition, code, message) => { if (!condition) issues.push(issue('critical', code, message, 'investor-review')); };
    const absent = {sentiment:{limit_up_count:null, limit_down_count:null, broken_limit_count:null}};
    const zeros = {sentiment:{limit_up_count:0, limit_down_count:0, broken_limit_count:0}};
    check(context.intradayCounts(absent).down === null, 'missing_not_zero', '缺失跌停统计被转成0');
    check(context.intradayWidthSignal(zeros,{}).title.includes('涨停0'), 'zero_is_valid', '真实0值被当成缺失');
    check(context.intradayRiskSpreadSignal(absent,[]).title.includes('待确认'), 'missing_not_safe', '缺失统计被判断为没有风险');
    check(context.renderPostmarketDecision({hotspots:[{type:'risk_line',name:'农业回落',status:'收盘排名居后'}]}).includes('农业回落'), 'risk_type_visible', '明确风险类型未在盘后顶部展示');
    check(!context.isExplicitRiskLine({type:'watch_line',risk:'若下跌则失效'}), 'watch_not_risk', '条件性风险被误判为当前风险线');
    check(!context.renderPostmarketSentimentIndicator({score:15,components:[]}).includes('15.0分'), 'legacy_score_hidden', '旧算法分数冒充当前情绪分');
    check(!context.renderPostmarketSentimentIndicator({method_version:'v1_sentiment_five_factors_20260911',score:null,components:[]}).includes('0.0分'), 'missing_score_hidden', '缺失情绪分被显示为0分');
    check(!context.recentStructureFact(new Date(Date.now()-48*3600000).toISOString()), 'previous_day_structure_hidden', '上个交易日的宽度被当成当日数据');
    const stalePool = context.renderWatchPool('watch_only', '观察池', '待更新', [{name:'样本股'}], [], false);
    check(stalePool.includes('行情待更新，暂不能判断') && !stalePool.includes('未触发（'), 'stale_watchlist_not_cleared', '缺行情时观察池被错误表述为未触发');
    const pre = context.renderPremarketDecision({watch_lines:['港股竞价、A股集合竞价、指数与观察池代表股的同向性。'], risk_lines:['竞价事实到位前禁止沿用旧值或把外盘叙事直接映射为A股结论。']});
    check(!pre.includes('港股竞价、A股集合竞价、指数与观察池代表股的同向性') && !pre.includes('竞价事实到位前禁止'), 'premarket_plain_fallback', '盘前卡片仍显示后台规则');
    check(!context.userFacingText('任一行情日期不是当日，或报价仍停留在未开市状态。').includes('继续下跌'), 'no_invented_invalidation', '数据缺失被编造成交易失效条件');
    check(!/sector_pct|limit_up_count/.test(context.structuredSignalText({metric:'sector_pct',value:-2,detail:'行业下跌2%'})), 'evidence_plain_language', '证据暴露工程字段');
    check(context.renderTopicCard({name:'旧专题',updated_at:'2020-01-01T15:00:00+08:00',action:'周一买入'}).includes('旧研究待复核'), 'old_topic_labeled', '旧专题未标记待复核');
  }

  // The visible board panels must consume actual industry quotes when concept feeds are absent.
  if (typeof context.buildIntradaySectorLists === 'function') {
    const row = (name, pct, age=0) => ({name, change_pct:pct, source:'腾讯财经HTTP', quote_time:new Date(Date.now()-age).toISOString()});
    const fixture = {concept_top5:[], concept_bottom5:[], industry_top5:[row('相对抗跌样本',-0.2)], industry_bottom5:[row('下跌样本',-5)], themes:[{name:'文字不能当行情', status:'观察强势'}]};
    let result = context.buildIntradaySectorLists(fixture);
    if (result.conceptTop[0]?.name !== '相对抗跌样本' || !result.strengthTitle.includes('相对抗跌行业') || !result.riskTitle.includes('跌幅靠前行业')) {
      issues.push(issue('critical','intraday_industry_fallback','行业行情未进入可见强弱榜，或下跌被错误写为上涨','intraday'));
    }
    const rendered = context.renderSectorRow(result.conceptTop[0],0,'up');
    if (!rendered.includes('sector-pct down') || !rendered.includes('腾讯财经')) issues.push(issue('critical','intraday_sign_source','抗跌榜负涨跌幅颜色或来源错误','intraday'));
    result = context.buildIntradaySectorLists({industry_top5:[row('旧值',1,86400000),row('无数值',null),row('非数字',NaN)],themes:fixture.themes});
    if (result.conceptTop.length) issues.push(issue('critical','intraday_invalid_quote','旧日、空值或文字标签进入涨跌排行','intraday'));
    result = context.buildIntradaySectorLists({...fixture, concept_top5:[row('概念上涨',2)],concept_bottom5:[row('概念下跌',-1)]});
    if (result.conceptTop[0]?.name !== '概念上涨' || !result.strengthTitle.includes('概念')) issues.push(issue('critical','intraday_concept_semantics','概念与行业口径混用','intraday'));
  }

  // Regression: data gaps and negated words must not become market facts.
  if (typeof context.renderPremarket === 'function') {
    const target = document.getElementById('premarket');
    const saved = target.innerHTML;
    const fixture = {timestamp: new Date().toISOString(), market_context: {},
      hk_auction: {sentiment: '不能判断竞价强弱'},
      us_overnight: {japan_korea: {indices: [{name: '日经225', change_pct: -1.2, note: '09:25 北京时间'}]}},
      hk_followup: {indices: [{name: '恒生指数', change_pct: -0.5}]}};
    context.renderPremarket(fixture);
    const rendered = target.innerHTML;
    for (const text of ['日经225', '-1.2%', '港股开盘后补充', '尚未取得集合竞价涨跌停统计']) {
      if (!rendered.includes(text)) issues.push(issue('critical', 'premarket_external_missing', `盘前回归缺少：${text}`, 'premarket'));
    }
    if (rendered.includes('偏进攻') || rendered.includes('涨停 <b>0</b>')) {
      issues.push(issue('critical', 'premarket_missing_facts_invented', '缺失竞价数据被推断为进攻或零涨跌停', 'premarket'));
    }
    target.innerHTML = saved;
  }

  for (const errorText of consoleErrors) {
    if (/optional missing: data\/signal-review\.json/.test(errorText)) continue;
    if (/load failed:\s*data\/signal-review\.json/.test(errorText)) continue;
    issues.push(issue("critical", "console_error", errorText));
  }

  const renderedTargets = {};
  for (const id of REQUIRED_RENDER_TARGETS) {
    const el = document.getElementById(id);
    const html = el ? el.collectHtml().trim() : "";
    renderedTargets[id] = html.length;
    if (!el) {
      issues.push(issue("critical", "missing_runtime_target", `运行时缺少容器 #${id}`, id));
    } else if (!html) {
      issues.push(issue("critical", "empty_runtime_target", `运行后关键区块为空：#${id}`, id));
    }
  }

  const wholePage = document.body.collectHtml();
  const radarEl = document.getElementById("opportunity-risk-radar");
  const radarHtml = radarEl?.collectHtml() || "";
  const coverage = readJsonIfExists("data/monitoring-coverage.json");
  if (radarEl) {
    const opportunityColumn = firstMatch(radarHtml, /<div class="radar-column">([\s\S]*?)<div class="radar-column">/) || radarHtml;
    const themeShifts = readJsonIfExists("data/theme-shifts.json");
    const criticalBlindSpots = Array.isArray(coverage.blind_spots)
      ? coverage.blind_spots.filter(item => item && item.severity === "critical")
      : [];
    for (const item of criticalBlindSpots) {
      const fallback = stableSnippet((item.fallback_checks || [item.fallback_action || item.conclusion || ""])[0]);
      if (fallback && !normalizeRenderedText(radarHtml).includes(fallback)) {
        issues.push(issue("critical", "blind_spot_not_rendered", `关键替代观察未进入机会与风险区：${fallback}`, "opportunity-risk-radar"));
      }
    }
    if (Array.isArray(themeShifts.shifts) && themeShifts.shifts.length && !radarHtml.includes("主线变化")) {
      issues.push(issue("critical", "theme_shift_not_rendered", "主线变化报告未进入机会/风险雷达", "opportunity-risk-radar"));
    }
    if (/(?:C|D)级/.test(opportunityColumn)) {
      issues.push(issue("critical", "low_quality_opportunity_rendered", "C/D级机会进入了机会候选栏，应转入下一步验证", "opportunity-risk-radar"));
    }
    checkDecisionNextActionRendering(radarHtml, issues);
    checkDecisionBriefRendering(radarHtml, issues);
    checkFallbackChecksRendering(radarHtml, coverage, issues);
    checkRadarGateRendering(document, radarHtml, issues);
  }
  checkDashboardConflictRendering(document, issues);
  checkDashboardThemeCards(document, issues);
  checkWatchlistQuoteSemantics(document, issues, context);
  checkTraderViewLanguage(document, issues);
  checkDecisionCardNoEllipsis(document, issues);
  checkDashboardEffectiveTimeRendering(document, issues);
  checkInvalidatedAlertRendering(document, issues);
  checkPremarketJapanKoreaGuard(document, issues);
  for (const literal of BAD_LITERALS) {
    if (wholePage.includes(literal)) {
      issues.push(issue("critical", "bad_literal_rendered", `页面运行后出现异常文本：${badLiteralLabel(literal)}`));
    }
  }
  if (MOJIBAKE_RE.test(wholePage)) {
    issues.push(issue("critical", "mojibake_rendered", "页面运行后出现疑似乱码文本"));
  }
  if (RAW_SOURCE_ERROR_RE.test(wholePage)) {
    issues.push(issue("critical", "raw_source_error_rendered", "页面运行后出现底层英文源错误，需转成中文复核提示"));
  }
  if (TECHNICAL_SOURCE_ID_RE.test(wholePage)) {
    issues.push(issue("critical", "technical_source_id_rendered", "页面运行后出现技术源 ID，需转成中文数据源名称"));
  }
  const statusText = document.getElementById("status")?.textContent || "";
  if (/JS ERROR/.test(statusText)) {
    issues.push(issue("critical", "window_onerror", statusText, "status"));
  }
  checkDataRenderCoverage(document, issues, context);

  const status = issues.some(item => item.severity === "critical")
    ? "critical"
    : issues.some(item => item.severity === "warning") ? "warning" : "ok";
  const report = {
    timestamp: nowIso(),
    status,
    summary: status === "ok"
      ? "页面运行时渲染烟雾测试通过。"
      : `页面运行时发现 ${issues.length} 个问题。`,
    issues,
    rendered_targets: renderedTargets,
    checks: [
      "使用本地真实 JSON 执行 app.js 的 updateAll 渲染路径。",
      "关键决策区块运行后必须非空。",
      "拦截 console error、JS ERROR、对象直出、未定义值、非数字值和疑似乱码。",
      "全页面不得展示底层英文源错误或技术源 ID，必须转成中文复核提示。",
      "关键替代观察必须进入机会与风险区。",
      "C/D级机会不得进入机会候选栏，只能进入下一步验证。",
      "机会与风险区必须渲染交易人可读的一句话动作、依据和盯盘条件。",
      "主页面不得展示信号队列、源状态、文件可信、自动化心跳、区块健康、降权等后台诊断词。",
      "无 A/B 级可用机会时，机会与风险区必须显示先防守、等确认、不追高。",
      "今日总控有效时间必须使用最新可信决策材料，不得使用 invalidated/missing/stale 文件时间。",
      "盘中异动无有效信号时，前台只显示当前不可用和替代观察，不展示后台诊断。",
      "日韩早盘源异常时必须显示固定中文待复核提示和复核清单，不得展示原始乱码/未核实字符串。",
      "核心 JSON 字段有数据时，页面对应区块必须渲染关键结论或代表项。"
    ]
  };
  writeReport(report);
  console.log(`${status}: ${report.summary}`);
  return status === "critical" ? 1 : 0;
}

function checkWatchlistQuoteSemantics(document, issues, context) {
  const watchlist = readJsonIfExists("config/watchlist.json");
  const watchlistQuotes = readJsonIfExists("data/watchlist-quotes.json");
  const intraday = readJsonIfExists("data/intraday.json");
  const premarket = readJsonIfExists("data/premarket.json");
  const rendered = normalizeRenderedText(document.getElementById("watchlist-decision")?.collectHtml() || "");
  const watchRows = Array.isArray(watchlist.watch_only?.stocks) ? watchlist.watch_only.stocks : [];
  const signalDate = value => String(value || "").match(/\d{4}-\d{2}-\d{2}/)?.[0] || "";
  const reviewDate = context.restDayReviewDate();
  const latestDate = reviewDate || context.shanghaiClock().date;
  if (reviewDate && (!rendered.includes(reviewDate+"收盘回看·非实时") || /强势·|弱势·/.test(rendered))) {
    issues.push(issue("critical","watchlist_history_mislabelled","休市时观察池须注明收盘日期，不能作为当前信号","watchlist-decision"));
  }
  const currentRows = [];
  if (signalDate(reviewDate ? watchlistQuotes.quote_as_of : watchlistQuotes.timestamp) === latestDate && Array.isArray(watchlistQuotes.stocks)) {
    currentRows.push(...watchlistQuotes.stocks);
  }
  if (!reviewDate && signalDate(intraday.timestamp) === latestDate && Array.isArray(intraday.hk_market?.stocks)) {
    currentRows.push(...intraday.hk_market.stocks);
  }
  const indicativeRows = signalDate(premarket.timestamp) === latestDate && Array.isArray(premarket.hk_auction?.stocks)
    ? premarket.hk_auction.stocks
    : [];
  const normalizeCode = value => {
    const raw = String(value || "").toLowerCase();
    if (/^hk\d+$/.test(raw)) return `hk${Number(raw.replace(/\D/g, ""))}`;
    return raw;
  };
  const pctLabel = value => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return "";
    const body = numeric.toFixed(2).replace(/\.?0+$/, "");
    return `${numeric > 0 ? "+" : ""}${body}%`;
  };

  for (const stock of watchRows) {
    const current = currentRows.find(row => normalizeCode(row.code) && normalizeCode(row.code) === normalizeCode(stock.code));
    const duplicateName = watchRows.filter(row => String(row.name || "") === String(stock.name || "")).length > 1;
    const stockCode = normalizeCode(stock.code);
    const renderedName = duplicateName
      ? stockCode.startsWith("hk")
        ? `${stock.name}（H股）`
        : `${stock.name}（A股）`
      : stock.name;
    if (reviewDate) {
      const at = context.parseTimestampMs(current?.quote_time);
      const clock = at && context.shanghaiClock(new Date(at));
      const closed = clock && clock.date===reviewDate && clock.minute >= (stockCode.startsWith("hk") ? 960 : 900)
        && current.status==="已收盘" && current.source && Number.isFinite(current.change_pct);
      const label = closed ? pctLabel(current.change_pct) : "缺收盘报价";
      if (!rendered.includes(context.watchStockDisplayName(stock)+label)) {
        issues.push(issue("critical","watchlist_close_mismatch",stock.name+"收盘回看与该证券收盘报价不符","watchlist-decision"));
      }
      continue;
    }
    const quoteAt = context.parseTimestampMs(current?.quote_time || current?.as_of);
    if (!context.isMarketOpenDate() || (quoteAt && (quoteAt>Date.now() || context.shanghaiClock(new Date(quoteAt)).date!==latestDate))) {
      if (rendered.includes(renderedName+"强势·") || rendered.includes(renderedName+"弱势·")) {
        issues.push(issue("critical","watchlist_old_quote_reused",stock.name+"历史报价被当作当日涨跌","watchlist-decision"));
      }
      continue;
    }
    if (!current || !Number.isFinite(Number(current.pct ?? current.change_pct))) continue;
    const expected = pctLabel(current.pct ?? current.change_pct);
    if (expected && !rendered.includes(`${renderedName}强势·${expected}`) && Number(current.pct ?? current.change_pct) >= 3) {
      issues.push(issue("critical", "watchlist_latest_quote_not_used", `${stock.name}观察池未使用同代码最新行情${expected}`, "watchlist-decision"));
    }
    const indicative = indicativeRows.find(row =>
      String(row.name || "").includes(String(stock.name || "")) &&
      /无成交|指示价|未成交|待成交/.test(`${row.status || ""} ${row.quote_state || ""}`)
    );
    const staleLabel = pctLabel(indicative?.change_pct ?? indicative?.pct);
    if (staleLabel && staleLabel !== expected && rendered.includes(`${renderedName}强势·${staleLabel}`)) {
      issues.push(issue("critical", "watchlist_indicative_quote_pollution", `${stock.name}观察池误用了无成交指示价${staleLabel}`, "watchlist-decision"));
    }
  }
}

main().then(code => process.exit(code)).catch(error => {
  writeReport({
    timestamp: nowIso(),
    status: "critical",
    summary: "页面运行时烟雾测试自身执行失败。",
    issues: [issue("critical", "runtime_smoke_failed", `${error.name}: ${error.message}`)]
  });
  console.error(error);
  process.exit(1);
});

function badLiteralLabel(literal) {
  return {
    "[object Object]": "对象被直接显示",
    "undefined": "未定义值被直接显示",
    "None%": "空值百分比被直接显示",
    "NaN": "非数字值被直接显示",
    "Infinity": "无限大数值被直接显示"
  }[literal] || "异常字面量";
}

function checkDataRenderCoverage(document, issues, context) {
  const checks = [];
  const intraday = readJsonIfExists("data/intraday.json");
  const premarket = readJsonIfExists("data/premarket.json");
  const midday = readJsonIfExists("data/midday.json");
  const postmarket = readJsonIfExists("data/postmarket.json");
  const topics = readJsonIfExists("data/topics.json");

  const reading = context.intradayReading(intraday);
  addCoverageCheck(checks, "section-intraday", reading || intraday.sentiment?.judgement || intraday.sentiment?.interpretation, "盘中全景盘面状态未渲染");
  const breadth = intraday.market_structure_facts?.breadth;
  if (reading && breadth && context.recentStructureFact(breadth.as_of) && Number.isInteger(breadth.advance_count) && Number.isInteger(breadth.decline_count)) {
    addCoverageCheck(checks,"section-intraday","上涨"+breadth.advance_count+" / 下跌"+breadth.decline_count,"实际涨跌家数未展示");
  }
  const currentUp = context.intradayCounts(intraday).up;
  addCoverageCheck(checks, "section-intraday", currentUp != null ? `涨停${currentUp}` : "", "盘中全景宽度未渲染");
  addCoverageCheck(checks, "section-intraday", themeCoverageSnippet(intraday.main_trends), "盘中全景主线未渲染");
  addCoverageCheck(checks, "section-intraday", firstIndexName(intraday), "盘中全景指数/港股快照未渲染");
  if (premarket.opening_brief && premarket.generation_mode === 'automatic_stage_guard') {
    const digest = premarket.opening_brief;
    for (const q of digest.news) addCoverageCheck(checks, "section-premarket", q.title, "盘前消息未渲染");
    for (const q of digest.plans) {
      for (const text of [q.theme,q.why,q.watch,q.stop]) addCoverageCheck(checks, "section-premarket", text, "盘前依据、确认或失效条件未完整渲染");
    }
    for (const q of digest.quotes) addCoverageCheck(checks, "section-premarket", q.name, "盘前报价未渲染");
  } else {
    addCoverageCheck(checks, "section-premarket", premarket.summary, "早盘 summary 未渲染");
    for (const key of ['opening_plan', 'action_conditions', 'invalidation_conditions']) {
      for (const text of (premarket[key] || [])) addCoverageCheck(checks, 'section-premarket', context.userFacingText(text), '盘前确认或失效条件未完整渲染');
    }
  }
  for (const key of ['a_share_mapping', 'hk_mapping']) {
    for (const row of (premarket[key] || [])) {
      addCoverageCheck(checks, 'section-premarket', row.theme, '盘前映射方向未渲染');
      for (const name of (row.core || [])) addCoverageCheck(checks, 'section-premarket', name, '盘前重点观察公司未渲染');
      addCoverageCheck(checks, 'section-premarket', row.read, '盘前映射理由未渲染');
    }
  }
  addCoverageCheck(checks, "section-midday", midday.morning_review?.one_sentence, "午盘一句话复盘未渲染");
  addCoverageCheck(checks, "section-midday", firstActionText(midday.afternoon_watch), "午盘下午关注信号未渲染");
  addCoverageCheck(checks, "section-postmarket", postmarket.closing_auction_patch?.summary, "盘后收盘竞价补丁未渲染");
  addCoverageCheck(checks, "section-postmarket", postmarket.sentiment_indicator?.method_version === 'v1_sentiment_five_factors_20260911' && postmarket.sentiment_indicator?.score != null ? `${Number(postmarket.sentiment_indicator.score).toFixed(1)}分` : "统计尚不足", "盘后市场情绪温度或缺失说明未渲染");
  addCoverageCheck(checks, "section-postmarket", firstThemeName(postmarket.hotspots), "盘后热点主线未渲染");
  addCoverageCheck(checks, "section-topics", firstThemeName(topics.topics), "专题首项未渲染");

  for (const check of checks) {
    const html = document.getElementById(check.target)?.collectHtml() || "";
    const rendered = normalizeRenderedText(html);
    if (check.snippet && !rendered.includes(check.snippet)) {
      issues.push(issue("critical", "key_data_not_rendered", check.message, check.target));
    }
  }
}

function checkDecisionCardNoEllipsis(document, issues) {
  const strips = document.querySelectorAll(".decision-strip") || [];
  strips.forEach((strip, index) => {
    const rendered = normalizeRenderedText(strip.collectHtml() || "");
    if (rendered.includes("...")) {
      issues.push(issue("critical", "decision_card_ellipsis_rendered", `交易决策卡出现省略号截断：第${index + 1}组`, "decision-strip"));
    }
  });
}

function checkDecisionTriggerRendering(radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const items = [
    ...(Array.isArray(feed.opportunities) ? feed.opportunities : []),
    ...(Array.isArray(feed.risks) ? feed.risks : []),
    ...(Array.isArray(feed.verifications) ? feed.verifications : [])
  ].filter(item => item && item.trigger_reason);
  if (!items.length) return;
  const rendered = normalizeRenderedText(radarHtml);
  if (!rendered.includes("触发")) {
    issues.push(issue("critical", "trigger_reason_not_rendered", "机会/风险雷达未显示触发原因", "opportunity-risk-radar"));
    return;
  }
  const mustRender = items.slice(0, 3).map(item => stableSnippet(item.trigger_reason)).filter(Boolean);
  for (const snippet of mustRender) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "trigger_reason_not_rendered", `触发原因未渲染：${snippet}`, "opportunity-risk-radar"));
    }
  }
}

function checkDecisionNextActionRendering(radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const items = [
    ...(Array.isArray(feed.opportunities) ? feed.opportunities : []),
    ...(Array.isArray(feed.risks) ? feed.risks : []),
    ...(Array.isArray(feed.verifications) ? feed.verifications : [])
  ].filter(item => item && item.next_action);
  if (!items.length) return;
  const rendered = normalizeRenderedText(radarHtml);
  if (!rendered.includes("动作")) {
    issues.push(issue("critical", "next_action_not_rendered", "机会/风险雷达未显示下一步动作", "opportunity-risk-radar"));
    return;
  }
  const mustRender = items.slice(0, 3).map(item => stableSnippet(item.next_action)).filter(Boolean);
  for (const snippet of mustRender) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "next_action_not_rendered", `下一步动作未渲染：${snippet}`, "opportunity-risk-radar"));
    }
  }
}

function checkDecisionUpgradeRendering(radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const items = (Array.isArray(feed.opportunities) ? feed.opportunities : [])
    .filter(item => item && item.upgrade_rank && item.upgrade_condition);
  if (!items.length) return;
  const rendered = normalizeRenderedText(radarHtml);
  if (!rendered.includes("升级")) {
    issues.push(issue("critical", "upgrade_condition_not_rendered", "机会/风险雷达未显示升级排序和升级条件", "opportunity-risk-radar"));
    return;
  }
  for (const item of items.slice(0, 3)) {
    const rank = `#${item.upgrade_rank}`;
    const condition = stableSnippet(item.upgrade_condition);
    if (!rendered.includes(rank)) {
      issues.push(issue("critical", "upgrade_rank_not_rendered", `升级排序未渲染：${rank}`, "opportunity-risk-radar"));
    }
    if (condition && !rendered.includes(condition)) {
      issues.push(issue("critical", "upgrade_condition_not_rendered", `升级条件未渲染：${condition}`, "opportunity-risk-radar"));
    }
  }
}

function checkDecisionBriefRendering(radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const brief = feed.decision_brief;
  const rendered = normalizeRenderedText(radarHtml);
  if (RAW_SOURCE_ERROR_RE.test(rendered)) {
    issues.push(issue("critical", "radar_raw_source_error_rendered", "机会/风险雷达仍展示底层英文源错误，需转成中文复核提示", "opportunity-risk-radar"));
  }
  if (!brief) return;
  if (!rendered.includes("判断依据")) {
    issues.push(issue("critical", "decision_brief_not_rendered", "判断依据区未显示依据摘要", "opportunity-risk-radar"));
    return;
  }
  for (const value of [brief.stance, brief.action].map(stableSnippet).filter(Boolean)) {
    if (!rendered.includes(value)) {
      issues.push(issue("critical", "decision_brief_not_rendered", `依据摘要未渲染：${value}`, "opportunity-risk-radar"));
    }
  }
}

function checkTraderViewLanguage(document, issues) {
  const targets = [
    ["dashboard-control", "今日结论"]
  ];
  const forbidden = [
    "信号可用性",
    "主动观察覆盖",
    "冲突校验",
    "源状态",
    "文件可信",
    "自动化心跳",
    "区块健康",
    "数据可信",
    "证据分",
    "决策口径",
    "处置动作",
    "降权",
    "闸门",
    "action_plan",
    "quality_gate",
    "decision-feed",
    "data-trust",
    "source-health"
  ];
  for (const [id, label] of targets) {
    const rendered = normalizeRenderedText(document.getElementById(id)?.collectHtml() || "");
    for (const term of forbidden) {
      if (rendered.includes(term)) {
        issues.push(issue("critical", "backend_term_rendered", `${label}仍展示后台诊断词：${term}`, id));
      }
    }
  }
}

function checkSignalQueueRendering(rendered, queue, issues) {
  if (!queue) return;
  if (!rendered.includes("信号可用性")) {
    issues.push(issue("critical", "signal_queue_not_rendered", "机会/风险雷达未显示信号可用性队列", "opportunity-risk-radar"));
    return;
  }
  for (const label of ["可用机会", "风险优先", "只做验证", "禁用直用"]) {
    if (!rendered.includes(label)) {
      issues.push(issue("critical", "signal_queue_not_rendered", `信号可用性缺少分类：${label}`, "opportunity-risk-radar"));
    }
  }
  const summary = stableSnippet(queue.summary);
  if (summary && !rendered.includes(summary)) {
    issues.push(issue("critical", "signal_queue_not_rendered", `信号可用性摘要未渲染：${summary}`, "opportunity-risk-radar"));
  }
}

function checkObservationCoverageRendering(radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const coverage = feed.observation_coverage;
  if (!coverage) return;
  const rendered = normalizeRenderedText(radarHtml);
  if (!rendered.includes("主动观察覆盖")) {
    issues.push(issue("critical", "observation_coverage_not_rendered", "机会/风险雷达未显示主动观察覆盖", "opportunity-risk-radar"));
    return;
  }
  const summary = stableSnippet(coverage.summary);
  if (summary && !rendered.includes(summary)) {
    issues.push(issue("critical", "observation_coverage_not_rendered", `主动观察覆盖摘要未渲染：${summary}`, "opportunity-risk-radar"));
  }
  for (const snippet of ["主动扫描", "专题继承"]) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "observation_coverage_not_rendered", `主动观察覆盖缺少字段：${snippet}`, "opportunity-risk-radar"));
    }
  }
}

function checkDecisionConflictRendering(radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const conflicts = Array.isArray(feed.conflicts) ? feed.conflicts : [];
  if (!conflicts.length) return;
  const rendered = normalizeRenderedText(radarHtml);
  if (!rendered.includes("冲突校验")) {
    issues.push(issue("critical", "signal_conflict_not_rendered", "机会/风险雷达未显示冲突校验", "opportunity-risk-radar"));
    return;
  }
  for (const item of conflicts.slice(0, 3)) {
    const theme = stableSnippet(item.theme);
    const verdict = stableSnippet(item.verdict);
    if (theme && !rendered.includes(theme)) {
      issues.push(issue("critical", "signal_conflict_not_rendered", `冲突题材未渲染：${theme}`, "opportunity-risk-radar"));
    }
    if (verdict && !rendered.includes(verdict)) {
      issues.push(issue("critical", "signal_conflict_not_rendered", `冲突判定未渲染：${verdict}`, "opportunity-risk-radar"));
    }
  }
}

function checkDecisionSourceTrustRendering(radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const trust = readJsonIfExists("data/data-trust.json");
  const trustFiles = new Set((Array.isArray(trust.files) ? trust.files : []).map(item => String(item.file || "").replace(/^data\//, "")));
  const systemFiles = new Map([
    ["quality-report.json", "质量报告"],
    ["source-health.json", "数据源健康"],
    ["build-report.json", "构建报告"],
    ["smoke-report.json", "静态门禁"],
    ["runtime-smoke-report.json", "运行时门禁"],
    ["automation-health.json", "自动化心跳"],
    ["monitoring-coverage.json", "监测盲区"],
    ["section-health.json", "区块健康"]
  ]);
  const knownFiles = new Set([...trustFiles, ...systemFiles.keys()]);
  const items = [
    ...(Array.isArray(feed.opportunities) ? feed.opportunities : []),
    ...(Array.isArray(feed.risks) ? feed.risks : []),
    ...(Array.isArray(feed.verifications) ? feed.verifications : [])
  ].filter(item => item && Array.isArray(item.source_files) && item.source_files.some(source => knownFiles.has(String(source || "").replace(/^data\//, ""))));
  if (!items.length) return;
  const rendered = normalizeRenderedText(radarHtml);
  if (!rendered.includes("源状态")) {
    issues.push(issue("critical", "source_trust_not_rendered", "机会/风险雷达未显示来源可信状态", "opportunity-risk-radar"));
    return;
  }
  if (rendered.includes("未纳入可信矩阵")) {
    issues.push(issue("critical", "source_trust_unknown_rendered", "雷达源状态仍显示未纳入可信矩阵", "opportunity-risk-radar"));
  }
  const firstSource = String(items[0].source_files.find(source => knownFiles.has(String(source || "").replace(/^data\//, ""))) || "").replace(/^data\//, "");
  const row = (trust.files || []).find(item => String(item.file || "").replace(/^data\//, "") === firstSource);
  const label = stableSnippet(row?.label || systemFiles.get(firstSource) || firstSource.replace(/\.json$/, ""));
  if (label && !rendered.includes(label)) {
    issues.push(issue("critical", "source_trust_not_rendered", `雷达源状态未显示来源标签：${label}`, "opportunity-risk-radar"));
  }
}

function checkDashboardConflictRendering(document, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const conflicts = Array.isArray(feed.conflicts)
    ? feed.conflicts.filter(item => item && item.severity === "risk_first")
    : [];
  if (!conflicts.length) return;
  const rendered = normalizeRenderedText(document.getElementById("dashboard-control")?.collectHtml() || "");
  for (const snippet of ["先防守", "不追"]) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "dashboard_conflict_not_rendered", `今日结论未显示交易动作话术：${snippet}`, "dashboard-control"));
    }
  }
  for (const forbidden of ["主线冲突", "风险栏处理", "才允许从验证栏升级"]) {
    if (rendered.includes(forbidden)) {
      issues.push(issue("critical", "dashboard_conflict_jargon_rendered", `今日结论仍展示后台判定话术：${forbidden}`, "dashboard-control"));
    }
  }
}

function checkDashboardThemeCards(document, issues) {
  const rendered = normalizeRenderedText(document.getElementById("dashboard-control")?.collectHtml() || "");
  const badPriority = ["优先方向先控风险", "优先方向只观察", "优先方向不追高"];
  const badRelated = ["关联题材候选只验证", "关联题材有承接", "关联题材等待映射"];
  for (const snippet of [...badPriority, ...badRelated]) {
    if (rendered.includes(snippet)) {
      issues.push(issue("critical", "dashboard_theme_card_action_text", `题材卡仍展示处理动作而不是盘面题材：${snippet}`, "dashboard-control"));
    }
  }
  if (/关联题材/.test(rendered)) {
    issues.push(issue("critical", "dashboard_related_card_redundant", "今日结论第一屏不应同时展示与优先方向重复的关联题材卡", "dashboard-control"));
  }
  if (/进攻盯|风险盯/.test(rendered)) {
    issues.push(issue("critical", "dashboard_watch_old_labels", "今日结论第一屏不应继续展示旧的进攻盯/风险盯口径", "dashboard-control"));
  }
  if (!/强势验证|验证重点|上次验证条件/.test(rendered)) {
    issues.push(issue("critical", "dashboard_watch_new_labels_missing", "今日结论第一屏缺少强势验证/验证重点卡片", "dashboard-control"));
  }
  if (!/风险\/失效|上次风险记录/.test(rendered)) {
    issues.push(issue("critical", "dashboard_watch_new_labels_missing", "今日结论第一屏缺少风险/失效卡片", "dashboard-control"));
  }
  if (/甬矽电子[｜|]\s*半导体材料/.test(rendered)) {
    issues.push(issue("critical", "dashboard_packaging_stock_mislabeled", "甬矽电子属于封装/封测链，不应在今日结论中标成半导体材料", "dashboard-control"));
  }
  if (rendered.includes("待映射")) {
    issues.push(issue("critical", "dashboard_theme_standard_missing", "面向投资者的方向提示不能显示待映射占位词", "dashboard-control"));
  }
  for (const label of ["行情时间", "判断依据："]) {
    if (!rendered.includes(label)) {
      issues.push(issue("critical", "dashboard_conclusion_meta_missing", `今日结论缺少${label}说明`, "dashboard-control"));
    }
  }
  const order = [
    Math.max(rendered.indexOf("当前关注方向"), rendered.indexOf("上次关注方向")),
    Math.max(rendered.indexOf("当前回避方向"), rendered.indexOf("上次风险提示")),
    Math.max(rendered.indexOf("强势验证"), rendered.indexOf("验证重点"), rendered.indexOf("上次验证条件")),
    Math.max(rendered.indexOf("风险/失效"), rendered.indexOf("上次风险记录"))
  ];
  if (order.some(index => index < 0) || order.some((index, i) => i > 0 && index < order[i - 1])) {
    issues.push(issue("critical", "dashboard_card_order_wrong", "今日结论卡片顺序应为：关注方向、风险提示、验证重点/强势验证、风险/失效", "dashboard-control"));
  }
  if (/医药修复链|老登风格切换/.test(rendered)) {
    issues.push(issue("critical", "dashboard_theme_mixed_dimension", "今日结论不应直接展示混合交易状态或风格词，应显示统一交易分支", "dashboard-control"));
  }
  if (/\+\s*\+\d/.test(rendered)) {
    issues.push(issue("critical", "dashboard_watch_plus_plus", "今日结论个股理由不应出现“+ +涨幅”这类难读表达", "dashboard-control"));
  }
  if (/｜[^；。]*\s\/\s[^。]*｜/.test(rendered)) {
    issues.push(issue("critical", "dashboard_watch_slash_chain", "今日结论个股理由不应使用斜杠串联多只股票，应使用分号断句", "dashboard-control"));
  }
  if (/主线变化[：:]老登风格切换.*老登风格切换/.test(rendered)) {
    issues.push(issue("critical", "dashboard_theme_duplicate", "题材卡仍重复展示主线变化前缀和原题材名", "dashboard-control"));
  }
  const intraday = readJsonIfExists("data/intraday.json");
  const postmarket = readJsonIfExists("data/postmarket.json");
  const hasSemiconductor = [
    ...(Array.isArray(intraday.main_trends) ? intraday.main_trends : []),
    ...(Array.isArray(postmarket.hotspots) ? postmarket.hotspots : [])
  ].some(item => {
    const text = `${item?.name || ""} ${item?.status || ""} ${item?.risk || ""}`;
    return /半导体/.test(text) && /强主线|强化|主线确认/.test(text) && !/风险线|风险未解除|不升级强主线|弱化|退潮/.test(text);
  });
  if (hasSemiconductor && /优先方向老登风格切换/.test(rendered)) {
    issues.push(issue("critical", "dashboard_theme_priority_wrong", "盘中/盘后存在半导体观察线时，优先方向不应被老登风格观察项覆盖", "dashboard-control"));
  }
  if (/优先方向半导体核心链/.test(rendered)) {
    issues.push(issue("critical", "dashboard_semiconductor_too_broad", "优先方向不应使用半导体核心链这种母题材，应拆到硅片/封装/设备/材料零部件等细分方向", "dashboard-control"));
  }
  if (hasSemiconductor && !/半导体硅片|半导体封装|半导体设备|半导体材料\/零部件/.test(rendered)) {
    issues.push(issue("critical", "dashboard_semiconductor_subtheme_missing", "存在半导体主线时，总控缺少半导体细分方向", "dashboard-control"));
  }
}

function checkFallbackChecksRendering(radarHtml, coverage, issues) {
  const blindSpots = Array.isArray(coverage.blind_spots) ? coverage.blind_spots : [];
  const rendered = normalizeRenderedText(radarHtml);
  for (const item of blindSpots) {
    if (!item || item.severity !== "critical") continue;
    const checks = Array.isArray(item.fallback_checks) ? item.fallback_checks : [];
    if (!checks.length) continue;
    const mustRender = checks.slice(0, 2).map(check => stableSnippet(check)).filter(Boolean);
    for (const snippet of mustRender) {
      if (!rendered.includes(snippet)) {
        issues.push(issue("critical", "fallback_checks_not_rendered", `核心盲区替代检查未渲染：${snippet}`, "opportunity-risk-radar"));
      }
    }
  }
}

function checkRadarGateRendering(document, radarHtml, issues) {
  const feed = readJsonIfExists("data/decision-feed.json");
  const opportunities = Array.isArray(feed.opportunities) ? feed.opportunities : [];
  if (!opportunities.length) return;
  const actionable = opportunities.filter(item => {
    const grade = String(item.signal_grade || "").toUpperCase();
    const action = String(item.use_action || "");
    const confidence = String(item.confidence || "");
    return ["A", "B"].includes(grade) && !/仅复核|降权|等待|低|low|不可|候选/.test(`${action} ${confidence}`);
  });
  if (actionable.length) return;
  const rendered = normalizeRenderedText(radarHtml);
  for (const snippet of ["判断依据", "可跟踪机会", "暂不碰原因", "改变判断的信号"]) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "radar_gate_not_rendered", `缺少判断依据区说明：${snippet}`, "opportunity-risk-radar"));
    }
  }
  for (const oldLabel of ["依据状态", "本区作用", "今天怎么做", "当前判断", "机会候选", "风险提示", "下一步验证"]) {
    if (rendered.includes(oldLabel)) {
      issues.push(issue("critical", "radar_old_decision_label_rendered", `判断依据区仍展示旧总控式栏目：${oldLabel}`, "opportunity-risk-radar"));
    }
  }
  const controlRendered = normalizeRenderedText(document.getElementById("dashboard-control")?.collectHtml() || "");
  for (const snippet of ["先防守", "不追"]) {
    if (!controlRendered.includes(snippet)) {
      issues.push(issue("critical", "dashboard_gate_not_rendered", `今日结论缺少交易人可读判断：${snippet}`, "dashboard-control"));
    }
  }
}

function checkDashboardTrustGateRendering(document, issues) {
  const trust = readJsonIfExists("data/data-trust.json");
  const files = Array.isArray(trust.files) ? trust.files : [];
  if (!files.length) return;
  const expected = [];
  for (const file of files) {
    if (["invalidated", "missing"].includes(file.status)) {
      expected.push(`${file.label}不可用`);
    } else if (file.freshness_status === "future") {
      expected.push(`${file.label}超前`);
    } else if (file.session_relevance === "current" && file.freshness_status === "stale") {
      expected.push(`${file.label}超时`);
    } else if (file.session_relevance === "current" && file.freshness_status === "aging") {
      expected.push(`${file.label}临近超时`);
    } else if (file.session_relevance === "current" && file.status === "degraded") {
      expected.push(`${file.label}降权`);
    }
  }
  if (!expected.length) return;
  const rendered = normalizeRenderedText(document.getElementById("dashboard-control")?.collectHtml() || "");
  for (const snippet of expected.slice(0, 4)) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "dashboard_trust_gate_not_rendered", `今日总控缺少文件可信状态：${snippet}`, "dashboard-control"));
    }
  }
}

function checkSectionUpcomingTrustRendering(document, issues) {
  const trust = readJsonIfExists("data/data-trust.json");
  const files = Array.isArray(trust.files) ? trust.files : [];
  const fileToSection = new Map([
    ["data/intraday.json", "section-intraday"],
    ["data/premarket.json", "section-premarket"],
    ["data/midday.json", "section-midday"],
    ["data/postmarket.json", "section-postmarket"],
    ["data/evening-sentiment.json", "section-evening"],
    ["data/topics.json", "section-topics"]
  ]);
  for (const file of files.filter(item => item.session_relevance === "upcoming")) {
    const target = fileToSection.get(file.file);
    if (!target) continue;
    const rendered = normalizeRenderedText(document.getElementById(target)?.collectHtml() || "");
    const expected = file.session_action || "等待对应阶段产出";
    if (!rendered.includes(expected) && !rendered.includes("今日待更新")) {
      issues.push(issue("critical", "section_upcoming_state_not_rendered", `${file.label} 未显示待产出状态：${expected}`, target));
    }
  }
}

function checkDashboardEffectiveTimeRendering(document, issues) {
  const trust = readJsonIfExists("data/data-trust.json");
  const files = Array.isArray(trust.files) ? trust.files : [];
  if (!files.length) return;
  const eligible = files
    .filter(file => ["data/intraday.json", "data/watchlist-quotes.json", "data/postmarket.json"].includes(file.file))
    .filter(file => file && file.timestamp)
    .filter(file => !["invalidated", "missing", "stale"].includes(file.status))
    .filter(file => ["current", "background"].includes(file.session_relevance))
    .filter(file => !["blocked", "unknown", "phase_expired", "future"].includes(file.freshness_status));
  if (!eligible.length) return;
  const latest = eligible
    .slice()
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
  const rendered = normalizeRenderedText(document.getElementById("dashboard-control")?.collectHtml() || "");
  const expectedTime = timestampHourMinute(latest.timestamp);
  if (expectedTime && !rendered.includes(expectedTime) && !rendered.includes('行情时间：')) {
    issues.push(issue("critical", "dashboard_effective_time_not_latest", `今日总控未显示最新可信决策材料时间：${latest.label} ${expectedTime}`, "dashboard-control"));
  }
  const invalidated = files.find(file => file.status === "invalidated" && file.timestamp);
  const invalidatedTime = timestampHourMinute(invalidated?.timestamp);
  if (invalidatedTime && invalidatedTime !== expectedTime && rendered.includes(invalidatedTime)) {
    issues.push(issue("critical", "dashboard_effective_time_invalidated", `今日总控有效时间引用了无效文件时间：${invalidated.label} ${invalidatedTime}`, "dashboard-control"));
  }
}

function timestampHourMinute(value) {
  const parsed = new Date(value || "");
  if (Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(parsed);
}

function checkInvalidatedAlertRendering(document, issues) {
  const alert = readJsonIfExists("data/alert.json");
  const intraday = readJsonIfExists("data/intraday.json");
  const trust = readJsonIfExists("data/data-trust.json");
  const trustRow = Array.isArray(trust.files)
    ? trust.files.find(item => item.file === "data/alert.json")
    : null;
  const invalidated = alert.source_status === "invalidated" || trustRow?.status === "invalidated";
  if (!invalidated) return;
  const html = [
    document.getElementById("alerts-summary")?.collectHtml() || "",
    document.getElementById("alerts")?.collectHtml() || ""
  ].join("");
  const rendered = normalizeRenderedText(html);
  if (!rendered.includes("当前不可用") || !rendered.includes("暂不提供交易/风险触发")) {
    issues.push(issue("critical", "invalidated_alert_not_rendered", "盘中异动失效时未显示当前不可用", "section-alerts"));
  }
  if (!rendered.includes("现在看什么") || !rendered.includes("宽度替代")) {
    issues.push(issue("critical", "invalidated_alert_fallback_missing", "盘中异动失效时未显示替代观察动作", "section-alerts"));
  }
  for (const snippet of ["主线替代", "新线替代"]) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "invalidated_alert_fallback_missing", `盘中异动替代观察缺少分类：${snippet}`, "section-alerts"));
    }
  }
  if (rendered.includes("暂停使用") || rendered.includes("污染批次") || rendered.includes("quote_audit") || rendered.includes("行情审计")) {
    issues.push(issue("critical", "invalidated_alert_backend_terms", "盘中异动失效状态仍展示后台诊断词", "section-alerts"));
  }
  if (rendered.includes("暂无新异动") || rendered.includes("等待触发") || rendered.includes("暂无盘中异动")) {
    issues.push(issue("critical", "invalidated_alert_shown_as_empty", "盘中异动失效时被渲染成普通空状态", "section-alerts"));
  }
  if (Date.parse(intraday.timestamp || "") > Date.parse(alert.timestamp || "")) {
    if (!rendered.includes("最新盘面变化") || !rendered.includes("不是短周期异动直接触发")) {
      issues.push(issue("critical", "intraday_fallback_not_rendered", "原异动源失效但盘中全景较新时，未展示明确标注来源的最新盘面变化", "section-alerts"));
    }
  }
}

function checkPremarketJapanKoreaGuard(document, issues) {
  const premarket = readJsonIfExists("data/premarket.json");
  const jk = premarket.us_overnight?.japan_korea;
  if (!jk) return;
  const statusText = normalizeRenderedText(jk);
  const needsGuard = /降级|未核实|待确认|再确认|decode|failed|error/i.test(statusText) || MOJIBAKE_RE.test(statusText);
  if (!needsGuard) return;
  const html = document.getElementById("section-premarket")?.collectHtml() || "";
  const rendered = normalizeRenderedText(html);
  const missingQuotes = premarket.opening_brief && rendered.includes("日经225、韩国综合指数暂无盘前报价");
  if (!missingQuotes && (!rendered.includes("日韩早盘：待复核") || !rendered.includes("复核清单"))) {
    issues.push(issue("critical", "japan_korea_guard_not_rendered", "日韩早盘数据源降级时未显示固定待复核提示和复核清单", "section-premarket"));
  }
  if (RAW_SOURCE_ERROR_RE.test(rendered)) {
    issues.push(issue("critical", "premarket_raw_source_error_rendered", "早盘区块仍展示底层英文源错误，需转成中文复核提示", "section-premarket"));
  }
  const rawSnippet = stableSnippet(jk);
  if (rawSnippet && rendered.includes(rawSnippet) && !rawSnippet.includes("日韩早盘")) {
    issues.push(issue("critical", "japan_korea_raw_text_rendered", `日韩早盘仍展示原始降级文本：${rawSnippet}`, "section-premarket"));
  }
}

function checkQualityImpactRendering(qualityHtml, issues) {
  const report = readJsonIfExists("data/quality-report.json");
  const counts = report.counts || {};
  const rendered = normalizeRenderedText(qualityHtml);
  const required = [
    ["blocking", "交易阻断"],
    ["price_review", "行情复核"],
    ["signal_review", "信号复核"],
    ["background_review", "背景复核"]
  ];
  for (const [key, label] of required) {
    if (Number(counts[key] || 0) > 0 && !rendered.includes(label)) {
      issues.push(issue("critical", "quality_impact_not_rendered", `数据质量卡未显示影响分层：${label}`, "data-quality-gate"));
    }
  }
  if ((Number(counts.blocking || 0) > 0 || Number(counts.price_review || 0) > 0) && !rendered.includes("交易影响")) {
    issues.push(issue("critical", "quality_impact_card_missing", "数据质量卡缺少交易影响卡片", "data-quality-gate"));
  }
}

function addCoverageCheck(checks, target, value, message) {
  const snippet = stableSnippet(value);
  if (snippet) checks.push({ target, snippet, message });
}

function stableSnippet(value) {
  const text = normalizeRenderedText(value);
  if (!text || text.length < 4) return "";
  return text.slice(0, Math.min(12, text.length));
}

function normalizeRenderedText(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, "")
    .trim();
}

function firstThemeName(value) {
  if (!Array.isArray(value) || !value.length) return "";
  const first = value.find(Boolean);
  if (!first) return "";
  return typeof first === "string" ? first : (first.name || first.sector || first.theme || first.title || "");
}

function themeCoverageSnippet(value) {
  const name = firstThemeName(value);
  if (/医药修复链|化学制药|创新药|CRO/.test(name)) return "创新药";
  if (/老登风格切换|券商|证券|保险|白酒|畜牧|权重/.test(name)) return "金融";
  return name.split(/[\/／]/)[0];
}

function firstActionText(value) {
  if (!Array.isArray(value) || !value.length) return "";
  const first = value.find(Boolean);
  if (!first) return "";
  return typeof first === "string" ? first : (first.text || first.action || first.note || first.name || "");
}

function checkQualityActionPlanRendering(qualityHtml, issues) {
  const report = readJsonIfExists("data/quality-report.json");
  const plan = Array.isArray(report.action_plan) ? report.action_plan : [];
  if (!plan.length) return;
  const rendered = normalizeRenderedText(qualityHtml);
  const first = plan[0] || {};
  for (const snippet of [first.label, stableSnippet(first.next_step)].filter(Boolean)) {
    if (!rendered.includes(snippet)) {
      issues.push(issue("critical", "quality_action_plan_not_rendered", `数据质量卡未显示处置计划：${snippet}`, "data-quality-gate"));
    }
  }
}

function firstIndexName(intraday) {
  if (Array.isArray(intraday.indices) && intraday.indices[0]) return intraday.indices[0].name || "";
  const aShare = intraday.index?.A_share_close_reference || intraday.index?.a_share_close_reference || intraday.index?.a_share_indices;
  if (Array.isArray(aShare) && aShare[0]) return aShare[0].name || "";
  const snapshot = intraday.index?.HK_close_window_snapshot;
  if (Array.isArray(snapshot) && snapshot[0]) return snapshot[0].name || "";
  return "";
}
