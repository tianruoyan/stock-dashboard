"""V1 post-close paper comparisons. Never write to live signals or holdings."""
import json
import math
import re
from functools import lru_cache
from collections import defaultdict
from datetime import date, timedelta
from statistics import mean

from import_monitor_signals import TZ, parse_datetime, read_json, write_json

WINDOWS = (1, 3, 5, 10)
LABELS = {"focus": "重点关注", "risk": "注意风险", "late": "不追高"}
# A modelling assumption, not a claim about any broker's fee schedule.
COST = 0.15  # percentage points, total round trip including slippage


def sessions(root, day):
    cal = read_json(root/"config/cn-market-calendar.json")
    if cal.get("verification_state") != "verified" or cal.get("market") != "CN":
        return []
    end = date.fromisoformat(day)
    if not cal.get("valid_from", "") <= day <= cal.get("valid_to", ""):
        return []
    days = []
    for n in range(33):
        d = end-timedelta(days=n)
        if str(d) < cal["valid_from"]:
            break
        if str(d) in cal.get("extra_open_days", []) or (
                d.weekday() not in cal.get("weekend_days", [5, 6]) and str(d) not in cal.get("holidays", [])):
            days.append(str(d))
            if len(days) > max(WINDOWS):
                break
    return days if days and days[0] == day else []


def positive(x):
    return type(x) in (int, float) and math.isfinite(x) and x > 0


def clock_mark(at, offset):
    minute = at.hour*60 + at.minute
    if 570 <= minute < 690:
        minute -= 570
    elif 780 <= minute < 900:
        minute -= 660
    else:
        return None
    minute += offset
    if minute > 240:
        return None
    h, m = divmod(minute+(570 if minute <= 120 else 660), 60)
    return f"{h:02}{m:02}"


def first_calls(root, day):
    """Use the original card clock, not the wave start or the largest later move."""
    path = root/"logs"/f"shortline-{day}.jsonl"
    rows = {}
    if not path.exists():
        return []
    with path.open(encoding="utf8") as lines:
        for line in lines:
            try:
                item = json.loads(line)
                at, start = (parse_datetime(item[k]) for k in ("updated","started"))
                if (item["level"] not in LABELS or not at or not start or start > at or
                        str(at.date()) != day or start.date()!=at.date() or not clock_mark(at, 0)):
                    continue
                key = (item["sector"], start, item["level"])
                if key not in rows or at < rows[key][0]:
                    rows[key] = at, item
            except (KeyError, ValueError, TypeError):
                continue
    return [item for _, item in sorted(rows.values(), key=lambda r:r[0])]


def pair(item):
    # A veto on the premarket pair must be judged on that pair, not board leaders.
    check = item.get("plan_check") or {}
    veto = item["level"]=="risk" and check.get("state")=="failed"
    quotes = check.get("core") if veto else item.get("leaders")
    at = parse_datetime(item["updated"])
    if not isinstance(quotes,list) or len(quotes)<2:
        return []
    for q in quotes[:2]:
        stamp = parse_datetime(q.get("quote_time"))
        if not (stamp and stamp.date()==at.date() and 0 <= (at-stamp).total_seconds() <= 30
                and positive(q.get("price")) and q.get("source") and q.get("name")
                and re.fullmatch(r"(sh|sz|bj)\d{6}",str(q.get("code")))):
            return []
    return quotes[:2] if quotes[0]["code"]!=quotes[1]["code"] else []


def book(root, day):
    return root/"logs/review-learning/v1"/(day+".json")


def required_codes(root, day):
    days = sessions(root,day)
    if not days:
        return set()
    calls = first_calls(root,day)
    codes = {q["code"] for item in calls for q in pair(item)}
    for prior in days[1:]:
        codes.update(q["code"] for row in read_json(book(root,prior)).get("calls",[])
                     if row["level"] in {"focus","risk"} for q in row["pair"])
    return codes


def tape(root, day, code):
    raw = read_json(root/"logs/minutes"/day/(code+".json"))
    at = parse_datetime(raw.get("collected_at"))
    prices = raw.get("values") or {}
    if (raw.get("code")==code and raw.get("date")==day and raw.get("source")=="腾讯财经分时"
            and at and str(at.date())==day and at.hour>=15 and positive(raw.get("previous_close"))
            and isinstance(prices,dict) and positive(prices.get("1500"))):
        return raw
    return {}


def change(value, base):
    return round(100*(value/base-1), 4)


def snapshot(root, day, now):
    """Freeze once. Old sessions are illustrative and never train the comparison."""
    target = book(root, day)
    if target.exists():
        return read_json(target)
    calls = []
    for item in first_calls(root,day):
        quotes = pair(item)
        calls.append(dict(sector=item["sector"], level=item["level"], at=item["updated"],
                          started=item["started"], phase=item.get("phase",""),
                          plan=item.get("plan_theme"), pair=[
                              {k:q[k] for k in ("name","code","price","source","quote_time")} for q in quotes]))
    result = dict(day=day, recorded=now.isoformat(), historical=str(now.date())!=day, calls=calls)
    if calls:
        write_json(target,result)
    return result


def due_rows(saved, dates, load):
    # Cap repeated, overlapping opportunities to the first per theme/day for
    # this experiment, before looking at any later price.
    rows, seen, pairs = [], set(), set()
    for row in saved["calls"]:
        if row["level"]!="focus" or row["sector"] in seen:
            continue
        seen.add(row["sector"])
        codes = tuple(sorted(q["code"] for q in row["pair"]))
        if codes and codes in pairs:
            continue
        pairs.add(codes)
        res = measure(row,dates,load)
        entry = dict(time=row["at"], sector=row["sector"], historical=saved["historical"])
        if "net" in res:
            entry.update({k:round(res[k],4) for k in ("net","wait","open") if k in res})
            entry.update(skipped=res.get("skipped"), legs=[
                dict(name=q["name"],entry=q["entry"],exit=q["exit"]) for q in res["legs"]])
        rows.append(entry)
    return rows


def scorecard(history):
    # Each day receives one vote. Never use a retrospective replay for selection.
    days = []
    returns, controls = [], []
    risks = 0
    for day, batch in sorted(history.items()):
        rows = batch["rows"]
        if not batch.get("coverage_ok") or not rows or any(r["historical"] or "wait" not in r for r in rows):
            continue
        days.append(mean(r["wait"]-r["net"] for r in rows))
        returns.extend(r["net"] for r in rows)
        controls.extend(r["wait"] for r in rows)
        risks += batch["risk_pairs"]
    result = dict(days=len(days), samples=len(returns), risks=risks, verdict="继续对照，暂不改变提醒条件。")
    if len(days)<20 or len(returns)<50 or risks<15:
        return result
    wins = [v for v in returns if v>0]
    losses = [-v for v in returns if v<0]
    result.update(profit_rate=round(100*len(wins)/len(returns),1), direct=round(mean(returns),2),
                  waited=round(mean(controls),2), gain=round(mean(wins),2) if wins else None,
                  loss=round(mean(losses),2) if losses else None,
                  payoff=round(mean(wins)/mean(losses),2) if wins and losses else None)
    # Compare earlier vs later dates. This is a candidate for manual review only.
    split = len(days)*2//3
    early, recent = mean(days[:split]),mean(days[split:])
    result.update(early=round(early,2),recent=round(recent,2))
    if min(early,recent)>0:
        result["verdict"]="前后两段都是等5分钟的模拟结果较好，建议人工复核。"
    elif max(early,recent)<0:
        result["verdict"]="前后两段都没有从等待中受益，暂不增加等待条件。"
    else:
        result["verdict"]="前后两段表现不一致，不改变提醒条件。"
    return result


def risk_pairs(saved, dates, load):
    seen = set()
    for row in saved["calls"]:
        if row["level"]!="risk" or not row["pair"]:
            continue
        if all(all(load(day,q["code"]) for day in dates) for q in row["pair"]):
            seen.add(row["sector"])
    return len(seen)


def measure(row, dates, load):
    """Equal-weight pair. A wait that fails confirmation stays in cash, not a missing quote."""
    at = parse_datetime(row["at"])
    if len(row["pair"]) != 2:
        return {}
    legs = []
    for q in row["pair"]:
        raw = load(dates[0],q["code"])
        if not raw:
            return {}
        prices = raw["values"]
        marks = {n:prices.get(clock_mark(at,n)) for n in (1,5,6,15,30)}
        leg = dict(name=q["name"], price=q["price"], moves={
            n:change(p,q["price"]) for n,p in marks.items() if positive(p)})
        legs.append(leg)
        if len(dates)==1 or row["level"]!="focus":
            continue
        # Skip potential price-limit fills, corporate actions, gaps and suspicious bars.
        last = prices["1500"]
        for d in dates[1:]:
            nxt = load(d,q["code"])
            if not nxt or abs(nxt["previous_close"]-last)>.005:
                return {}
            last = nxt["values"]["1500"]
        exit_prices = nxt["values"]
        def plausible(v, ref):
            return positive(v) and abs(change(v,ref))<9.5
        if ("ST" in q["name"].upper() or not plausible(marks[1],raw["previous_close"]) or
                not plausible(last,nxt["previous_close"])):
            return {}
        leg["net"] = change(last,marks[1])-COST
        leg["entry"] = marks[1]
        leg["exit"] = last
        if len(dates)==2 and plausible(exit_prices.get("0930"),nxt["previous_close"]):
            leg["open"] = change(exit_prices["0930"],marks[1])-COST
        if plausible(marks[6],raw["previous_close"]):
            leg["wait"] = change(last,marks[6])-COST
    result = dict(legs=legs)
    for n in (5,15,30):
        if all(n in l["moves"] for l in legs):
            result[n] = mean(l["moves"][n] for l in legs)
    for key in ("net","open"):
        if all(key in l for l in legs):
            result[key] = mean(l[key] for l in legs)
    if "net" in result and 5 in result and clock_mark(at,6):
        if any(l["moves"][5]<=0 for l in legs):
            result.update(wait=0.0, skipped=True)
        elif all("wait" in l for l in legs):
            result.update(wait=mean(l["wait"] for l in legs), skipped=False)
    return result


def fmt(v):
    return f"{v:+.2f}%"


def describe(row, result, n=30):
    mark = clock_mark(parse_datetime(row["at"]),n)
    values = "、".join(q["name"]+fmt(q["moves"][n]) for q in result["legs"])
    return f'{row["at"][11:16]} {row["sector"]} · {LABELS[row["level"]]}，到{mark[:2]}:{mark[2:]}，{values}。'


def intraday(calls, load, day):
    buckets = defaultdict(list)
    counts = defaultdict(int)
    for row in calls:
        res = measure(row,[day],load)
        if 30 not in res:
            buckets["missing"].append(row)
            continue
        moves = [q["moves"][30] for q in res["legs"]]
        side = 1 if row["level"]=="focus" else -1
        if min(side*v for v in moves)>0:
            kind = "right"
        elif max(side*v for v in moves)<0:
            kind = "wrong"
        else:
            kind = "mixed"
        buckets[kind].append(describe(row,res))
        counts[kind,row["level"]] += 1
        if row["level"]=="focus" and max(moves)<0:
            buckets["avoid"].append((row,res))
    result = {k:buckets[k] for k in ("right","wrong","mixed")}
    result["missing"] = len(buckets["missing"])
    result["breakdown"] = {k:"、".join(f"{label}{counts[k,level]}条"
        for level,label in LABELS.items() if counts[k,level]) for k in ("right","wrong")}
    failed = buckets["avoid"]
    result["faded"] = list(dict.fromkeys(r["sector"] for r,_ in failed))
    if failed:
        row, res = failed[0]
        result["avoid"] = f'{row["sector"]}：两只代表股在提醒后30分钟都回落。'
        if 5 in res:
            result["avoid"] += ("5分钟后两只没有一起走高。要求两只都走高，就不会跟进这次急拉。" if min(
                l["moves"][5] for l in res["legs"])<=0 else "即使多等5分钟，两只当时仍上涨，单靠等待也避不开。")
    return result


def repeated_mistakes(root, dates, result):
    # One observation per theme per day, including incomplete days as
    # examples only. Never use this reminder to suppress a live alert.
    path = book(root,dates[0]).parent/"patterns"
    today = dict(day=dates[0], faded=result["faded"])
    if read_json(path/(dates[0]+".json"))!=today:
        write_json(path/(dates[0]+".json"),today)
    memory = defaultdict(list)
    for day in dates[:5]:
        saved = read_json(path/(day+".json"))
        if saved.get("day")==day:
            for sector in saved.get("faded",[]):
                memory[sector].append(day)
    return [(sector,days) for sector,days in memory.items() if len(days)>=2]


def opening_checks(review):
    notes = []
    for p in review.get("pairs",[]):
        if not p.get("timely") or p.get("stance")!="留意跟涨":
            continue
        stocks = p["stocks"]
        if len(stocks)!=2 or not all(all(type(q.get("moves",{}).get(m)) in (int,float)
                for m in ("0930","1000","1500")) for q in stocks):
            continue
        moves = [q["moves"] for q in stocks]
        below = all(m["1000"]<m["0930"] for m in moves)
        held = all(m["1000"]>0 and m["1000"]>=m["0930"] for m in moves)
        close = ("都继续上涨" if all(m["1500"]>m["1000"] for m in moves) else
                 "都从10点的价格回落" if all(m["1500"]<m["1000"] for m in moves) else "未能一起走高")
        status = "都跌破开盘价，应回避" if below else "都上涨且守住开盘价" if held else "没有同时上涨并守住开盘价"
        names = "、".join(q["name"] for q in stocks)
        notes.append(dict(failed=below, text=f'{p["theme"]}：{names}10点{status}，到收盘{close}。'))
    return notes


def replay(root, review, now):
    day = review["date"]
    dates = sessions(root,day)
    if not dates or day>str(now.date()) or (day==str(now.date()) and now.hour<15):
        return None
    @lru_cache(None)
    def load(d,code):
        data = tape(root,d,code)
        return data if data and parse_datetime(data["collected_at"])<=now else {}

    today = snapshot(root,day,now)
    result = intraday(today["calls"],load,day)
    notes = opening_checks(review)
    result.update(date=day, plans=[n["text"] for n in notes], cost=COST, windows=[])
    folder = book(root,day).parent/"results"
    for n in WINDOWS:
        if n>=len(dates):
            continue
        start = dates[n]
        if not book(root,start).exists() and first_calls(root,start):
            snapshot(root,start,now)
        saved = read_json(book(root,start))
        if saved.get("day")!=start:
            continue
        rows = due_rows(saved, dates[n::-1], load)
        if not rows:
            continue
        coverage = read_json(root/"logs"/f"signal-review-{start}.json").get("coverage") or {}
        outcome = dict(start=start,end=day,window=n,rows=rows,
                       coverage_ok=coverage.get("stocks")==240 and coverage.get("boards")==240,
                       risk_pairs=risk_pairs(saved,dates[n::-1],load))
        path = folder/f"{start}-T{n}.json"
        existing = read_json(path)
        if existing:
            if existing.get("end")!=day:
                continue
            # Fill missing results on retry, never recalculate a settled outcome.
            by_key = {(r["sector"],r["time"]):r for r in existing["rows"] if "net" in r}
            outcome["rows"] = [by_key.get((r["sector"],r["time"]),r) for r in rows]
        if existing!=outcome:
            write_json(path,outcome)
        result["windows"].append(outcome)
    history = {}
    for path in folder.glob("*-T3.json"):
        record = read_json(path)
        if record.get("window")==3 and record.get("end","9999")<=day:
            history[record["start"]] = record
    score = scorecard(history)
    result["experiment"] = score
    repeats = repeated_mistakes(root,dates,result)
    if any(n["failed"] for n in notes):
        action = "先对照开盘价。两只代表股都跌破开盘价，即使比昨收高，也不要当成板块走强。"
    elif result.get("avoid"):
        action = "关注急拉后两只代表股能否一起守住提醒价；只剩一只走强，不把它当成板块行情。"
    elif result["wrong"]:
        action = "风险提醒后若两只代表股都收复提醒价，重新看板块表现，不沿用之前的弱势判断。"
    else:
        action = "先看两只代表股是否同步走强，再看板块里有没有更多股票跟涨。"
    if repeats:
        sector, days = max(repeats,key=lambda x:len(x[1]))
        action += f"{sector}近5个交易日有{len(days)}天出现提醒后两股一起回落。再遇急拉，先看5分钟后能否一起守住提醒价。"
    result["next"] = action
    return result


def attach_latest(root, now):
    """Upgrade the most recent published view from archives only, without re-running a session."""
    path = root/"data/signal-review.json"
    old = read_json(path)
    post = read_json(root/"data/postmarket.json")
    if not old.get("date") or old["date"]!=post.get("trade_date"):
        raise ValueError("收盘日期与复盘日期不符")
    result = replay(root,old,now)
    if not result or result==old.get("lessons"):
        return False
    if read_json(path)!=old:
        raise RuntimeError("复盘已更新，请重新核对日期")
    write_json(path,dict(old,lessons=result,reviewed_at=now.isoformat(timespec="seconds")))
    return True
