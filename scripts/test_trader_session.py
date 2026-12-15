import unittest
from datetime import datetime, timedelta
from unittest.mock import patch
from pathlib import Path

from live_market import Scanner, TZ, movement, fresh
from opening_brief import opening_rows, select_news, plans, refresh_brief
from stage_fallback import next_open
from trader_review import follow, first_events
from build_topics import CORE, representatives_current
from build_opportunity_watch import assess_item, build_report

NOW = datetime(2026,12,15,10,30,tzinfo=TZ)


def quotes(*pct):
    return [dict(code=f"sz00000{i}",name=f"代表{i}",price=10+x/10,open=10,
                 source="test",quote_time=NOW.isoformat(),change_pct=x) for i,x in enumerate(pct)]


class SessionTests(unittest.TestCase):
    def test_expired_and_missing(self):
        rows = quotes(1,2)
        rows[0]["price"] = None
        self.assertEqual(len(fresh(rows,NOW)),1)
        self.assertFalse(fresh(rows,NOW+timedelta(seconds=61)))
        self.assertFalse(fresh(rows,NOW-timedelta(seconds=1)))

    def test_watch_card_includes_prices_and_exit(self):
        item = {"watch_stocks":["代表0","代表1"]}
        row = assess_item(item,{"stocks":quotes(2,1)},NOW)
        self.assertEqual(len(row["representative_quotes"]),2)
        self.assertIn("10.00", row["confirm_rules"][0])
        self.assertIn("代表1", row["invalidate_rules"][0])
        self.assertEqual(assess_item(item,{"stocks":quotes(-4,-5)},NOW)["status"],"risk_observation")

    def test_breadth_and_direction(self):
        rows = quotes(1,1,0)
        history = [(0,{q["code"]:0 for q in rows})]
        self.assertIsNone(movement(quotes(5,0,0),history,180))
        self.assertIsNone(movement(rows,history,500))
        self.assertEqual(movement(rows,history,180)["type"],"弱转强")
        self.assertTrue(movement(quotes(-1,-2,0),history,180)["risk"])
        history.append((420,{q["code"]:.8 for q in rows}))
        self.assertEqual(movement(rows,history,600)["type"],"持续走强")
        self.assertEqual(movement(quotes(2,2,2), history,600)["type"],"短线急拉")
        self.assertEqual(movement(quotes(0,0,0), history,600)["type"],"冲高回落")

    @patch("live_market.journal")
    def test_first_trigger_only_and_no_resume_spike(self, journal):
        scanner = Scanner()
        scanner.groups = {"样本":[{"symbol":"000000"},{"symbol":"000001"}]}
        for dt in (0,45,90,135,180,183):
            t = NOW+timedelta(seconds=dt)
            scanner.scan(fresh(quotes(0,0) if dt<180 else quotes(1,1),NOW),t)
        self.assertEqual(journal.call_count,1)
        self.assertFalse(scanner.scan(fresh(quotes(7,7),NOW),NOW+timedelta(seconds=363)))

    @patch("live_market.journal")
    def test_new_industry_requires_peers_and_majority(self, log):
        s = Scanner()
        q = dict(name="行业",code="BK1234",pct=.7,at=(NOW-timedelta(seconds=180)).isoformat(),
                 peers=quotes(2,3),up=4,down=1)
        self.assertFalse(s.board_moves([q],NOW))
        for lag in (135,90,45):
            q["at"]=(NOW-timedelta(seconds=lag)).isoformat()
            self.assertFalse(s.board_moves([q],NOW))
        q.update(at=NOW.isoformat(),pct=1.5,peers=quotes(4))
        self.assertFalse(s.board_moves([q],NOW))
        q.update(peers=quotes(4,2),down=5)
        self.assertFalse(s.board_moves([q],NOW))
        q.update(down=1)
        self.assertEqual(s.board_moves([q],NOW)[0]["type"],"板块加速上涨")
        s.board_moves([q],NOW)
        self.assertEqual(log.call_count,1)

    def test_minute_clock_and_no_overnight(self):
        t = NOW.replace(hour=11,minute=28)
        r = follow(t,100,{"1130":102,"1300":98,"1303":105,"1313":101,"1328":95})
        self.assertEqual(r,{"5":5,"15":1,"30":-5})
        self.assertFalse(follow(t,None,{"1303":10}))
        self.assertFalse(follow(NOW.replace(hour=14,minute=59),100,{"1500":105}))

    def test_drawdown_needs_complete_path(self):
        rows = {str(1030+i):100 for i in range(1,30)}
        self.assertNotIn("drawdown",follow(NOW,100,rows))
        rows.update({"1100":100,"1031":110,"1032":99})
        r = follow(NOW,100,rows)
        self.assertEqual((r["high"],r["low"],r["drawdown"]),(10,-1,-10))

    @patch("trader_review.events")
    def test_avoid_duplicate_replay(self, events):
        events.return_value = [dict(sector="行业",type="短线急拉",time=(NOW-timedelta(seconds=t)).isoformat())
                               for t in (180,100,20)]
        self.assertEqual(len(list(first_events(Path("."),NOW))),1)

    def test_no_hindsight(self):
        cutoff = NOW.replace(hour=9,minute=29)
        q = dict(name="美光科技",quote_time=NOW.replace(hour=5).isoformat(),source="test",
                 available_at=NOW.isoformat(),change_pct=-2)
        pre = {"us_overnight":{"tech_stocks":[q]},"trade_date":str(NOW.date())}
        self.assertFalse(opening_rows(pre,cutoff))
        self.assertFalse(refresh_brief(Path("."),NOW,pre))
        q["available_at"] = cutoff.isoformat()
        idea = plans(opening_rows(pre,cutoff),[])[0]
        self.assertEqual(idea["stance"],"先防低开")
        self.assertIn("澜起科技",idea["stop"])

    def test_news_window_and_duplicates(self):
        q = dict(title="央行今天发布最新公告",code="2026121500000000",showTime="2026-12-15 08:00:00")
        news = select_news([q,q,dict(q,title="国务院发布另一公告",showTime="2026-12-15 11:00:00")],
                           NOW-timedelta(days=1),NOW)
        self.assertEqual(len(news),1)
        self.assertEqual(news[0]["group"],"政策")

    def test_only_original_preopen_digest_enters_market_watch(self):
        early = NOW.replace(hour=9,minute=15).isoformat()
        brief = dict(plans=plans([dict(name="美光科技",pct=-2)],[]),ready_at=early)
        pre = dict(trade_date=str(NOW.date()),timestamp=early,opening_brief=brief)
        def observed():
            return [q["theme"] for q in build_report(pre, {}, {}, {}, NOW)["items"]]
        self.assertEqual(observed(),["存储/HBM"])
        brief.update(historical=True)
        self.assertEqual(observed(),[])
        brief.update(historical=False,ready_at=NOW.isoformat())
        self.assertEqual(observed(),[])

    def test_next_open_conditions_follow_breadth(self):
        self.assertIn("继续占优",next_open(dict(advance_count=3743,decline_count=1672)))
        self.assertIn("跌多涨少",next_open(dict(advance_count=2146,decline_count=3260)))
        self.assertNotIn("跌多涨少",next_open({}))

    def test_research_timestamp_cannot_stand_in_for_quote(self):
        now = NOW.replace(hour=16)
        name = "医药修复链"
        rows = [dict(code=code,name=n,source="test",quote_time=now.isoformat(),price=10,change_pct=0)
                for code,n in CORE[name].items()]
        item = dict(name=name,updated_at=NOW.isoformat(),representative_facts=dict(representatives=rows))
        self.assertTrue(representatives_current(item,now,now))
        item["updated_at"] = now.isoformat()
        rows[0]["quote_time"] = NOW.isoformat()
        self.assertFalse(representatives_current(item,now,now))
