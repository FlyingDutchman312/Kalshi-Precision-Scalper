"""Install under a non-superuser CREATEROLE identity; disposable PostgreSQL only."""
import os,subprocess,unittest
from pathlib import Path
assert os.environ.get('V192_DISPOSABLE_PG')=='true' and os.environ.get('PGHOST')=='127.0.0.1' and os.environ.get('PGDATABASE')=='scalper_fixture'
INSTALLER='scalper_v194_fixture_installer'
GRANT='grant scalper_exec_owner_v194 to current_user with set true, inherit false;'
def run(q):
    return subprocess.run(['psql','-X','-qAt','-v','ON_ERROR_STOP=1'],input=q,text=True,capture_output=True,timeout=30)
def checked(q):
    r=run(q)
    if r.returncode:raise AssertionError(r.stderr)
    return r.stdout.strip()
class RestrictedInstaller(unittest.TestCase):
    def test_install_and_clean_up_temporary_membership(self):
        checked("create role "+INSTALLER+" nologin noinherit nosuperuser nocreatedb createrole noreplication nobypassrls; grant create on database scalper_fixture to "+INSTALLER+";")
        self.assertEqual(checked("select rolsuper,rolcreaterole,rolcreatedb,rolbypassrls from pg_roles where rolname='"+INSTALLER+"'"),'f|t|f|f')
        migration=Path('research/v194-execution-schema-draft.sql').read_text()
        versions=list(Path('../supabase/migrations').glob('*_scalper_v194_restricted_execution_evidence.sql'))
        self.assertEqual(len(versions),1)
        self.assertEqual(migration,versions[0].read_text())
        prefix="set session authorization "+INSTALLER+"; set createrole_self_grant='';\n"
        # Negative control: the old ordering must fail under the same identity.
        self.assertEqual(migration.count(GRANT),1)
        schema='create schema scalper_execution_private authorization scalper_exec_owner_v194;'
        self.assertLess(migration.index(GRANT),migration.index(schema))
        old=migration.replace(GRANT+'\n','').replace(schema,schema+'\n'+GRANT)
        denied=run(prefix+old)
        self.assertNotEqual(denied.returncode,0)
        self.assertTrue('SET ROLE' in denied.stderr or 'permission denied' in denied.stderr,denied.stderr)
        self.assertEqual(checked("select count(*) from pg_namespace where nspname='scalper_execution_private'"),'0')
        self.assertEqual(checked("select count(*) from pg_roles where rolname like 'scalper_exec_%v194'"),'0')
        checked(prefix+migration)
        # PostgreSQL retains creator administration via a system grant. Temporary
        # SET and INHERIT capability must be removed; ADMIN-only is not data access.
        # Probe SET/USAGE as the ordinary installer, not the fixture superuser.
        self.assertEqual(checked(prefix+"select pg_has_role(current_user,'scalper_exec_owner_v194','SET'),pg_has_role(current_user,'scalper_exec_owner_v194','USAGE');"),'f|f')
        self.assertEqual(checked("select pg_get_userbyid(nspowner) from pg_namespace where nspname='scalper_execution_private'"),'scalper_exec_owner_v194')
        self.assertEqual(checked("select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='scalper_execution_private' and c.relkind='r' and c.relrowsecurity and pg_get_userbyid(c.relowner)='scalper_exec_owner_v194'"),'2')
        self.assertEqual(checked("select has_schema_privilege('scalper_exec_writer_v194','scalper_execution_private','CREATE'),has_table_privilege('scalper_exec_writer_v194','scalper_execution_private.candidate_evidence','INSERT'),has_table_privilege('scalper_exec_writer_v194','scalper_execution_private.candidate_evidence','SELECT'),has_function_privilege('anon','scalper_execution_private.append_evidence(text,text)','EXECUTE')"),'f|f|f|f')
        self.assertEqual(checked("select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where n.nspname='scalper_execution_private' and a.grantee=0 and a.privilege_type='EXECUTE'"),'0')
if __name__=='__main__':unittest.main(verbosity=2)
