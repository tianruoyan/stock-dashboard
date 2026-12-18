#!/usr/bin/env node
// Clock, lifecycle and stale-cache regressions. No sockets or live market requests.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..');
const smoke = fs.readFileSync(path.join(__dirname, 'smoke_dashboard_runtime.js'), 'utf8');
const fixture = { require, __dirname, console };
vm.createContext(fixture);
vm.runInContext(smoke.slice(0, smoke.indexOf('async function main()')) + '\nthis.FakeDocument = FakeDocument;', fixture);
const document = new fixture.FakeDocument(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
const handlers = {}, timers = new Map();
let now = Date.parse('2026-10-12T10:04:00+08:00'), id = 0, count = 0, offline = false;
const Clock = class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } };
const row = { id:'20261012-test', time:'10:00:00', sector:'测试方向', alert_class:'opportunity', type:'放量拉升',
  confirmation_level:'confirmed', valid_until:'2026-10-12T10:05:00+08:00',
  quote_audit:{provider:'测试源',quote_time:'2026-10-12T10:00:00+08:00',sanity_checks:{cross_source_verified:true},secondary_verification:{state:'passed'}}, leaders:[] };
let payload = {timestamp:'2026-10-12T10:04:00+08:00',source_status:'monitor_live',alerts:[row]};
const context = { document, navigator:{onLine:true},Date:Clock,Intl,JSON,Math,Number,String,Array,Object,RegExp,Set,Map,Promise,URL,AbortController,
  console:{log(){},warn(){},error(){}},localStorage:{getItem(){return null;},setItem(){},removeItem(){}},
  setInterval(){return 0;},clearInterval(){},setTimeout(fn,ms){timers.set(++id,{fn,ms});return id;},clearTimeout(i){timers.delete(i);},
  addEventListener(name,fn){handlers[name]=fn;},
  fetch:async()=>{count++;if(offline) throw Error('offline');return {ok:true,json:async()=>JSON.parse(JSON.stringify(payload))};}
};
context.window=context; document.addEventListener=(name,fn)=>handlers[name]=fn;
vm.createContext(context);vm.runInContext(fs.readFileSync(path.join(ROOT,'app.js'),'utf8').replace(/^init\(\);$/m,''),context);
const read=code=>vm.runInContext(code,context);
read('FILES.splice(0,FILES.length,"data/alert.json")');
const normalized=extra=>context.normalizeAlertTime({...row,...extra},payload.timestamp,now);
let checks=0;const check=(value,label)=>{assert.ok(value,label);checks++;};
(async()=>{
  const leaders=['000001','000002'].map((code,i)=>({code,name:'代表'+i,price:10,source:'测试行情',
    change_pct:2+i,day_change_pct:2+i,delta:.8-i*.1,quote_time:payload.timestamp}));
  const card={leaders,sector:row.sector,started:payload.timestamp,updated:payload.timestamp,
    count:5,rising:4,level:'focus',phase:'集体走强'};
  const formal=normalized({time:'10:04:00',leaders,quote_audit:{provider:'测试行情',
    quote_time:payload.timestamp,secondary_verification:{state:'mismatch'}}});
  const result=context.shortlineCards({cards:[card]},[formal],now);
  check(result.cards.length===1 && result.used.has(formal),'formal and fast same pair shown only once');
  const view=context.shortlineCard(result.cards[0]);
  check(view.includes('重点关注') && view.includes('报价有差异'),'secondary does not block live observation');
  check(view.includes('4只上涨') && view.includes('近3分钟') && view.includes('接下来关注') && view.includes('风险：'),'card has evidence and next step');
  check(context.shortlineCards({cards:[card]},[],now+31000).cards.length===0,'stale primary removed');
  const box=document.getElementById('live-moves');
  const others=['乙','丙','丁'].map(sector=>({...card,sector}));
  context.renderWaves(box,[card,...others,{...card,level:'risk',phase:'走弱'}],{count:5,boards:[]});
  const top=box.innerHTML.split('wave-more')[0];
  check((top.match(/<article/g)||[]).length===3 && top.includes('注意风险'),'risk slot reserved');
  const plan={ready_at:'2026-10-12T09:15:00+08:00',core:['代表0','代表1'],sectors:[card.sector],
    stance:'留意跟涨',why:'同业上涨',watch:'看两只核心股',stop:'双双走弱就回避'};
  const watch={current_signal_date:'2026-10-12',timestamp:payload.timestamp,items:[{theme:card.sector,plan}]};
  const matched={...card,aligned:true,plan_time:plan.ready_at,focus_at:'2026-10-12T09:59:00+08:00',
    plan_check:{state:'match',label:'符合预期',reason:'两只一起上涨',core:leaders.map(q=>({...q,open:9})),
      valid_until:'2026-10-12T10:04:15+08:00'}};
  const compared=context.shortlineCards({watch,cards:[matched]},[],now).cards[0];
  const text=context.shortlineCard(compared);
  check(text.includes('符合预期') && text.includes('同业上涨') && text.includes('10:04｜'),'show actual comparison time, not earlier impulse time');
  check(!/plan_check|valid_until|ready_at|undefined/.test(text),'no raw plan fields');
  const expired=context.shortlineCards({watch,cards:[matched]},[],now+16000).cards[0];
  check(!expired.aligned && !context.shortlineCard(expired).includes('符合预期'),'expiry withdraws plan boost');
  context.renderWaves(box,[compared,{...compared,sector:'乙'},{...card,sector:'丙',outside:true},
    {...card,level:'risk',phase:'下跌'}],{count:5,boards:[]});
  const main=box.innerHTML.split('wave-more')[0];
  check(main.includes('符合预期') && main.includes('计划外机会') && main.includes('注意风险'),'planned, unplanned and risk visible together');
  const lastDay={...watch,current_signal_date:'2026-10-09'};
  const outdated=context.shortlineCards({watch:lastDay,cards:[matched]},[],now).cards[0];
  check(!outdated.aligned && !outdated.comparison && !context.shortlineCard(outdated).includes('符合预期'),'prior day plan not displayed');
  await context.updateAll({scheduleNext:true});
  check(document.getElementById('alerts').innerHTML.includes('确认机会'),'current verified alert is shown');
  now=Date.parse('2026-10-12T10:05:00+08:00');
  context.updateTime();
  check(!document.getElementById('alerts').innerHTML.includes('确认机会'),'clock alone expires the card at deadline');
  check(document.getElementById('alerts').innerHTML.includes('有效期已过'),'deadline is explained honestly');
  now=Date.parse('2026-10-12T10:04:00+08:00'); await context.updateAll();
  check(document.getElementById('alerts').innerHTML.includes('确认机会'),'unchanged cached JSON rerenders when clock changes');
  offline=true;now+=60000;await context.updateAll();
  check(!document.getElementById('alerts').innerHTML.includes('确认机会'),'failed refresh still expires retained evidence');
  check(context.cached('data/alert.json').alerts.length===1,'expiry retains original history');
  now=Date.parse('2026-10-12T10:04:00+08:00');
  for(const deadline of [undefined,null,'','invalid','2026-10-12T10:05:00','2026-02-30T10:05:00+08:00','2026-10-12T24:00:00+08:00','2026-10-12T09:59:00+08:00']) check(!context.isAlertFresh(normalized({valid_until:deadline}),now),'missing/invalid/contradictory deadline not current');
  check(!context.isAlertFresh(normalized({time:'bad'}),now),'invalid event time cannot become receipt time');
  check(!context.isAlertFresh(normalized({time:'2026-10-12T10:06:00+08:00'}),now),'future event outside existing tolerance rejected');
  check(context.isAlertFresh(normalized({time:'2026-10-12T10:04:30+08:00'}),now),'existing one-minute clock tolerance retained');
  check(!context.isAlertFresh(normalized({_sessionClosed:true}),now),'closed session overrides still-live deadline');
  check(!context.isAlertFresh(normalized({confirmation_level:'invalidated'}),now),'explicit invalidation overrides timing');
  check(context.alertConfirmationLevel(normalized(),false)==='invalidated','confirmed label cannot bypass expiry');
  const failedAudit={...row.quote_audit,secondary_verification:{state:'failed'}};
  check(context.alertConfirmationLevel(normalized({quote_audit:failedAudit}),true)==='candidate','contradictory quote audit cannot confirm');
  for(const key of ['price_move_valid','volume_valid','direction_ratio_valid']) {
    const quote_audit={...row.quote_audit,sanity_checks:{cross_source_verified:true,[key]:false}};
    check(!context.hasTrustedQuoteAudit({quote_audit}),`${key}: contradicting audit never trusted`);
    check(context.alertConfirmationLevel(normalized({quote_audit}),true)==='candidate',`${key}: contradicting audit never confirmed`);
  }
  check(context.alertConfirmationLevel(normalized({confirmation_level:'candidate'}),true)==='candidate','candidate is not auto-promoted');
  for (const state of ['pending','failed','error','mismatch','insufficient_precision']) {
    const item=normalized({confirmation_level:'candidate',leaders:[{name:'代表股',change_pct:2}],quote_audit:{...row.quote_audit,secondary_verification:{state}}});
    check(context.hasUsablePrimaryAlert(item),`${state}: secondary cannot veto primary`);
    const html=context.renderAlertConfirmation(item,'candidate','trade');
    check(html.includes('短线看什么') && !html.includes('等待交叉'),`${state}: timely trading guidance`);
    check(html.includes('报价有差异') === (state==='mismatch'),`${state}: only actual conflict warns`);
    item.quote_audit.quote_time='2026-10-09T10:00:00+08:00';
    check(!context.hasUsablePrimaryAlert(item),'stale primary never usable');
    check(context.renderAlertConfirmation(item,'candidate','trade').includes('行情暂不可用'),'bad primary warning retained');
  }
  check(context.alertTradingText('代表股上涨；缺少第二行情源交叉验证；成交放大5x')==='代表股上涨；成交为对比时段的5倍','trading facts retained without engineering text');
  offline=false;payload={...payload,source_status:'monitor_session_closed'};await context.updateAll();
  check(document.getElementById('alerts').innerHTML.includes('已收盘，仅供回看'),'all closed-session cards become historical');
  check(!document.getElementById('alerts').innerHTML.includes('确认机会'),'closed cards never keep confirmation badge');
  handlers.pagehide();check(read('refreshTimer')===null,'pagehide clears refresh timer');
  await context.updateAll({scheduleNext:true});check(read('refreshTimer')===null,'in-flight completion cannot restart hidden page timer');
  const before=count;handlers.pageshow();await read('refreshInFlight');
  check(count>before && read('refreshTimer')!==null,'BFCache pageshow resumes refresh and scheduling');
  const beforeVisible=count;document.hidden=false;handlers.visibilitychange();await read('refreshInFlight');check(count>beforeVisible,'returning to visible tab checks data');
  check(context.topicNeedsReview({updated_at:'2026-10-12T10:00:00+08:00',update_scope:'closing_representatives_only'}),'representative-only facts do not qualify as fresh research');
  const topicHtml=context.renderTopicCard({name:'主题',updated_at:'2026-10-09T10:00:00+08:00',conclusion:'原研究',representative_facts:{summary:'实际样本事实',source_as_of:'2026-10-12T10:00:00+08:00'}});
  check(topicHtml.includes('实际样本事实') && topicHtml.includes('不等同于专题研究更新') && topicHtml.includes('旧研究待复核'),'facts remain visible without rejuvenating old research');
  check(context.topicNeedsReview({updated_at:'2026-10-13T10:00:00+08:00'}),'future topic timestamp never presented current');
  for (const topic of [
    {updated_at:'2026-10-09T10:00:00+08:00',source_as_of:'2026-10-12T10:00:00+08:00'},
    {source_as_of:'2026-10-12T10:00:00+08:00'},
    {updated_at:'2026-10-12T10:00:00',source_as_of:'2026-10-12T10:00:00+08:00'},
    {analysis_time:null,updated_at:'2026-10-12T10:00:00+08:00'},
    {updated_at:'2026-10-12T10:04:01+08:00'},
    {updated_at:'2026-10-12T10:00:00+08:00',valid_until:'2026-10-12T10:04:00+08:00'}
  ]) check(context.topicNeedsReview(topic),'source refresh cannot renew missing/old/ambiguous/future/expired research');
  check(!context.topicNeedsReview({updated_at:'2026-10-12T10:00:00+08:00',source_as_of:'2026-10-12T10:00:00+08:00'}),'real current authored research remains usable');
  const oldResearch=context.renderTopicCard({name:'旧研究',updated_at:'2026-10-09T10:00:00+08:00',source_as_of:'2026-10-12T10:00:00+08:00'});
  check(oldResearch.includes(context.formatUpdateTime('2026-10-09T10:00:00+08:00')),'historical topic displays authored date, not newer source date');
  console.log(`PASS ${checks} alert clock/lifecycle/topic-truth assertions.`);
})().catch(error=>{console.error(error);process.exitCode=1;});
