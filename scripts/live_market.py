"""Local-only fast path. Formal signals still go through the locked V1 importer."""
import json
import math
import re
import subprocess
import sys
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from urllib.request import Request, urlopen

from build_opportunity_watch import assess_item, stamp
from import_monitor_signals import (ROOT, INVESTMENT_ROOT, DEFAULT_SIGNAL_LOG, TZ,
                                    market_mode, read_json, write_json)

CALENDAR = ROOT / "config/cn-market-calendar.json"
LIVE = ROOT / "live-market.json"


def fresh(rows, now, ttl=60):
    result = {}
    for q in rows:
        at = stamp(q.get("quote_time"))
        if (at and 0 <= (now-at).total_seconds() <= ttl and q.get("source") and q.get("name")
                and re.fullmatch(r"(?:(?:sh|sz|bj))?\d{6}", str(q.get("code") or ""))
                and all(type(q.get(k)) in (float,int) and math.isfinite(q[k]) for k in ("change_pct","price"))
                and q["price"] > 0):
            code = str(q["code"])[-6:]
            if code not in result or at > stamp(result[code]["quote_time"]):
                result[code] = dict(q, quote_time=at.isoformat())
    return result


def movement(rows, history, now):
    # Compare the same stocks, not two averages with different members.
    def prior(seconds):
        return next((m for t, m in reversed(history) if seconds <= now-t <= seconds+25), {})
    short, long = prior(180), prior(600)
    sample = [q for q in rows if q["code"] in short]
    if len(sample) < 2 or len(sample)*2 < len(rows):
        return
    pct = {q["code"]: q["change_pct"] for q in sample}
    step = {k: v-short[k] for k, v in pct.items()}
    up = sum(v >= .35 for v in step.values())
    down = sum(v <= -.35 for v in step.values())
    rising = sum(v > 0 for v in pct.values())
    risk = down >= 2 and down*2 > len(pct)
    mean = sum(step.values()) / len(step)
    if risk and mean <= -.55:
        label = "冲高回落" if sum(short[k] > 0 for k in pct)*2 > len(pct) else "集体下挫"
    elif up >= 2 and up*2 > len(pct) and mean >= .55:
        label = ("弱转强" if sum(short[k] <= 0 < v for k, v in pct.items()) >= 2
                 else "短线急拉" if mean >= 1 else "多股启动")
    elif (rising >= 2 and rising*2 > len(pct) and
          sum(k in long and v > 0 and v-long[k] >= .8 and short[k] > long[k] and
              step[k] > 0 for k, v in pct.items()) >= max(2, len(pct)//2+1)):
        label = "持续走强"
        risk = False
    else:
        return
    ranked = sorted(sample, key=lambda q: step[q["code"]], reverse=not risk)
    if label == "持续走强":
        ranked = [q for q in ranked if q["code"] in long and q["change_pct"] > 0
                  and q["change_pct"]-long[q["code"]] >= .8 and step[q["code"]] > 0]
    leaders = [dict(q, delta=round(step[q["code"]], 2)) for q in ranked[:2]]
    first, second = (q["name"] for q in leaders)
    action = (f"先看{first}能否止跌；若{second}继续走低，别急着接。"
              if risk else f"看{first}能否稳住、{second}能否跟上；若两只都回吐刚才涨幅，就不追。")
    return dict(type=label, risk=risk, leaders=leaders, count=len(pct), rising=rising, action=action)


def members(code, order):
    if not re.fullmatch(r"BK\d+", code):
        return []
    url = ("https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=10&po="
           f"{order}&np=1&fltt=2&fid=f3&fs=b:{code}&fields=f2,f3,f12,f14,f124")
    with urlopen(Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=3) as response:
        rows = json.load(response)["data"]["diff"]
    return [dict(name=row["f14"], code=row["f12"], change_pct=row["f3"], price=row["f2"],
                 quote_time=datetime.fromtimestamp(row["f124"], TZ).isoformat(), source="东方财富")
            for row in rows if isinstance(row.get("f124"), int) and isinstance(row.get("f2"), (float,int))
            and isinstance(row.get("f3"), (float,int)) and row["f3"]*(1 if order else -1) > 0][:3]


def market_ranks(kind, order):
    url = ("https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=20&po="
           f"{order}&np=1&fltt=2&fid=f3&fs=m:90+t:{kind}&fields=f2,f3,f6,f12,f14,f104,f105,f124,f128,f136,f140")
    with urlopen(Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=4) as response:
        rows = json.load(response)["data"]["diff"]
    result = []
    for q in rows:
        if not all(isinstance(q.get(k), (int, float)) for k in ("f124", "f3", "f104", "f105")):
            continue
        if not q.get("f14") or abs(q["f3"]) < .5 or (q["f3"] > 0) != bool(order):
            continue
        result.append(dict(name=q["f14"], code=q["f12"], pct=q["f3"], up=q["f104"], down=q["f105"],
                           at=datetime.fromtimestamp(q["f124"], TZ).isoformat(),
                           leader=q.get("f128") if isinstance(q.get("f136"), (int,float)) and order else None,
                           change=q.get("f136") if order else None,
                           group="行业" if kind == 2 else "概念"))
    return result


def journal(now, event):
    path = ROOT / "logs" / f"movements-{now.date()}.jsonl"
    path.parent.mkdir(exist_ok=True)
    with path.open("a", encoding="utf8") as out:
        out.write(json.dumps(event, ensure_ascii=False)+"\n")


class Scanner:
    def __init__(self):
        config = read_json(INVESTMENT_ROOT / "configs/watchlists.json")
        self.groups = dict(config.get("small_deng", {}))
        self.groups.update({k: v["stocks"] for k,v in config.get("old_deng", {}).items()})
        self.history = deque()
        self.active = {}
        self.ranks = {}
        self.last_board = {}

    def board_moves(self, boards, now):
        cards = []
        for q in boards:
            at = stamp(q["at"]).timestamp()
            key = q["code"]
            track = self.ranks.setdefault(key, deque(maxlen=20))
            if not track or at > track[-1][0]:
                track.append((at,q["pct"]))
            if track[-1][0] != at or any(b[0]-a[0]>70 for a,b in zip(track,list(track)[1:]) if b[0]>=at-205):
                continue
            prev = next((p for t,p in reversed(track) if 160 <= at-t <= 205), None)
            if prev is None or abs(q["pct"]-prev)<.45 or (now.timestamp()-at)>60:
                continue
            down = q["pct"] < prev
            count = q["down"] if down else q["up"]
            peers = [v for v in q["peers"] if (v["change_pct"] < 0) == down
                     and 0 <= (now-stamp(v["quote_time"])).total_seconds() <= 60]
            if count < 2 or count*2 <= q["up"]+q["down"] or len(peers)<2:
                continue
            event = dict(sector=q["name"], type="板块加速下跌" if down else "板块加速上涨", risk=down,
                         time=now.isoformat(timespec="seconds"), leaders=peers[:2],
                         delta=round(q["pct"]-prev,2), as_of=q["at"],
                         action="若领跌股继续走低，先别急着接。" if down else "若跟涨股回落、只剩一只冲高，先不追。")
            last = self.last_board.get(key)
            if last and last["type"] == event["type"] and (now-stamp(last["time"])).total_seconds()<300:
                event["time"] = last["time"]
            else:
                journal(now,event)
                self.last_board[key] = event
            cards.append(event)
        return cards

    def scan(self, quotes, now):
        t = now.timestamp()
        while self.history and self.history[0][0] < t-630:
            self.history.popleft()
        if self.history and t-self.history[-1][0] > 60:
            self.history.clear()
            self.active.clear()
        cards = []
        for name, members in self.groups.items():
            group = [quotes[s["symbol"]] for s in members if s["symbol"] in quotes]
            event = movement(group, self.history, t)
            if not event:
                self.active.pop(name, None)
                continue
            last = self.active.get(name)
            if not last or last["type"] != event["type"]:
                event.update(time=now.isoformat(timespec="seconds"), sector=name)
                journal(now, event)
                self.active[name] = event
            cards.append(dict(event, time=self.active[name]["time"], sector=name))
        if quotes:
            self.history.append((t, {q["code"]: q["change_pct"] for q in quotes.values()}))
        return sorted(cards, key=lambda e: e["time"], reverse=True)

    def update(self, now, ranks, constituents=None):
        ticks = read_json(INVESTMENT_ROOT / "monitor.quotes.json").get("stocks", [])
        rows = fresh(ticks, now, 30)
        watch = read_json(ROOT / "data/opportunity-watch.json")
        if watch.get("current_signal_date") == str(now.date()):
            all_rows = fresh(ticks+read_json(ROOT / "data/watchlist-quotes.json").get("stocks", []), now)
            watch["items"] = [assess_item(item, {"stocks":list(all_rows.values())}, now)
                              for item in watch.get("items", [])]
            watch["timestamp"] = now.isoformat(timespec="seconds")
        else:
            watch = {}
        boards = [q for block in ranks.values() for q in block[:2]
                  if 0 <= (now-stamp(q["at"])).total_seconds() <= 120]
        for q in boards:
            q["peers"] = list(fresh((constituents or {}).get(q["code"], []), now, 120).values())
        minute = now.hour*60 + now.minute
        active = 570 <= minute < 690 or 780 <= minute < 900
        live = dict(timestamp=now.isoformat(timespec="seconds"), count=len(rows), watch=watch,
                    as_of=max((q["quote_time"] for q in rows.values()), default=None),
                    boards=boards, cards=(self.scan(rows, now)+self.board_moves(boards, now)) if active else [])
        write_json(LIVE, live)


def main():
    cmd = [sys.executable, str(ROOT/"scripts/import_monitor_signals.py"), "--ensure-monitor"]
    if market_mode(CALENDAR, datetime.now(TZ)) != "active":
        return subprocess.call(cmd)
    scanner = Scanner()
    tasks, ranks, constituents = {}, {}, {}
    last, next_check, next_rank = None, 0, 0
    with ThreadPoolExecutor(max_workers=4) as pool:
        while market_mode(CALENDAR, datetime.now(TZ)) == "active":
            t = time.monotonic()
            modified = DEFAULT_SIGNAL_LOG.stat().st_mtime_ns if DEFAULT_SIGNAL_LOG.exists() else 0
            if last != modified or t >= next_check:
                result = subprocess.run(cmd, capture_output=True, text=True)
                if not result.returncode and "等待发布" not in result.stdout and "已有接线" not in result.stdout:
                    last, next_check = modified, t+55
                elif result.stderr:
                    print(result.stderr, file=sys.stderr)
            for key, future in list(tasks.items()):
                if future.done():
                    del tasks[key]
                    try:
                        if isinstance(key, str):
                            constituents[key] = future.result()
                        else:
                            ranks[key] = future.result()
                            if ranks[key]:
                                code = ranks[key][0]["code"]
                                if code not in tasks:
                                    tasks[code] = pool.submit(members, code, key[1])
                    except Exception as exc:
                        print("board", key, exc, file=sys.stderr)
            if t >= next_rank:
                for key in [(2,1),(2,0),(3,1),(3,0)]:
                    if key not in tasks:
                        tasks[key] = pool.submit(market_ranks, *key)
                next_rank = t+25
            try:
                scanner.update(datetime.now(TZ), ranks, constituents)
            except Exception as exc:
                print("local scan", exc, file=sys.stderr)
            time.sleep(3)
    return 0


if __name__ == "__main__":
    sys.exit(main())
