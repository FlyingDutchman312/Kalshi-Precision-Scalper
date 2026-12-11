'use strict';
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const {verify,sha}=require('./execution-evidence-v194');
const MAX=256,MAX_BYTES=1048576;
// Single producer, dedicated durable directory. Never use an ephemeral directory in production.
function createSpool({dir,write}){if(!path.isAbsolute(dir)||typeof write!=='function')throw Error('Invalid spool configuration');fs.mkdirSync(dir,{mode:0o700,recursive:true});if(fs.lstatSync(dir).isSymbolicLink()||(fs.statSync(dir).mode&0o077)!==0)throw Error('Spool permissions');let busy=false,acked=0,errors=0,blocked=null;
 const names=()=>fs.readdirSync(dir).filter(n=>/^[0-9a-f]{64}\.json$/.test(n)).sort();
 function readRecord(file){const stat=fs.lstatSync(file);if(!stat.isFile()||(stat.mode&0o077)!==0||stat.size>16384)throw Error('Unsafe spool file');const body=fs.readFileSync(file,'utf8'),r=JSON.parse(body),p=verify(r);const identity=sha([p.signal.symbol,p.signal.ticker,p.signal.strategy,p.algorithmVersion,p.sourceKind].join(':'));if(path.basename(file).split('.')[0]!==identity)throw Error('Spool identity mismatch');return {r,body};}
 function syncdir(){const f=fs.openSync(dir,'r');try{fs.fsyncSync(f);}finally{fs.closeSync(f);}}
 function stage(r){const p=verify(r),key=sha([p.signal.symbol,p.signal.ticker,p.signal.strategy,p.algorithmVersion,p.sourceKind].join(':')),file=path.join(dir,key+'.json'),body=JSON.stringify(r);
 if(fs.existsSync(file)){if(readRecord(file).body!==body)throw Error('Spool identity conflict');return;}
 const n=names();if(n.length>=MAX||n.reduce((a,x)=>a+fs.statSync(path.join(dir,x)).size,0)+Buffer.byteLength(body)>MAX_BYTES)throw Error('Spool capacity');
 const tmp=path.join(dir,key+'.tmp');let f,created=false;try{f=fs.openSync(tmp,'wx',0o600);created=true;fs.writeFileSync(f,body);fs.fsyncSync(f);fs.closeSync(f);f=undefined;fs.linkSync(tmp,file);syncdir();}finally{if(f!==undefined)fs.closeSync(f);if(created&&fs.existsSync(tmp)&&fs.existsSync(file)){fs.unlinkSync(tmp);syncdir();}} }
 // Recover temp files only if valid and no conflicting final file; a partial temp is retained and blocks startup.
 for(const n of fs.readdirSync(dir).filter(n=>/^[0-9a-f]{64}\.tmp$/.test(n))){const f=path.join(dir,n),r=readRecord(f).r;verify(r);const target=path.join(dir,n.replace(/\.tmp$/,'.json'));const p=verify(r);if(n!==sha([p.signal.symbol,p.signal.ticker,p.signal.strategy,p.algorithmVersion,p.sourceKind].join(':'))+'.tmp')throw Error('Spool identity mismatch');if(fs.existsSync(target)&&readRecord(target).body!==readRecord(f).body)throw Error('Spool recovery conflict');if(!fs.existsSync(target))fs.linkSync(f,target);syncdir();fs.unlinkSync(f);syncdir();}
 const recovered=names();if(recovered.length>MAX||recovered.reduce((a,n)=>{const f=path.join(dir,n);readRecord(f);return a+fs.statSync(f).size;},0)>MAX_BYTES)throw Error('Recovered spool exceeds capacity');
 async function flush(){if(busy||blocked)return false;busy=true;try{for(const name of names().slice(0,8)){const file=path.join(dir,name),r=readRecord(file).r;const receipt=await write(r);if(receipt!=='inserted:'+r.hash&&receipt!=='duplicate:'+r.hash){if(['capacity','conflict','invalid','denied'].includes(receipt))blocked=receipt;throw Error('No exact receipt');}fs.unlinkSync(file);syncdir();acked++;}return true;}catch{errors++;return false;}finally{busy=false;}}
 return {stage,flush,status:()=>({queued:names().length,acked,errors,blocked,busy,researchOnly:true,ordersEnabled:false,automatedEntriesEnabled:false,promotionEnabled:false})};
}
function createPgWriter(env,run=runPsql){
 const host=env.SCALPER_V194_PG_HOST,ca=env.SCALPER_V194_PG_CA,password=env.SCALPER_V194_PG_PASSWORD;
 // Exact project endpoints only. Session pooler preserves the per-connection role contract.
 const pooled=host==='aws-1-us-east-1.pooler.supabase.com';
 const direct=host==='db.wijqcnecsdznquqsbhth.supabase.co';
 if((!direct&&!pooled)||!path.isAbsolute(ca||'')||!password||!fs.existsSync(ca))throw Error('Restricted DB config missing');
 const config={PATH:process.env.PATH||'/usr/bin:/bin',PGHOST:host,PGPORT:'5432',PGDATABASE:'postgres',PGUSER:pooled?'scalper_exec_login_v194.wijqcnecsdznquqsbhth':'scalper_exec_login_v194',PGPASSWORD:password,PGSSLMODE:'verify-full',PGSSLROOTCERT:ca,PGCONNECT_TIMEOUT:'8',PGPASSFILE:'/dev/null',PGOPTIONS:'-c statement_timeout=8000 -c lock_timeout=3000'};
 return async r=>{verify(r);const encoded=Buffer.from(r.payload,'utf8').toString('base64');const query="begin; do $$begin if session_user<>'scalper_exec_login_v194' or current_user<>session_user or not exists(select 1 from pg_stat_ssl where pid=pg_backend_pid() and ssl) then raise exception 'identity/TLS gate';end if;end$$; set local role scalper_exec_writer_v194; select scalper_execution_private.append_evidence(convert_from(decode('"+encoded+"','base64'),'UTF8'),'"+r.hash+"'); commit;";return run(query,config);};
}
function runPsql(query,env){return new Promise((resolve,reject)=>{const child=spawn('psql',['-X','-qAt','-w','-v','ON_ERROR_STOP=1'],{env,stdio:['pipe','pipe','ignore']});let output='',done=false;const fail=()=>{if(!done){done=true;clearTimeout(timer);reject(Error('Database write unavailable'));}};const timer=setTimeout(()=>{child.kill('SIGKILL');fail();},18000);child.on('error',fail);child.stdin.on('error',fail);child.stdout.on('data',b=>{output+=b;if(output.length>1024){child.kill();fail();}});child.on('close',code=>{if(done)return;if(code!==0)return fail();done=true;clearTimeout(timer);resolve(output.trim());});child.stdin.end(query);});}
module.exports={createSpool,createPgWriter};
