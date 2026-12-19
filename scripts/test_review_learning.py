import json
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import review_learning as learn
from import_monitor_signals import TZ, write_json


class FeedbackTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.day = "2026-12-18"
        self.at = datetime(2026,12,18,10,1,15,tzinfo=TZ)
        self.after = self.at.replace(hour=16)
        write_json(self.root/"config/cn-market-calendar.json",dict(market="CN",verification_state="verified",
            valid_from="2026-01-01",valid_to="2026-12-31",holidays=["2026-12-21"]))
        self.pair = [dict(code=c,name=n,price=100,source="test",quote_time=self.at.isoformat())
                     for c,n in [("sh600001","甲"),("sz000001","乙")]]
        self.call = dict(sector="板块",started=self.at.isoformat(),updated=self.at.isoformat(),
                         level="focus",leaders=self.pair)
        self.file = self.root/"logs"/f"shortline-{self.day}.jsonl"
        self.file.parent.mkdir()
        self.file.write_text(json.dumps(self.call)+"\n")

    def prices(self, day, prev, values):
        for q in self.pair:
            write_json(self.root/"logs/minutes"/day/(q["code"]+".json"),
                dict(code=q["code"],date=day,source="腾讯财经分时",collected_at=day+"T16:00:00+08:00",
                     previous_close=prev,values=values))

    def test_session_gaps_and_timing(self):
        self.assertEqual(learn.sessions(self.root,"2026-12-22")[1],self.day)
        self.assertFalse(learn.sessions(self.root,"2027-01-05"))
        self.assertEqual(learn.clock_mark(self.at.replace(hour=11,minute=11),30),"1311")
        self.assertIsNone(learn.clock_mark(self.at.replace(hour=14,minute=55),6))
        self.assertIsNone(learn.replay(self.root,dict(date=self.day),self.at))

    def test_original_quote_is_immutable_and_repeated_phases_count_once(self):
        another = dict(self.call,updated=(self.at+timedelta(seconds=10)).isoformat(),phase="上涨加速")
        self.file.write_text(json.dumps(another)+"\n"+json.dumps(self.call)+"\n")
        original = learn.snapshot(self.root,self.day,self.after)
        self.assertEqual([c["at"] for c in original["calls"]],[self.at.isoformat()])
        self.file.write_text("")
        self.assertEqual(original,learn.snapshot(self.root,self.day,self.after))
        self.assertEqual(learn.pair(dict(self.call, level="risk", plan_check=dict(state="failed",core=[]))),[])
        self.pair[0]["quote_time"] = (self.at-timedelta(seconds=45)).isoformat()
        self.assertEqual(learn.pair(self.call),[])

    def test_wait_is_cash_only_on_known_failure_and_t1_never_uses_t0(self):
        self.prices(self.day,100,{"1002":101,"1006":99,"1007":100,"1031":96,"1500":98})
        info = learn.replay(self.root,dict(date=self.day),self.after)
        self.assertEqual(len(info["wrong"]),1)
        self.assertEqual(info["windows"],[])
        later = "2026-12-22"
        self.assertEqual(len(learn.required_codes(self.root,later)),2)
        def next_view():
            return learn.replay(self.root,dict(date=later),self.after.replace(day=22))["windows"][0]["rows"][0]
        self.assertNotIn("net",next_view())
        self.prices(later,95,{"0930":99,"1500":103})
        self.assertNotIn("net",next_view()) # broken prior-close chain
        self.prices(later,98,{"0930":99,"1500":103})
        row = next_view()
        self.assertLess(row["open"],0)
        self.assertAlmostEqual(row["net"],round(100*(103/101-1)-learn.COST,4))
        self.assertEqual(row["wait"],0)
        self.prices(later,98,{"0930":99,"1500":105})
        self.assertEqual(row,next_view())

    def test_historical_incomplete_or_insufficient_samples_never_select_a_rule(self):
        row = dict(historical=False,net=-1,wait=0)
        batches = {str(n).zfill(2):dict(rows=[row]*3,risk_pairs=1,coverage_ok=True) for n in range(20)}
        last = batches["19"]
        for invalid in [dict(rows=[dict(row,historical=True)]),dict(coverage_ok=False),
                        dict(rows=[dict(net=1,historical=False)])]:
            score=learn.scorecard({**batches,"19":dict(last,**invalid)})
            self.assertEqual(score["days"],19)
            self.assertNotIn("profit_rate",score)
        self.assertIn("人工复核",learn.scorecard(batches)["verdict"])
        for key in sorted(batches)[-7:]:
            batches[key]["rows"]=[dict(row,net=1)]*3
        self.assertIn("不一致",learn.scorecard(batches)["verdict"])

    def test_direction_and_repeat_memory_are_date_scoped(self):
        p = dict(theme="算力",stance="留意跟涨",timely=True,
                 stocks=[dict(name=name,moves={"0930":3,"1000":1,"1500":-1}) for name in ("甲","乙")])
        notes = learn.opening_checks(dict(pairs=[p,dict(p,timely=False)]))
        self.assertEqual(len(notes),1)
        self.assertTrue(notes[0]["failed"])
        result = dict(faded=["板块"])
        days = learn.sessions(self.root,self.day)
        self.assertFalse(learn.repeated_mistakes(self.root,days,result))
        self.assertFalse(learn.repeated_mistakes(self.root,days,result))
        self.assertEqual(learn.repeated_mistakes(self.root,learn.sessions(self.root,"2026-12-22"),result)[0][0],"板块")
        self.assertFalse(learn.repeated_mistakes(self.root,days,result))

    def test_window_days_and_missing_wait_are_not_cash(self):
        self.prices(self.day,100,{"1002":101,"1031":96,"1500":100})
        learn.replay(self.root,dict(date=self.day),self.after)
        for d in (22,23,24,25,28,29,30,31):
            self.prices(f"2026-12-{d}",100,{"0930":99,"1500":100})
            result=learn.replay(self.root,dict(date=f"2026-12-{d}"),self.after.replace(day=d))
            self.assertEqual([w["window"] for w in result["windows"]],{22:[1],24:[3],28:[5]}.get(d,[]))
            for window in result["windows"]:
                self.assertIn("net",window["rows"][0])
                self.assertNotIn("wait",window["rows"][0])
            self.assertEqual(result["experiment"]["samples"],0)

    @patch("opening_brief.opening_rows",return_value=[])
    @patch("opening_brief.headlines",return_value=[])
    @patch("opening_brief.previous_session",return_value="2026-12-18")
    @patch("opening_brief.datetime", wraps=datetime)
    def test_yesterday_review_changes_only_next_morning_note(self,clock,*mocks):
        from opening_brief import refresh_brief
        now = self.at.replace(day=22,hour=9)
        clock.now.return_value=now
        pre = dict(trade_date="2026-12-22")
        report = dict(date=self.day,lessons=dict(date=self.day,next="观察两股能否同步"))
        write_json(self.root/"data/signal-review.json",report)
        self.assertTrue(refresh_brief(self.root,now,pre))
        self.assertEqual(pre["opening_brief"]["lesson"],"观察两股能否同步")
        self.assertEqual(pre["opening_brief"]["plans"],[])
        report["date"]="2026-12-17"
        write_json(self.root/"data/signal-review.json",report)
        self.assertTrue(refresh_brief(self.root,now,pre))
        self.assertNotIn("lesson",pre["opening_brief"])
