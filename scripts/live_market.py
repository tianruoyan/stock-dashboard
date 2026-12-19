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
from shortline import WaveBook, ALIASES, compare_plans, prioritize
from trader_review import scan_coverage
from import_monitor_signals import (ROOT, INVESTMENT_ROOT, DEFAULT_SIGNAL_LOG, DEFAULT_ALERT_PATH, TZ,
                                    market_mode, read_json, write_json)

CALENDAR = ROOT / "config/cn-market-calendar.json"
LIVE = ROOT / "live-market.json"

# A reference pair is not a breadth count and cannot confirm a board signal.
RELATED = {"通信设备": ("光模块/CPO","交换机/高速以太网"),
           "自动化设备": ("机器人/工业自动化",),
           "半导体": ("半导体设备平台","半导体零部件弹性","存储芯片","封装","硅片"),
           "医疗服务": ("创新药/CRO研发服务",), "化学制药": ("化学制药",),
           "电子化学品Ⅱ": ("CMP/靶材/材料耗材","光刻胶/光刻机催化")}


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
    for rank, q in enumerate(rows, 1):
        if not all(isinstance(q.get(k), (int, float)) for k in ("f124", "f3", "f104", "f105")):
            continue
        if not q.get("f14") or not re.fullmatch(r"BK\d+",str(q.get("f12"))) or not math.isfinite(q["f3"]):
            continue
        result.append(dict(name=q["f14"], code=q["f12"], pct=q["f3"], up=q["f104"], down=q["f105"],
                           rank=rank, order=order, source="东方财富",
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
        self.waves = WaveBook()
        self.last_cycle = None
        self.resume_at = None
        self.ranks = {}
        self.last_board = {}
        self.requested = {}
        self.pending = []
        self.last_audit = None
        self.coverage = None
        self.audit_stocks = self.audit_boards = False
        self.last_ticks = {}

    def board_moves(self, boards, now):
        cards = []
        for q in boards:
            at = stamp(q["at"]).timestamp()
            key = q["code"]
            track = self.ranks.setdefault(key, deque(maxlen=40))
            if track and at - track[-1][0] > 70:
                track.clear()
            if not track or at > track[-1][0]:
                track.append((at, q["pct"], q.get("rank"), q.get("order")))
            if track[-1][0] != at or not 0 <= now.timestamp()-at <= 60:
                continue
            def previous(lo, hi):
                return next((v for v in reversed(track) if lo <= at-v[0] <= hi), None)
            minute, short, long = previous(45,85), previous(160,205), previous(570,630)
            pct = q["pct"]
            jump = (minute and minute[2] and q.get("rank") and minute[3] == q.get("order")
                    and minute[2]-q["rank"] >= 5 and (pct-minute[1])*(1 if minute[3] else -1) >= .25)
            if short and abs(pct-short[1]) >= .45:
                base = short
                label = ("板块加速下跌" if pct < base[1] else "板块加速上涨")
                if base[1] <= 0 < pct:
                    label = "板块翻红"
                elif base[1] > 0 >= pct:
                    label = "板块翻绿"
            elif jump:
                base = minute
                label = ("涨幅榜" if minute[3] else "跌幅榜")+f"第{minute[2]}升至第{q['rank']}"
            elif long and short and abs(pct-long[1]) >= .8 and (pct-short[1])*(short[1]-long[1]) > 0:
                base = long
                label = "持续走强" if pct > long[1] else "持续走弱"
            else:
                continue
            down = pct < base[1]
            q.update(move=label, delta=round(pct-base[1],2), seconds=int(at-base[0]), risk=down)
            count = q["down"] if down else q["up"]
            peers = [v for v in q["peers"] if v["change_pct"]*(-1 if down else 1)>0
                     and 0 <= (now-stamp(v["quote_time"])).total_seconds() <= 60]
            if count < 2 or count*2 <= q["up"]+q["down"] or len(peers)<2:
                continue
            q["confirmed"] = True
            event = dict(sector=q["name"], type=("跌幅排名前移" if down else "涨幅排名前移") if base is minute else label,
                         risk=down, time=now.isoformat(timespec="seconds"), leaders=peers[:2],
                         delta=q["delta"], seconds=q["seconds"], as_of=q["at"], source=q.get("source","东方财富"),
                         count=q["up"]+q["down"],rising=q["up"],scope="board",
                         action="若领跌股继续走低，先别急着接。" if down else "若跟涨股回落、只剩一只冲高，先不追。")
            last = self.last_board.get(key)
            if last and last["type"] == event["type"] and (now-stamp(last["time"])).total_seconds()<300:
                event["time"] = last["time"]
            else:
                journal(now,event)
                self.last_board[key] = event
            cards.append(event)
        return cards

    def reference_pair(self, board, rows):
        codes = dict.fromkeys(s["symbol"] for theme in RELATED.get(board["name"],())
                              for s in self.groups.get(theme,()) if s["symbol"] in rows)
        # Preserve group order rather than picking only favorable moves.
        return [rows[k] for k in list(codes)[:2]]

    def scan(self, quotes, now):
        t = now.timestamp()
        while self.history and self.history[0][0] < t-630:
            self.history.popleft()
        if self.history and t-self.history[-1][0] > 60:
            self.history.clear()
            self.active.clear()
        cards = []
        for name, members in self.groups.items():
            group = [quotes[code] for code in dict.fromkeys(s["symbol"] for s in members) if code in quotes]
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
        # Keep all returned rows for comparison, even near zero. Never mutate a cached feed.
        unique = {}
        for block in ranks.values():
            for q in block:
                at = stamp(q.get("at"))
                if not at or not 0 <= (now-at).total_seconds() <= 60:
                    continue
                old = unique.get(q["code"])
                if old and (stamp(old["at"]), -old["rank"]) >= (at, -q["rank"]):
                    continue
                unique[q["code"]] = dict(q)
        boards = list(unique.values())
        for q in boards:
            q["peers"] = list(fresh((constituents or {}).get(q["code"], []), now).values())
        minute = now.hour*60 + now.minute
        active = 570 <= minute < 690 or 780 <= minute < 900
        cards = []
        if active:
            if self.last_cycle and (now-self.last_cycle).total_seconds()>60:
                self.waves = WaveBook()
                self.history.clear()
                self.active.clear()
                self.ranks.clear()
                self.last_board.clear()
                self.resume_at = now
            if rows and self.history and now.timestamp()-self.history[-1][0]>60:
                self.waves = WaveBook()
                self.resume_at = now
            self.last_cycle = now
            events = self.scan(rows, now)+self.board_moves(boards, now)
            for board in boards:
                if board.get("move") and not board.get("confirmed"):
                    board["related"] = self.reference_pair(board, rows)
            grouped = {}
            for event in events:
                key = ALIASES.get(event["sector"], event["sector"])
                if key not in grouped or event["risk"] and not grouped[key]["risk"]:
                    grouped[key] = event
            cards = [self.waves.observe(e,now) for e in grouped.values()]
            cards.extend(self.waves.idle(now,rows))
            cards = prioritize(compare_plans(cards,watch))
        self.pending = [q for q in boards if q["code"].startswith("BK")]
        if active and minute != self.last_audit:
            try:
                self.coverage = scan_coverage(ROOT, now, intraday=True)
            except OSError:
                self.coverage = None
        live = dict(timestamp=now.isoformat(timespec="seconds"), count=len(rows), watch=watch,
                    coverage=self.coverage if active else None,
                    as_of=max((q["quote_time"] for q in rows.values()), default=None),
                    resumed=self.resume_at.isoformat(timespec="seconds") if self.resume_at and
                        (now-self.resume_at).total_seconds()<180 else None,
                    boards=boards, cards=cards)
        write_json(LIVE, live)
        changes = list(self.waves.milestones(cards))
        if changes:
            path = ROOT/"logs"/f"shortline-{now.date()}.jsonl"
            path.parent.mkdir(exist_ok=True)
            with path.open("a", encoding="utf8") as out:
                for c in changes:
                    out.write(json.dumps(c,ensure_ascii=False)+"\n")
        if active and (minute != self.last_audit or
                       (bool(rows) and not self.audit_stocks) or (bool(boards) and not self.audit_boards)):
            if minute != self.last_audit:
                self.audit_stocks = self.audit_boards = False
            path = ROOT/"logs"/f"scan-{now.date()}.jsonl"
            path.parent.mkdir(exist_ok=True)
            with path.open("a") as out:
                out.write(json.dumps(dict(time=live["timestamp"], as_of=live["as_of"], stocks=len(rows),
                    boards=len(boards), moving=sum("move" in q for q in boards),
                    matched=sum(bool(q.get("confirmed")) for q in boards), cards=len(cards)))+"\n")
            self.last_audit = minute
            self.audit_stocks |= bool(rows)
            self.audit_boards |= bool(boards)
        if active and boards:
            seen = self.last_ticks
            changed = [q for q in boards if seen.get(q["code"]) != q["at"]]
            if changed:
                path = ROOT/"logs"/f"board-quotes-{now.date()}.jsonl"
                with path.open("a",encoding="utf8") as out:
                    out.write(json.dumps(dict(collected_at=live["timestamp"], boards=[
                        {k:v for k,v in q.items() if k in ("code","name","at","pct","source","up","down","rank","order")}
                        for q in changed]),ensure_ascii=False)+"\n")
                seen.update({q["code"]:q["at"] for q in changed})

    def requests(self, t, busy, slots):
        def age(q):
            return t-self.requested.get(q["code"], -10000)
        eligible = [q for q in self.pending if q["code"] not in busy and
                    age(q) >= (15 if "move" in q else 45)]
        eligible.sort(key=lambda q: ("move" not in q, -age(q), q["rank"]))
        for q in eligible[:slots]:
            self.requested[q["code"]] = t
            yield q["code"], int(not q["risk"]) if "move" in q else q["order"]


def industry_snapshot():
    from update_intraday_market import fetch_industries
    rows = sorted(fetch_industries(), key=lambda q:q["change_pct"], reverse=True)
    return [dict(name=q["name"], code=q["code"], pct=q["change_pct"], at=stamp(q["quote_time"]).isoformat(),
                 rank=min(i+1,len(rows)-i), order=int(i<len(rows)/2), group="行业", source="腾讯财经", up=0, down=0)
            for i,q in enumerate(rows) if stamp(q["quote_time"]) and math.isfinite(q["change_pct"])]


def main():
    cmd = [sys.executable, str(ROOT/"scripts/import_monitor_signals.py"), "--ensure-monitor"]
    now = datetime.now(TZ)
    mode = market_mode(CALENDAR, now)
    if mode == "closed":
        book = read_json(DEFAULT_ALERT_PATH)
        if book.get("source_status") == "monitor_session_closed" and str(book.get("timestamp"))[:10] == str(now.date()):
            return 0
    if mode == "inactive":
        return 0
    if mode == "closed":
        return subprocess.call(cmd)
    scanner = Scanner()
    tasks, ranks, constituents = {}, {}, {}
    last, next_check, next_rank, next_industry = None, 0, 0, 0
    importer = None
    with (ThreadPoolExecutor(max_workers=5) as pool, ThreadPoolExecutor(max_workers=4) as peers,
          ThreadPoolExecutor(max_workers=1) as publisher):
        while market_mode(CALENDAR, datetime.now(TZ)) == "active":
            # On macOS monotonic time can pause while the lid is shut.
            # Expire pending refresh deadlines on the first pass after wake.
            t = time.monotonic()
            resumed = scanner.last_cycle and (datetime.now(TZ)-scanner.last_cycle).total_seconds()>60
            modified = DEFAULT_SIGNAL_LOG.stat().st_mtime_ns if DEFAULT_SIGNAL_LOG.exists() else 0
            if importer and importer.done():
                try:
                    result = importer.result()
                    if not result.returncode and "等待发布" not in result.stdout and "已有接线" not in result.stdout:
                        last, next_check = scheduled, t+55
                    elif result.stderr:
                        print(result.stderr, file=sys.stderr)
                except Exception as exc:
                    print("signal import", exc, file=sys.stderr)
                importer = None
            if resumed:
                next_check = next_rank = next_industry = 0
                scanner.requested.clear()
            if not importer and (last != modified or t >= next_check):
                scheduled = modified
                importer = publisher.submit(subprocess.run, cmd, capture_output=True, text=True)
            for key, future in list(tasks.items()):
                if future.done():
                    del tasks[key]
                    try:
                        result = future.result()
                        if result:
                            (constituents if isinstance(key, str) else ranks)[key] = result
                    except Exception as exc:
                        print("board", key, exc, file=sys.stderr)
            if t >= next_industry and (0,0) not in tasks:
                tasks[0,0] = pool.submit(industry_snapshot)
                next_industry = t+35
            if t >= next_rank:
                for key in [(2,1),(2,0),(3,1),(3,0)]:
                    if key not in tasks:
                        tasks[key] = pool.submit(market_ranks, *key)
                next_rank = t+25
            try:
                scanner.update(datetime.now(TZ), ranks, constituents)
                busy = {key for key in tasks if isinstance(key, str)}
                for code, order in scanner.requests(t, busy, min(2,4-len(busy))):
                    tasks[code] = peers.submit(members, code, order)
            except Exception as exc:
                print("local scan", exc, file=sys.stderr)
            time.sleep(3)
    return 0


if __name__ == "__main__":
    sys.exit(main())
