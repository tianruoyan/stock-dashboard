"""Minute-close paths. Never substitute the closing price for the alert price."""
import json
import math
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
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
    if (block["date"] != key or quote[2] != code[2:] or not re.fullmatch(key+r"15\d{4}", quote[30])):
        raise ValueError("not today's close")
    points = {}
    for line in block["data"]:
        mark, price, *_ = line.split()
        value = float(price)
        if not math.isfinite(value) or value <= 0 or mark in points:
            raise ValueError("bad minute quote")
        points[mark] = value
    prev = float(quote[4])
    if not math.isfinite(prev) or prev <= 0 or "1500" not in points:
        raise ValueError("missing closing point")
    return prev, points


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


def collect(root, now, post):
    day = str(now.date())
    entries = list(first_events(root, now))
    codes = {stock_code(q.get("code")) for e in entries for q in e.get("leaders", [])[:2]}
    codes.discard("")
    index = post.get("index") or {}
    sectors = index.get("industry_top5") or []
    ranked = {q["code"]:q["name"] for q in sectors[:3]+(index.get("industry_bottom5") or [])[:3]
              if re.fullmatch(r"pt\d+", str(q.get("code") or ""))}
    codes.update(ranked)
    paths = {}
    def get(code):
        try:
            paths[code] = series(code, day)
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
    unchecked = [q["name"] for q in sectors if q.get("change_pct",0)>0 and not any(
        q["name"] in e["sector"] or e["sector"] in q["name"] for e in entries)]
    return dict(date=day, source="腾讯财经分时", timestamp=now.isoformat(timespec="seconds"),
                timeline=lines, industries=industries, signals=signals, events=len(entries), unchecked=unchecked,
                missing=len(codes.union(INDEX_CODES)-paths.keys()))


def refresh_review(root, now, post):
    if post.get("trade_date") != str(now.date()):
        return False
    path = root/"data/signal-review.json"
    old = read_json(path)
    if old.get("date") == str(now.date()):
        last = parse_datetime(old.get("timestamp"))
        if not old.get("missing") or (last and now-last < timedelta(minutes=10)):
            return False
    review = collect(root, now, post)
    if old.get("date") == review["date"] and old.get("missing",0) <= review["missing"]:
        return False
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
