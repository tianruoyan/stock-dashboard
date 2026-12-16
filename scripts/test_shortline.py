import io
import json
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from live_market import TZ, Scanner, market_ranks
from shortline import WaveBook, prioritize
from trader_review import wave_summary

NOW = datetime(2026,12,16,11,0,tzinfo=TZ)


def event(pct=2, count=5, rising=4, risk=False, kind="多股启动"):
    return dict(sector="光模块/CPO", type=kind, risk=risk, count=count, rising=rising,
                leaders=[dict(code=k, change_pct=pct, price=100+pct, open=100,
                              delta=-.8 if risk else .8) for k in ("sz000001","sz000002")])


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
