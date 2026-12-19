"""A dated news digest, kept separate from the original trading judgement."""
import json
import re
import sys
from datetime import datetime, timedelta
from urllib.request import urlopen

from build_opportunity_watch import THEME_STOCKS, extract_themes, previous_session, stamp
from import_monitor_signals import INVESTMENT_ROOT, TZ, read_json

CHANNELS = [
    ("政策", r"国务院|证监会|人民银行|央行|财政部|工信部|发改委|商务部|政治局"),
    ("公司", r"订单|签订|合同|中标|业绩|净利|减持|回购|增持|重组|停牌|供货|立案|获批"),
    ("海外", r"美联储|美国|关税|纳斯达克|英伟达|美光|出口限制|制裁"),
    ("汇率与商品", r"人民币|汇率|美元指数|原油|黄金|期铜|期银|碳酸锂|商品期货"),
    ("产业", r"芯片|机器人|算力|半导体|光模块|创新药|新能源|储能|电池|航天|光伏|汽车"),
]


def headlines(start, end):
    cursor = str(int(end.timestamp())*1000000)
    for _ in range(8):
        url = ("https://np-listapi.eastmoney.com/comm/web/getFastNewsList?"
               f"client=web&biz=web_news_col&fastColumn=102&pageSize=100&sortEnd={cursor}&req_trace=1")
        with urlopen(url, timeout=4) as response:
            block = json.load(response)["data"]
        rows = block["fastNewsList"]
        yield from rows
        if not rows or rows[-1]["showTime"] < start.strftime("%Y-%m-%d %H:%M:%S"):
            break
        if not block.get("sortEnd") or cursor == str(block["sortEnd"]):
            break
        cursor = str(block["sortEnd"])


def select_news(rows, start, end):
    buckets = {key: [] for key, _ in CHANNELS}
    seen = set()
    for row in rows:
        text, code = str(row.get("title") or "").strip(), str(row.get("code") or "")
        try:
            at = datetime.strptime(row["showTime"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=TZ)
        except (KeyError, TypeError, ValueError):
            continue
        if not start <= at <= end or not re.fullmatch(r"\d{12,24}", code) or len(text) < 7:
            continue
        key = re.sub(r"\W", "", text)[:18]
        if key in seen or re.search("龙虎榜|早报|一图|速览|涨停复盘|早知道|投资日历", text):
            continue
        category = next((k for k, pattern in CHANNELS if re.search(pattern, text)), None)
        if not category:
            continue
        seen.add(key)
        stocks = [s[2:] for s in row.get("stockList") or [] if isinstance(s,str) and re.fullmatch(r"[01]\.[036]\d{5}", s)]
        buckets[category].append(dict(title=text, at=at.isoformat(), group=category,
                                     codes=stocks[:2], source="东方财富快讯",
                                     url=f"https://finance.eastmoney.com/a/{code}.html"))
    def relevance(item):
        title = item["title"]
        return (bool(re.search("降息|加息|降准|关税|出口管制|禁令|立案|减持|预亏|预增|中标|停牌|获批", title)),
                bool(extract_themes(title)), bool(item["codes"]), item["at"])
    for group in buckets.values():
        group.sort(key=relevance, reverse=True)
    return [row for i in range(5) for row in sorted(
        [g[i] for g in buckets.values() if len(g)>i],key=relevance,reverse=True)][:10]


def opening_rows(pre, cutoff):
    us = pre.get("us_overnight") or {}
    asia = us.get("japan_korea") or {}
    hk = pre.get("hk_auction") or {}
    result = []
    for group, block in (("美股", us), ("日韩", asia), ("港股竞价", hk)):
        if not isinstance(block, dict):
            continue
        for field in ("indices", "stocks", "tech_stocks"):
            for q in block.get(field) or []:
                if not isinstance(q, dict):
                    continue
                at = stamp(q.get("quote_time"))
                collected = stamp(q.get("available_at") or q.get("collected_at"))
                if (at and at.date() == cutoff.date() and at <= cutoff and collected and collected <= cutoff
                        and q.get("name") and q.get("source") and isinstance(q.get("change_pct"), (int,float))):
                    result.append(dict(group=group, name=q["name"], pct=q["change_pct"],
                                       at=at.isoformat(), source=q["source"]))
    return result


def plans(quotes, news):
    ideas = {}
    for q in quotes:
        if q["name"] not in ("英伟达", "美光科技", "SK海力士", "三星电子", "中芯国际"):
            continue
        theme = {"英伟达":"AI算力", "中芯国际":"半导体制造"}.get(q["name"], "存储/HBM")
        ideas.setdefault(theme, []).append(q)
    result = []
    links = {"AI算力":"英伟达的走势可能影响国内服务器股开盘情绪，不能代替订单消息。",
             "存储/HBM":"先看存储芯片股是否跟随海外同行，别把一家公司涨跌当成全行业涨价。",
             "半导体制造":"对照中芯国际两地股价，再看同行是否跟上。"}
    for theme, rows in sorted(ideas.items(),key=lambda it:max(abs(q["pct"]) for q in it[1]),reverse=True):
        first, second = THEME_STOCKS[theme][:2]
        moves = [q["pct"] for q in rows]
        stance = "留意跟涨" if min(moves)>0 else "先防低开" if max(moves)<0 else "方向不一致，先观察"
        result.append(dict(theme=theme, core=[first,second], stance=stance, link=links[theme],
                           why="、".join(f"{q['name']}{q['pct']:+.2f}%" for q in rows),
                           watch=(f"若低开，先看{first}和{second}能否一起收复昨收。" if max(moves)<0 else
                                  f"看{first}和{second}能否一起上涨、守住开盘价。"),
                           stop=f"若{first}和{second}都跌破开盘价，先回避；只有一只走强也不追。"))
    for item in news:
        themes = extract_themes(item["title"])
        theme = next((t for t in themes if t in THEME_STOCKS and t != "老登风格切换"), None)
        if theme and theme not in ideas and item["group"] != "公司":
            a,b = THEME_STOCKS[theme][:2]
            result.append(dict(theme=theme, core=[a,b], stance="消息跟踪", why=item["title"],
                               watch=f"看{a}和{b}开盘后能否同步上涨。", stop="若仅一只冲高，不当成板块机会。"))
            ideas[theme] = []
    return result[:4]


def refresh_brief(root, now, pre, *, history=False):
    cutoff = min(now, now.replace(hour=9,minute=29,second=59,microsecond=0))
    if pre.get("trade_date") != str(now.date()) or (now > cutoff and not history):
        return False
    old = pre.get("opening_brief") or {}
    previous = previous_session(now)
    if not previous:
        return False
    start = datetime.fromisoformat(previous+"T15:00:00+08:00")
    news = old.get("news", [])
    at = stamp(old.get("news_checked"))
    if not at or now-at >= timedelta(minutes=2 if now.hour == 9 else 5) or not news:
        rows = []
        try:
            rows.extend(headlines(start, cutoff))
        except Exception as exc:
            print("morning news:", exc, file=sys.stderr)
        if rows:
            news = select_news(rows, start, cutoff) or news
            at = now
    quotes = opening_rows(pre, cutoff)
    auction = old.get("auction", [])
    if 925 <= now.hour*100+now.minute < 930:
        ticks = read_json(INVESTMENT_ROOT/"monitor.quotes.json").get("stocks", [])
        observed = [q for q in ticks if (stamp(q.get("quote_time")) or start) >= now.replace(hour=9,minute=25,second=0,microsecond=0)
                    and stamp(q["quote_time"]) <= now and q.get("source") and q.get("open",0) and q["open"]>0
                    and q["price"] == q["open"] and isinstance(q.get("change_pct"), (float,int))]
        if observed:
            auction = sorted(observed, key=lambda q:q["change_pct"], reverse=True)
    post = read_json(root/"data/postmarket.json")
    prior = []
    if post.get("trade_date") == previous:
        for item in (post.get("hotspots") or [])[:2]:
            if isinstance(item,dict):
                prior.extend(e["detail"] for e in (item.get("evidence") or [])[:2]
                             if isinstance(e,dict) and e.get("metric")=="sector_pct" and e.get("detail"))
    brief = dict(news=news, quotes=quotes, plans=plans(quotes,news),
                 auction=[{k:q[k] for k in ("name","code","change_pct","quote_time","source")} for q in auction],
                 news_checked=at.isoformat() if at else None, previous=previous, prior=prior, historical=history)
    review = read_json(root/"data/signal-review.json")
    lessons = review.get("lessons") or {}
    if not history and previous==review.get("date")==lessons.get("date") and lessons.get("next"):
        brief["lesson"] = lessons["next"]
        trial = lessons.get("experiment",{})
        if trial.get("days",0)>=20 and trial.get("samples",0)>=50:
            brief["lesson"] += trial["verdict"]
    if brief == old:
        return False
    # Record actual availability, not the earlier scheduler start time.
    ready = datetime.now(TZ)
    if not history and (ready.date()!=now.date() or ready.hour*60+ready.minute>=570):
        return False
    if {k:v for k,v in old.items() if k!="ready_at"} == brief:
        return False
    brief["ready_at"] = ready.isoformat(timespec="seconds")
    pre["opening_brief"] = brief
    return True


if __name__ == "__main__":
    from import_monitor_signals import ROOT, write_json
    from intraday_recovery import is_trading_day
    now = datetime.now(TZ)
    path = ROOT / "data/premarket.json"
    original = read_json(path)
    updated = dict(original)
    if (is_trading_day(ROOT, now) and now.hour >= 10 and not original.get("opening_brief")
            and refresh_brief(ROOT, now, updated, history=True) and read_json(path) == original):
        write_json(path, updated)
        print("Historical opening supplement:", len(updated["opening_brief"]["news"]))
