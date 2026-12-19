"""Minute-close paths. Never substitute the closing price for the alert price."""
import json
import math
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from urllib.request import urlopen

from import_monitor_signals import (DEFAULT_SIGNAL_LOG, convert_record, read_signal_records,
                                    read_json, write_json, parse_datetime)
from update_intraday_market import INDEX_CODES


def series(code, day):
    url = "https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=" + code
    with urlopen(url, timeout=5) as res:
        raw = json.load(res)["data"][code]
    block, quote = raw["data"], raw["qt"][code]
    key = day.replace("-", "")
    # The quote envelope can be refreshed after the auction. Use the dated
    # 15:00 bar itself, never a later fixed-price or after-hours trade.
    if (block["date"] != key or quote[2] != code[2:] or
            not re.fullmatch(key+r"(?:1[5-9]|2[0-3])[0-5]\d[0-5]\d", quote[30])):
        raise ValueError("not today's close")
    points = {}
    for line in block["data"]:
        mark, price, *_ = line.split()
        if not re.fullmatch(r"\d{4}",mark) or trading_minute(mark) is None:
            continue
        value = float(price)
        if not math.isfinite(value) or value <= 0 or mark in points:
            raise ValueError("bad minute quote")
        points[mark] = value
    prev = float(quote[4])
    if not math.isfinite(prev) or prev <= 0 or "1500" not in points:
        raise ValueError("missing closing point")
    return prev, points


def archived_series(root, code, day, now):
    if not re.fullmatch(r"(?:sh|sz|bj|pt)\d+",code) or day!=str(now.date()):
        raise ValueError("invalid session")
    path = root/"logs"/"minutes"/day/(code+".json")
    saved = read_json(path)
    at = parse_datetime(saved.get("collected_at"))
    values = saved.get("values")
    prev = saved.get("previous_close")
    if (saved.get("code")==code and saved.get("date")==day and saved.get("source")=="腾讯财经分时"
            and at and at<=now and at.date()==now.date() and at.hour>=15
            and isinstance(values,dict) and "1500" in values and type(prev) in (int,float)
            and math.isfinite(prev) and prev>0
            and all(re.fullmatch(r"\d{4}",k) and trading_minute(k) is not None
                    and type(v) in (int,float) and math.isfinite(v) and v>0 for k,v in values.items())):
        return prev,values
    prev, values = series(code,day)
    collected = datetime.now(now.tzinfo)
    write_json(path,dict(code=code,date=day,source="腾讯财经分时",collected_at=collected.isoformat(timespec="seconds"),
                        previous_close=prev,values=values))
    return prev,values


def pct(last, first):
    return round(100*(last/first-1), 2)


def timeline(code, prev, values, name=None):
    marks = {t:pct(values[t], prev) for t in ("0930","1130","1430","1500") if t in values}
    return dict(code=code, name=name or INDEX_CODES[code], points=marks,
                afternoon=pct(values["1500"], values["1130"]) if "1130" in values else None,
                tail=pct(values["1500"], values["1430"]) if "1430" in values else None)


def trading_minute(mark):
    m = int(mark[:2])*60+int(mark[2:4])
    if 570 <= m <= 690:
        return m-570
    if 780 <= m <= 900:
        return m-660
    return None


def follow(at, entry, points):
    start = trading_minute(at.strftime("%H%M"))
    if start is None or not entry or not math.isfinite(entry) or entry <= 0:
        return {}
    # 13:00 and 11:30 have the same trading-minute offset. Do not shift a
    # horizon if a minute is missing, or fill tomorrow's prices into today.
    path = {trading_minute(k)-start:pct(v, entry) for k,v in points.items()
            if k != "1300" and trading_minute(k) is not None and 0 < trading_minute(k)-start <= 30}
    result = {str(m):path[m] for m in (5,15,30) if m in path}
    if len(path) == 30:
        peak = draw = 0
        for _, move in sorted(path.items()):
            peak = max(peak, move)
            draw = min(draw, pct(100+move, 100+peak))
        result.update(high=peak, low=min(0,*path.values()), drawdown=draw)
    return result


def events(root, now):
    path = root/"logs"/f"movements-{now.date()}.jsonl"
    if path.exists():
        for line in path.read_text().splitlines():
            try:
                yield json.loads(line)
            except ValueError:
                continue
    for raw in read_signal_records(DEFAULT_SIGNAL_LOG, now):
        event = convert_record(raw)
        if event:
            event["risk"] = raw.get("side") == "down" or event.get("signal_type") == "risk"
            yield event


def wave_summary(root, now):
    # Never infer card impressions from archived raw detections.
    path = root/"logs"/f"shortline-{now.date()}.jsonl"
    if not path.exists():
        return None
    waves = {}
    for line in path.read_text().splitlines():
        try:
            item = json.loads(line)
            start, update = (parse_datetime(item[key]) for key in ("started","updated"))
            if start and update and start.date()==now.date() and start<=update<=now:
                waves.setdefault((item["sector"],start),set()).add(item["level"])
        except (KeyError, ValueError, TypeError):
            continue
    if waves:
        return dict(total=len(waves), focus=sum("focus" in x for x in waves.values()),
                    risk=sum("risk" in x for x in waves.values()))


def first_events(root, now):
    seen = {}
    for event in sorted(events(root, now), key=lambda e:e["time"]):
        at = parse_datetime(event.get("time"))
        if not at or at.date() != now.date() or at > now:
            continue
        key = (event["sector"], event["type"], bool(event.get("risk")))
        if key in seen and (at-seen[key]).total_seconds() < 300:
            continue
        seen[key] = at
        yield event


def stock_code(raw):
    raw = str(raw or "")
    if not re.fullmatch(r"(?:(?:sh|sz|bj))?\d{6}", raw):
        return ""
    if len(raw)>6:
        return raw
    return ("sh" if raw.startswith("6") else "sz" if raw.startswith(("0","3")) else "bj") + raw


def morning_pairs(root, day):
    from build_opportunity_watch import THEME_STOCKS
    from import_monitor_signals import INVESTMENT_ROOT
    pre = read_json(root/"data/premarket.json")
    brief = pre.get("opening_brief") or {}
    if pre.get("trade_date") != day:
        return []
    ready = parse_datetime(brief.get("ready_at"))
    timely = bool(not brief.get("historical") and ready and str(ready.date())==day and ready.hour*60+ready.minute<570)
    groups = read_json(INVESTMENT_ROOT/"configs/watchlists.json").get("small_deng",{})
    mapping = {}
    for group in groups.values():
        for row in group:
            code = stock_code(row["symbol"])
            if code:
                mapping.setdefault(row["name"],set()).add(code)
    pairs = []
    for idea in brief.get("plans",[]):
        names = idea.get("core") or THEME_STOCKS.get(idea["theme"],[])[:2]
        if len(names)!=2 or not all(n in idea["watch"] for n in names):
            continue
        pairs.append(dict(theme=idea["theme"], timely=timely, stance=idea["stance"],
                          stocks=[dict(name=n,code=next(iter(mapping[n])) if len(mapping.get(n,[]))==1 else "")
                                  for n in names]))
    return pairs


def check_pair(pair, paths):
    for q in pair["stocks"]:
        if q["code"] in paths:
            prev, values = paths[q["code"]]
            q["moves"] = {k:pct(values[k],prev) for k in ("0930","1000","1500") if k in values}
    moves = [q.get("moves",{}) for q in pair["stocks"]]
    if len(moves)!=2 or not all("1000" in v for v in moves):
        return "10点报价不全，无法比较"
    up = sum(v["1000"]>0 for v in moves)
    result = ("10点两只都没涨", "10点只有一只上涨", "10点两只都上涨")[up]
    if not all("1500" in v for v in moves):
        return result+"，收盘报价不全"
    close = [v["1500"] for v in moves]
    if max(close)<0:
        return result+"，收盘两只都下跌"
    return result+("，收盘两只都没涨", "，收盘只有一只上涨", "，收盘双双上涨")[sum(v>0 for v in close)]


def turning_point(name, prev, points, entries):
    # Ex-post sample of the largest three-minute move, not a simulated alert.
    samples = []
    for mark, price in sorted(points.items()):
        m = trading_minute(mark)
        if m is None or m < 3 or (mark >= "1300" and m < 123):
            continue
        start = int(mark[:2])*60+int(mark[2:])-3
        marks = [f"{t//60:02d}{t%60:02d}" for t in range(start,start+4)]
        if all(k in points for k in marks):
            samples.append((100*(price-points[marks[0]])/prev,mark))
    if not samples:
        return
    delta, mark = max(samples,key=lambda v:abs(v[0]))
    if abs(delta) < .45:
        return
    when = int(mark[:2])*3600+int(mark[2:])*60
    matches = []
    for e in entries:
        if name != e["sector"] or bool(e.get("risk")) != (delta<0):
            continue
        t = parse_datetime(e["time"])
        lag = t.hour*3600+t.minute*60+t.second-when
        if -180 <= lag <= 600:
            matches.append(t.strftime("%H:%M:%S"))
    return dict(name=name,mark=mark,delta=round(delta,2), alert=min(matches,default=None))


def scan_coverage(root, now, *, intraday=False):
    path = root/"logs"/f"scan-{now.date()}.jsonl"
    if not path.exists() or (now.hour<15 and not intraday):
        return None
    # Exclude the unfinished minute, lunch and all future minutes.
    expected = [m for m in range(570,min(900,now.hour*60+now.minute)) if m<690 or m>=780]
    scans, stocks, boards = set(),set(),set()
    with path.open() as lines:
        for line in lines:
            try:
                row = json.loads(line)
                at = parse_datetime(row["time"])
                if not at or at.date()!=now.date() or at>now:
                    continue
                minute = at.hour*60+at.minute
                if minute not in expected:
                    continue
                scans.add(minute)
                quote = parse_datetime(row.get("as_of"))
                if row["stocks"]>0 and quote and 0 <= (at-quote).total_seconds()<=30:
                    stocks.add(minute)
                if row["boards"]>0:
                    boards.add(minute)
            except (KeyError, TypeError,ValueError):
                continue
    def longest_gap(valid):
        start = prev = None
        longest = 0
        for m in expected:
            if m in valid:
                start = None
                continue
            if start is None or prev != m-1:
                start = m
            prev = m
            longest = max(longest,m-start+1)
        return longest
    return dict(total=len(expected), scanned=len(scans), stocks=len(stocks), boards=len(boards),
                stock_gap=longest_gap(stocks),board_gap=longest_gap(boards))


def collect(root, now, post):
    from review_learning import required_codes
    day = str(now.date())
    entries = list(first_events(root, now))
    codes = {stock_code(q.get("code")) for e in entries for q in e.get("leaders", [])[:2]}
    pairs = morning_pairs(root, day)
    codes.update(q["code"] for pair in pairs for q in pair["stocks"])
    codes.discard("")
    codes.update(required_codes(root,day))
    index = post.get("index") or {}
    sectors = index.get("industry_top5") or []
    ranked = {q["code"]:q["name"] for q in sectors[:3]+(index.get("industry_bottom5") or [])[:3]
              if re.fullmatch(r"pt\d+", str(q.get("code") or ""))}
    codes.update(ranked)
    paths = {}
    def get(code):
        try:
            paths[code] = archived_series(root, code, day, now)
        except (OSError, ValueError, TypeError, KeyError, IndexError):
            pass
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(get, list(INDEX_CODES)+sorted(codes)))
    lines = [timeline(code,*paths[code]) for code in INDEX_CODES if code in paths]
    signals = []
    for e in entries:
        at = parse_datetime(e["time"])
        for q in e.get("leaders", [])[:2]:
            code = stock_code(q.get("code"))
            when = parse_datetime(q.get("quote_time"))
            valid = when and 0 <= (at-when).total_seconds() <= 60 and q.get("source") and q.get("price")
            outcome = follow(at, q["price"], paths[code][1]) if code in paths and valid else {}
            move = outcome.get("15")
            status = "缺少当时价格或后续行情" if move is None else (
                "风险随后出现" if e.get("risk") and move<0 else "随后未继续下跌" if e.get("risk")
                else "上涨延续" if move>0 else "上涨未延续")
            if move is None and trading_minute(at.strftime("%H%M")) is not None and trading_minute(at.strftime("%H%M"))>225:
                status = "距收盘不足15分钟"
            signals.append(dict(title=f"{at:%H:%M:%S} {e['sector']} · {e['type']} · {q['name']}",
                                time=e["time"], code=code, price=q.get("price") if valid else None,
                                quote_time=q.get("quote_time"), source=q.get("source"), status=status, outcome=outcome))
    industries = [timeline(k,*paths[k],name) for k,name in ranked.items() if k in paths]
    for pair in pairs:
        pair["result"] = check_pair(pair, paths)
    swings = [turning_point(name,*paths[k],entries) for k,name in ranked.items() if k in paths]
    return dict(version=2,date=day, source="腾讯财经分时", timestamp=now.isoformat(timespec="seconds"),
                timeline=lines, industries=industries, signals=signals, events=len(entries), pairs=pairs,
                coverage=scan_coverage(root, now), waves=wave_summary(root, now),
                swings=sorted(filter(None,swings),key=lambda q:abs(q["delta"]),reverse=True),
                missing=len(codes.union(INDEX_CODES)-paths.keys()))



def refresh_review(root, now, post):
    if post.get("trade_date") != str(now.date()) or now.hour<15:
        return False
    path = root/"data/signal-review.json"
    old = read_json(path)
    if old.get("date") == str(now.date()) and old.get("version")==2:
        last = parse_datetime(old.get("timestamp"))
        if not old.get("missing") or (last and now-last < timedelta(minutes=10)):
            return False
    review = collect(root, now, post)
    if old.get("date") == review["date"] and (
            len(review["timeline"])<len(old.get("timeline",[])) or
            len(review["industries"])<len(old.get("industries",[])) or
            review["events"]<old.get("events",0) or
            (old.get("version")==2 and old.get("missing",0) <= review["missing"])):
        return False
    from review_learning import replay
    review["lessons"] = replay(root, review, datetime.now(TZ))
    write_json(root/"logs"/f"signal-review-{now.date()}.json", review)
    write_json(path, review)
    tails = [row for row in review["timeline"] if row["tail"] is not None]
    if tails and post.get("source_mode") == "automatic_1630_close_fallback" and post == read_json(root/"data/postmarket.json"):
        patch = post["closing_auction_patch"]
        gains = sum(q["tail"]>0 for q in tails)
        falls = sum(q["tail"]<0 for q in tails)
        patch["summary"] = f"14:30至收盘，{len(tails)}个指数中{gains}个上涨、{falls}个下跌。"
        patch["signals"] = ["、".join(f"{q['name']}{q['tail']:+.2f}%" for q in tails)+"（腾讯财经分时）。"]
        patch["snapshot_1430"] = {q["name"]:q["points"]["1430"] for q in tails}
        post["risk"] = ["若领涨股高开后跌破开盘价，同行也转弱，不追早盘冲高。"]
        write_json(root/"data/postmarket.json", post)
    return True
