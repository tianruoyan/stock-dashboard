import unittest
from datetime import datetime, timedelta
from unittest.mock import patch
from pathlib import Path

from live_market import Scanner, TZ, movement, fresh
from opening_brief import opening_rows, select_news, plans, refresh_brief
from stage_fallback import next_open, noon_snapshot
from trader_review import follow, first_events, turning_point, series, check_pair, archived_series, scan_coverage
from tempfile import TemporaryDirectory
from build_topics import CORE, representatives_current
from build_opportunity_watch import assess_item, build_report

NOW = datetime(2026,12,15,10,30,tzinfo=TZ)


def quotes(*pct):
    return [dict(code=f"sz00000{i}",name=f"代表{i}",price=10+x/10,open=10,
                 source="test",quote_time=NOW.isoformat(),change_pct=x) for i,x in enumerate(pct)]


class SessionTests(unittest.TestCase):
    def test_noon_quotes_never_use_morning_or_afternoon_instead(self):
        at = NOW.replace(hour=11,minute=34)
        q = dict(code="sh000001",value=100,change_pct=2,source="test")
        rows = [dict(q,quote_time="20261215"+s) for s in ["112959","113006","130000"]]
        self.assertEqual(noon_snapshot(rows,at),[rows[1]])

    @patch("live_market.journal")
    def test_early_jump_then_peers_and_no_lunch_comparison(self, log):
        s = Scanner()
        q = dict(code="BK1234",name="行业",order=1,rank=18,pct=.1,up=9,down=3,peers=[],
                 at=(NOW-timedelta(seconds=55)).isoformat())
        self.assertFalse(s.board_moves([q],NOW))
        q.update(at=NOW.isoformat(),rank=7,pct=.49)
        self.assertFalse(s.board_moves([q],NOW))
        self.assertIn("第18升至第7",q["move"])
        log.assert_not_called()
        s.pending = [dict(q,code="BK0001",rank=1),q]
        s.pending[0].pop("move")
        self.assertEqual(list(s.requests(100,set(),1)),[("BK1234",1)])
        q["peers"] = quotes(1,2)
        self.assertEqual(s.board_moves([q],NOW)[0]["seconds"],55)
        after = NOW.replace(hour=13,minute=1)
        self.assertFalse(s.board_moves([dict(q,at=after.isoformat(),pct=4)],after))
        self.assertEqual(log.call_count,1)

    @patch("live_market.write_json")
    @patch("live_market.read_json",return_value={})
    def test_all_ranks_and_stale_rows(self, read, write):
        s = Scanner()
        items = [dict(code=f"BK{i:04d}",name=str(i),order=1,rank=i,pct=.2,up=4,down=2,
                      at=NOW.isoformat()) for i in range(1,21)]
        items.append(dict(items[-1],code="BK9999",at=(NOW-timedelta(seconds=70)).isoformat()))
        s.last_audit = NOW.hour*60+NOW.minute
        s.audit_stocks = s.audit_boards = True
        s.last_ticks = {q["code"]:q["at"] for q in items}
        s.update(NOW,{(2,1):items})
        self.assertEqual(len(write.call_args.args[1]["boards"]),20)
        self.assertIn("BK0020",s.ranks)

    def test_review_does_not_bridge_missing_bar_or_lunch(self):
        values = {"1129":99,"1130":100,"1300":102,"1302":103,"1303":104}
        self.assertIsNone(turning_point("甲",100,values,[]))
        values["1301"]=103
        e = dict(sector="甲",risk=True,time=NOW.replace(hour=13,minute=4).isoformat())
        self.assertIsNone(turning_point("甲",100,values,[e])["alert"])
        e["risk"]=False
        self.assertEqual(turning_point("甲",100,values,[e])["alert"],"13:04:00")

    def test_scan_gaps_dont_include_lunch_or_count_stale_ticks(self):
        from unittest.mock import mock_open
        log = '{"time":"2026-12-15T09:30:00+08:00","as_of":"2026-12-15T09:29:00+08:00","stocks":8,"boards":12}\n'
        with patch.object(Path,"exists",return_value=True), patch.object(Path,"open",mock_open(read_data=log+log)):
            coverage = scan_coverage(Path("."),NOW.replace(hour=16))
            self.assertEqual(coverage,dict(scanned=1,total=240,stocks=0,boards=1,stock_gap=120,board_gap=120))
            self.assertIsNone(scan_coverage(Path("."),NOW))
            mid = scan_coverage(Path("."), NOW.replace(hour=13,minute=2), intraday=True)
            self.assertEqual((mid["total"],mid["stock_gap"],mid["boards"]), (122,120,1))

    def test_pairs_do_not_invent_the_close(self):
        paths = {"a":(100,{"1000":105}),"b":(100,{"1000":101,"1500":99})}
        pair = dict(stocks=[dict(code="a"),dict(code="b")])
        self.assertIn("收盘报价不全",check_pair(pair,paths))
        paths["a"][1]["1500"]=98
        self.assertIn("收盘两只都下跌",check_pair(pair,paths))

    @patch("trader_review.series",return_value=(100,{"1500":101}))
    def test_local_minutes_are_session_and_symbol_specific(self, get):
        at = NOW.replace(hour=16)
        with TemporaryDirectory() as directory, patch("trader_review.datetime") as clock:
            clock.now.return_value = at
            args = Path(directory),"sz000001",str(at.date()),at
            self.assertEqual(archived_series(*args),archived_series(*args))
            get.assert_called_once()
            with self.assertRaises(ValueError):
                archived_series(*args[:2],"2026-12-14",at)
            archived_series(Path(directory),"sz000002",str(at.date()),at)
            self.assertEqual(get.call_count,2)

    @patch("trader_review.urlopen")
    @patch("trader_review.json.load")
    def test_late_quote_requires_exact_close(self, load, url):
        code = "sz000001"
        quote = [""]*31
        quote[2],quote[4],quote[30] = "000001","100","20261215161500"
        lines = ["1500 103","1530 109"]
        load.return_value = {"data":{code:{"qt":{code:quote},"data":{"date":"20261215","data":lines}}}}
        self.assertEqual(series(code,"2026-12-15"),(100,{"1500":103}))
        lines.pop(0)
        with self.assertRaises(ValueError):
            series(code,"2026-12-15")
        pair = dict(stocks=[dict(code=code),dict(code="sz000002")])
        self.assertIn("无法比较",check_pair(pair,{code:(100,{"1000":104,"1500":99})}))

    def test_relevant_news_ahead_of_generic_news(self):
        rows = [dict(title=t,code="2026121500000000",showTime="2026-12-15 08:00:00") for t in
                ["央行发布金融文化展通知","央行宣布今日降准"]]
        self.assertIn("降准",select_news(rows,NOW-timedelta(days=1),NOW)[0]["title"])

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
