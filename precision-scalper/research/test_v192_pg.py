"""Disposable PG integration. Never pointed at production; CI requires explicit fixture DB."""
import concurrent.futures, json, os, subprocess, unittest, uuid
assert os.environ.get("V192_DISPOSABLE_PG") == "true"
assert os.environ.get("PGHOST") == "127.0.0.1" and os.environ.get("PGDATABASE") == "scalper_fixture"
def sql(q, role=None, check=True):
    prefix=f"set role {role}; " if role else ""
    r=subprocess.run(["psql","-X","-qAt","-v","ON_ERROR_STOP=1","-c",prefix+q],capture_output=True,text=True,check=check,timeout=20)
    return r.stdout.strip() if check else r.returncode
def entry(symbol,strategy,ticker,regime,price=71,prob=.97):
    return f"select public.scalper_paper_enter_v189('{symbol}','{strategy}','KX{symbol}15M-{ticker}','fixture','fixture','{regime}','yes',{prob},clock_timestamp(),clock_timestamp()+interval '60 seconds',{price},500,0);"
def race(queries):
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(queries)) as ex:
        return list(ex.map(lambda q:sql(q,'service_role'),queries))
class Integration(unittest.TestCase):
    def test_01_permissions_and_contract(self):
        self.assertEqual(sql("select count(*) from public.scalper_paper_portfolios_v189"),"18")
        self.assertEqual(sql("select has_function_privilege('anon','public.scalper_gate_batch_v192(uuid,timestamptz,timestamptz,jsonb)','execute'),has_function_privilege('authenticated','public.scalper_gate_batch_v192(uuid,timestamptz,timestamptz,jsonb)','execute'),has_table_privilege('service_role','public.scalper_gate_batches_v192','insert'),has_schema_privilege('scalper_paper_writer_v189','public','create')"),"f|f|f|f")
        c=sql("select public.scalper_risk_contract_v192()", "service_role")
        subprocess.run(["node","-e","if(!require('./paper-risk-v192').matchesContract(JSON.parse(process.argv[1])))process.exit(1)",c],check=True)
    def test_02_concurrent_distinct_and_duplicate_entries(self):
        q=entry('BTC','moderate','RACE','normal')
        self.assertEqual(sorted(race([q,q])),['f','t'])
        self.assertEqual(sql("select count(*),sum(cost_cents) from public.scalper_paper_trades_v189 where symbol='BTC' and strategy='moderate'"),"1|942")
        a=entry('ETH','moderate','ONE','normal');b=entry('ETH','moderate','TWO','normal')
        self.assertEqual(sorted(race([a,b])),['f','t'])
        self.assertEqual(sql("select count(*) from public.scalper_paper_trades_v189 where symbol='ETH'"),"1")
        self.assertEqual(sql(q,'service_role'),'f') # fresh process retry
    def test_03_isolation_and_cash_risk(self):
        self.assertEqual(sql("begin isolation level repeatable read; "+entry('SOL','moderate','RR','normal')+" commit;",'service_role'),'f')
        self.assertEqual(sql(entry('SOL','conservative','CAP','low'),'service_role'),'t')
        self.assertLessEqual(int(sql("select cost_cents from public.scalper_paper_trades_v189 where ticker='KXSOL15M-CAP'")),500)
        self.assertEqual(sql(entry('SOL','conservative','SECOND','low'),'service_role'),'f')
    def test_04_settlement_restart_and_daily_loss(self):
        sql("""insert into public.scalper_paper_trades_v189(symbol,strategy,ticker,model,source,regime,side,probability,observed_at,close_at,entered_at,price_cents,contracts,fee_cents)
        values('XRP','conservative','KXXRP15M-OLD','fixture','fixture','low','yes',.99,clock_timestamp()-interval '3 minutes',clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '3 minutes'+interval '1 second',80,6,7);
        """)
        q="select public.scalper_paper_settle_v189('XRP','conservative','KXXRP15M-OLD');"
        self.assertEqual(sql(q,'service_role'),'f')
        sql("insert into public.precision_scalper_evidence_v16 select ticker,close_at,'no',close_at+interval '1 second',clock_timestamp(),'https://external-api.kalshi.com/trade-api/v2/markets/'||ticker from public.scalper_paper_trades_v189 where ticker='KXXRP15M-OLD'")
        self.assertEqual(sorted(race([q,q])),['f','t'])
        self.assertEqual(sql(q,'service_role'),'f')
        self.assertEqual(sql("select payout_cents from public.scalper_paper_settlements_v189 where ticker='KXXRP15M-OLD'"),'0')
        self.assertEqual(sql(entry('XRP','conservative','POSTLOSS','low'),'service_role'),'f')
    def test_05_idempotent_durable_batches_and_conflict(self):
        bid=str(uuid.uuid4())
        def batch(count, key='BTC:WINDOW'):
            return f"select public.scalper_gate_batch_v192('{bid}',(date_trunc('day',now())),(date_trunc('day',now())),'{{\"{key}\":{count}}}');"
        q=batch(3)
        self.assertEqual(race([q,q]),['t','t'])
        self.assertEqual(sql(batch(4),'service_role'),'f')
        self.assertEqual(sql(batch(3,'BTC:BOGUS'),'service_role'),'f')
        shadow=str(uuid.uuid4())
        self.assertEqual(sql(f"select public.scalper_gate_batch_v192('{shadow}',now(),now(),'{{\"BTC:SHADOW_CANDIDATE_NO_ENTRY\":1}}');",'service_role'),'t')
        self.assertEqual(sql(f"select count(*),sum((counts->>'BTC:WINDOW')::integer) from public.scalper_gate_batches_v192 where batch_id='{bid}'"),'1|3')
        self.assertNotEqual(sql(q,'anon',check=False),0)
if __name__=='__main__': unittest.main(verbosity=2)
