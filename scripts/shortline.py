"""One live observation per theme; raw first-tick evidence remains immutable."""
from datetime import datetime

# Aliases are labels for identical themes, never a proxy for industry breadth.
ALIASES = {"CPO概念":"光模块/CPO", "机器人概念":"机器人/工业自动化",
           "CRO":"创新药/CRO研发服务", "先进封装":"封装",
           "半导体设备":"半导体设备平台", "光刻胶":"光刻胶/光刻机催化"}
BASKETS = {"传说游资票走势关联","老登风格切换","科技硬件链","长鑫存储IPO映射","8192超节点/昇腾算力"}


def compare_plans(cards, watch):
    """Qualify existing observations only. A plan alone cannot trigger a card."""
    items = [i for i in watch.get("items",[]) if i.get("plan")]
    plans = {s:item for item in items for s in item["plan"]["sectors"]}
    complete = bool(items) and set(watch.get("plan_themes",[]))=={i["theme"] for i in items}
    for c in cards:
        item = plans.get(c["sector"])
        if not item:
            if complete and c["level"]=="focus":
                c["outside"] = True
            continue
        check = dict(item.get("plan_check") or {})
        state = check.get("state")
        if state=="failed":
            c.update(level="risk",risk=True,phase="核心股跌破开盘价")
        elif state=="weak" and c["level"]=="focus":
            c.update(level="watch",phase="部分个股走强")
        elif state=="match" and c["level"]=="focus":
            core = check["core"]
            if (item["plan"]["stance"]=="留意跟涨" and c["phase"]=="上涨加速"
                    and c["count"]>=3 and 4*c["rising"]>=3*c["count"]
                    and all(q["price"]>q["open"] for q in core)):
                check["label"]="超预期"
            elif item["plan"]["stance"]=="先防低开":
                check["label"]="强于预期"
            c["aligned"] = True
        elif state=="match" and c["level"]!="focus":
            check["label"]="核心股守住开盘价"
        c.update(plan_theme=item["theme"],plan_check=check,plan_time=item["plan"]["ready_at"])
    return cards


class WaveBook:
    def __init__(self):
        self.states = {}

    def observe(self, event, now):
        sector = ALIASES.get(event["sector"],event["sector"])
        ts = now.timestamp()
        current = now.isoformat(timespec="seconds")
        state = self.states.get(sector)
        leaders = event["leaders"]
        count, rising = event.get("count",0),event.get("rising",0)
        broad = count>=2 and rising*2>count
        pct = [q["change_pct"] for q in leaders]
        both = min(pct)>0 and all(q.get("delta",1)>0 for q in leaders)
        impulse = (broad and both and not event["risk"] and event["type"]!="持续走强"
                   and all(q.get("delta",1)>=.35 for q in leaders))
        # Small rebounds by isolated stocks cannot keep an old rally alive.
        renewed = state and impulse and ts-state.get("push",state["began"]) >= 300
        if not state or ts-state["last"] >= 300 or renewed:
            state = self.states[sector] = dict(start=current,began=ts,first={},high={},late=False)
        if broad and both and not event["risk"]:
            state["push"] = ts
        state["last"] = ts
        elapsed = int(ts-state["began"])
        for q in leaders:
            k = q["code"]
            state["first"].setdefault(k,q["change_pct"])
            state["high"][k] = max(state["high"].get(k,q["change_pct"]),q["change_pct"])
        extension = min(q["change_pct"]-state["first"][q["code"]] for q in leaders)
        retreat = min(state["high"][q["code"]]-q["change_pct"] for q in leaders)
        if elapsed>=600 or extension>=3 or max(pct)>=7:
            state["late"] = True
        if event["risk"]:
            # A dip above the open and above yesterday's close isn't a breakdown.
            weak = all(q["change_pct"]<0 or
                       (q.get("open") and q["price"]<q["open"]) for q in leaders)
            phase = "走弱" if weak else "冲高回落"
            level = "risk" if weak else "pullback"
        elif retreat>=.65:
            phase,level = "冲高回落","pullback"
        elif not broad or not both or sector in BASKETS:
            phase,level = ("低位反弹" if max(pct)<=0 else "部分个股走强"),"watch"
        elif state["late"]:
            phase,level = "涨势已延续，留意回落","late"
        elif event["type"] in ("短线急拉","板块加速上涨") and elapsed>=30:
            state["accelerated"]=True
            phase,level = "上涨加速","focus"
        elif elapsed>=180 or event["type"]=="持续走强" or state.get("accelerated"):
            phase,level = "持续走强","focus"
        else:
            phase,level = "集体走强","focus"
        if level=="focus" and "focus" not in state:
            state["focus"]=current
        card = dict(event,sector=sector,phase=phase,level=level,started=state["start"],
                    updated=current,focus_at=state.get("focus"),time=state["start"])
        state["card"]=card
        return card

    def milestones(self, cards):
        """Only the first published observation of each phase within one wave."""
        for c in cards:
            if c["level"] == "pause":
                continue
            seen = self.states[c["sector"]].setdefault("reported",set())
            key = (c["level"],c["phase"],c.get("plan_check",{}).get("label"))
            if key not in seen:
                seen.add(key)
                yield {k:c[k] for k in ("sector","started","updated","phase","level","leaders",
                                         "plan_theme","plan_time","plan_check","outside") if k in c}

    def idle(self, now, quotes):
        # Keep the same card during a brief pause, but remove the acceleration
        # claim. Only refresh with a new, complete pair of live primary quotes.
        for state in self.states.values():
            if not 0 < now.timestamp()-state["last"] <= 90:
                continue
            old = state["card"]
            rows = [quotes.get(q["code"][-6:]) for q in old["leaders"]]
            if not all(rows) or any(v["code"]!=q["code"] for v,q in zip(rows,old["leaders"])):
                continue
            retreat = all(q["change_pct"] <= state["high"][q["code"]]-.65 for q in rows)
            level = "pullback" if retreat else "pause"
            yield dict(sector=old["sector"], started=old["started"],time=old["started"],
                       updated=now.isoformat(timespec="seconds"),leaders=rows,level=level,
                       phase="冲高回落" if retreat else "等下一步走势",risk=retreat)


def prioritize(cards):
    # Reserve the first slots for fresh, broad participation and genuine downside.
    priority = {"risk":0,"focus":1,"late":2,"pullback":3,"watch":4,"pause":5}
    def key(c):
        return (priority[c["level"]], c["sector"] in BASKETS, not c.get("aligned"),
                -datetime.fromisoformat(c.get("focus_at") or c["started"]).timestamp(),
                -min(abs(q.get("delta",0)) for q in c["leaders"]))
    seen, result = set(), []
    for c in sorted(cards,key=key):
        pair = tuple(sorted(q["code"][-6:] for q in c["leaders"]))
        if pair in seen:
            continue
        seen.add(pair)
        result.append(c)
    return result
