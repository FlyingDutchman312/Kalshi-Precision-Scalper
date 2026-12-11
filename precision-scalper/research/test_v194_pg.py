"""Disposable PostgreSQL only; no network or production credentials."""
import os, subprocess, json, hashlib, concurrent.futures, unittest
assert os.environ.get('V192_DISPOSABLE_PG')=='true' and os.environ.get('PGHOST')=='127.0.0.1' and os.environ.get('PGDATABASE')=='scalper_fixture'
def sql(q,role=None,check=True):
    prefix=f"set session authorization {role}; " if role else ""
    r=subprocess.run(['psql','-X','-qAt','-v','ON_ERROR_STOP=1','-c',prefix+q],capture_output=True,text=True,timeout=20)
    if check and r.returncode: raise AssertionError(r.stderr)
    return r.stdout.strip() if check else r.returncode
def append(p,hash_=None):
    import base64
    body=json.dumps(p,sort_keys=True,separators=(',',':'))
    h=hash_ or hashlib.sha256(body.encode()).hexdigest()
    return "select scalper_execution_private.append_evidence(convert_from(decode('%s','base64'),'UTF8'),'%s');"%(base64.b64encode(body.encode()).decode(),h),h
def fixture(ticker='KXBTC15M-FIXTURE',probability=.97):
    r=subprocess.run(['node','-e',"""const {build}=require('./execution-evidence-v194');const t=Date.parse('2026-01-01T00:00:00Z'),iso=x=>new Date(x).toISOString();const c={symbol:'BTC',ticker:process.argv[1],strategy:'moderate',side:'yes',model:'fixture',source:'fixture',regime:'normal',probability:Number(process.argv[2]),priceCents:71,observedAt:iso(t),closeAt:iso(t+60000),quoteAt:iso(t-100),spotAt:iso(t-200)};process.stdout.write(build({c,terminal:'NO_FRESH_SIZE_SNAPSHOT',finalizedAt:t}).payload);""",ticker,str(probability)],capture_output=True,text=True,check=True,timeout=10)
    return json.loads(r.stdout)
def writer(q,check=True):return sql('set role scalper_exec_writer_v194; '+q,'scalper_exec_login_v194',check)
class Integration(unittest.TestCase):
    def test_01_restricted_grants(self):
        self.assertEqual(sql("select has_schema_privilege('service_role','scalper_execution_private','usage'),has_function_privilege('anon','scalper_execution_private.append_evidence(text,text)','execute'),has_table_privilege('scalper_exec_writer_v194','scalper_execution_private.candidate_evidence','insert'),has_table_privilege('scalper_exec_writer_v194','scalper_execution_private.candidate_evidence','select'),rolcanlogin from pg_roles where rolname='scalper_exec_login_v194'"),'f|f|f|f|f')
        q,_=append(fixture());self.assertNotEqual(sql(q,'service_role',False),0)
        self.assertNotEqual(writer('select * from scalper_execution_private.candidate_evidence',False),0)
    def test_02_concurrent_idempotency_conflict_and_hash(self):
        p=fixture();q,h=append(p)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as e: results=list(e.map(writer,[q,q]))
        self.assertEqual(sorted(results),['duplicate:'+h,'inserted:'+h])
        self.assertEqual(writer(append(fixture(probability=.98))[0]),'conflict')
        p['budgetCents']=500;self.assertEqual(writer(append(p)[0]),'invalid')
        self.assertEqual(writer(append(fixture('KXBTC15M-SECOND'),'0'*64)[0]),'invalid')
        self.assertEqual(sql("select rows_used,bytes_used=(select sum(octet_length(canonical_payload)) from scalper_execution_private.candidate_evidence) from scalper_execution_private.capacity"),'1|t')
    def test_03_capacity_fails_closed_but_retry_acknowledged(self):
        q,h=append(fixture());new,_=append(fixture('KXBTC15M-CAP'))
        sql('update scalper_execution_private.capacity set bytes_used=8388608')
        self.assertEqual(writer(new),'capacity');self.assertEqual(writer(q),'duplicate:'+h)
        sql('update scalper_execution_private.capacity set bytes_used=(select sum(octet_length(canonical_payload)) from scalper_execution_private.candidate_evidence),rows_used=12096')
        self.assertEqual(writer(new),'capacity')
        sql('update scalper_execution_private.capacity set rows_used=(select count(*) from scalper_execution_private.candidate_evidence)')
        self.assertEqual(sql('select count(*) from scalper_execution_private.candidate_evidence','scalper_exec_auditor_v194'),'1')
        self.assertEqual(sql('select count(*) from public.scalper_paper_portfolios_v189'),'18')
        rows=sql("select json_build_object('payload',canonical_payload,'hash',payload_sha256)::text from scalper_execution_private.candidate_evidence",'scalper_exec_auditor_v194')
        subprocess.run(['node','research/v194-verify-readback.js'],input=rows+'\n',text=True,check=True,timeout=10)
if __name__=='__main__':unittest.main(verbosity=2)
