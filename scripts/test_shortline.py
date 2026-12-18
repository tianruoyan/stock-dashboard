import io
import json
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from live_market import TZ, Scanner, market_ranks
from shortline import WaveBook, prioritize, compare_plans
from build_opportunity_watch import build_report, assess_item
from trader_review import wave_summary

NOW = datetime(2026,12,16,11,0,tzinfo=TZ)


def event(pct=2, count=5, rising=4, risk=False, kind="多股启动"):
    return dict(sector="光模块/CPO", type=kind, risk=risk, count=count, rising=rising,
                leaders=[dict(code=k, change_pct=pct, price=100+pct, open=100,
                              delta=-.8 if risk else .8) for k in ("sz000001","sz000002")])


class PlanTests(unittest.TestCase):
    def setUp(self):
        early = NOW.replace(hour=9,minute=12).isoformat()
        idea = dict(theme="CPO/光模块",why="盘前消息",stance="留意跟涨",
                    watch="看新易盛和中际旭创",stop="两只都跌破开盘价")
        self.pre = dict(trade_date=str(NOW.date()),timestamp=early,
                        opening_brief=dict(ready_at=early,plans=[idea]))
        self.quotes = [dict(name=n,code=f"sz00000{i}",quote_time=NOW.isoformat(),
                            price=101,open=100,change_pct=1,source="测试")
                       for i,n in enumerate(["新易盛","中际旭创","天孚通信","光迅科技"])]

    def replay(self, sector="光模块/CPO", phase="集体走强"):
        watch = build_report(self.pre,{},{},{"stocks":self.quotes},NOW)
        card = dict(event(),sector=sector,phase=phase,level="focus",started=NOW.isoformat())
        return compare_plans([card],watch)[0]

    def test_match_and_acceleration_only_when_broad(self):
        self.assertEqual(self.replay()["plan_check"]["label"],"符合预期")
        self.assertEqual(self.replay(phase="上涨加速")["plan_check"]["label"],"超预期")
        self.assertTrue(self.replay("液冷")["outside"])
        self.pre["opening_brief"]["historical"]=True
        self.assertNotIn("outside",self.replay("液冷"))
        self.assertNotIn("plan_check",self.replay())

    def test_fixed_pair_veto_even_if_other_stocks_rise(self):
        self.quotes[0].update(price=99,change_pct=-1)
        self.assertEqual(self.replay()["plan_check"]["label"],"不及预期")
        self.assertEqual(self.replay()["level"],"watch")
        self.quotes[1].update(price=99,change_pct=-1)
        self.assertEqual(self.replay()["plan_check"]["label"],"预期失效")
        self.assertEqual(self.replay()["level"],"risk")
        self.pre["opening_brief"]["plans"][0]["stance"]="先防低开"
        self.assertEqual(self.replay()["plan_check"]["label"],"核心股走弱")

    def test_no_boost_on_missing_stale_or_no_followers(self):
        self.quotes=self.quotes[:2]
        self.assertNotIn("aligned",self.replay())
        self.quotes[0]["quote_time"]=(NOW-timedelta(seconds=31)).isoformat()
        self.assertNotIn("core",self.replay()["plan_check"])
        self.assertNotIn("aligned",self.replay())

    def test_risk_slot_beats_alignment_and_rechecks(self):
        aligned=self.replay()
        newer=dict(self.replay("液冷"),leaders=[dict(code="000004"),dict(code="000005")],
                   started=(NOW+timedelta(seconds=1)).isoformat())
        self.assertEqual(prioritize([newer,aligned])[0],aligned)
        self.assertEqual(prioritize([aligned,dict(newer,level="risk")])[0]["level"],"risk")
        item=build_report(self.pre,{},{},{"stocks":self.quotes},NOW)["items"][0]
        self.assertEqual(assess_item(item,{},NOW)["plan_check"]["state"],"pending")


class WaveTests(unittest.TestCase):
    def setUp(self):
        self.book = WaveBook()

    def step(self, seconds, **args):
        return self.book.observe(event(**args),NOW+timedelta(seconds=seconds))

    def test_one_wave_changes_until_late(self):
        cards = [self.step(0),self.step(55,kind="短线急拉"),self.step(190),
                 self.step(210),self.step(420),self.step(601)]
        self.assertEqual(len({c["started"] for c in cards}),1)
        self.assertEqual([c["phase"] for c in cards[:3]],["集体走强","上涨加速","持续走强"])
        self.assertEqual(cards[-1]["level"],"late")
        self.assertEqual(len(list(self.book.milestones(cards))),4)
        self.assertNotEqual(self.step(901)["started"],cards[0]["started"])

    def test_rebound_is_not_broad_strength(self):
        self.assertEqual(self.step(0,pct=-1,rising=0)["level"],"watch")
        self.assertEqual(self.step(20,rising=2)["level"],"watch")
        self.assertEqual(self.step(40,pct=8)["level"],"late")

    def test_pause_requires_pair_and_expires(self):
        first = self.step(0)
        rows = {q["code"][-6:]:q for q in first["leaders"]}
        def idle(s):
            return list(self.book.idle(NOW+timedelta(seconds=s),rows))
        self.assertEqual(idle(10)[0]["level"],"pause")
        self.assertFalse(idle(91))
        rows.popitem()
        self.assertFalse(idle(11))

    def test_weakness_and_dedup(self):
        focus = self.step(0)
        self.assertEqual(self.step(3,risk=True)["level"],"pullback")
        risk = self.step(6,pct=-1,risk=True)
        self.assertEqual(risk["level"],"risk")
        self.assertEqual(prioritize([focus,risk]),[risk])
        self.assertEqual(self.step(9,pct=1)["level"],"pullback")

    def test_daily_count_excludes_repeats_and_future(self):
        rows = [self.step(0),self.step(40),self.step(65,pct=-1,risk=True)]
        with TemporaryDirectory() as d:
            root = Path(d)
            self.assertIsNone(wave_summary(root,NOW))
            (root/"logs").mkdir()
            (root/"logs"/"shortline-2026-12-16.jsonl").write_text("\n".join(map(json.dumps,rows)))
            self.assertEqual(wave_summary(root,NOW),dict(total=1,focus=1,risk=0))
            self.assertEqual(wave_summary(root,NOW+timedelta(minutes=2)),dict(total=1,focus=1,risk=1))

    def test_original_industry_rank_after_invalid_row(self):
        row = dict(f124=NOW.timestamp(), f3=1, f104=4, f105=1, f14="行业", f12="BK1234")
        with patch("live_market.urlopen",return_value=io.StringIO(json.dumps({"data":{"diff":[{},row]}}))):
            self.assertEqual(market_ranks(2,1)[0]["rank"],2)

    def test_related_quotes_are_not_constituent_confirmation(self):
        scanner = Scanner()
        scanner.groups = {"通信设备":[], "光模块/CPO":[{"symbol":"1"},{"symbol":"2"}]}
        board = {"name":"通信设备","up":0,"down":0,"peers":[]}
        pair = scanner.reference_pair(board,{"1":{"change_pct":1},"2":{"change_pct":-1}})
        self.assertEqual([q["change_pct"] for q in pair],[1,-1])
        self.assertFalse(board["peers"])
        self.assertNotIn("confirmed",board)
