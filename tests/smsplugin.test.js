const assert=require('assert'), fs=require('fs'), os=require('os'), path=require('path'), crypto=require('crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sms-'));
const sp=require('../files/smsplugin');
sp.init({dataDir:dir, apkPath:path.join(dir,'x.apk'), legacyEnabled:true,legacySecret:'oldsecret', legacyOwner:'mo'});
function mockRes(){return {code:0,body:'',writeHead(c){this.code=c},end(b){this.body=b||''}}}
function mockReq(method,url,headers,body){const {Readable}=require('stream');const r=Readable.from(body?[Buffer.from(body)]:[]);r.method=method;r.url=url;r.headers=headers||{};return r}
const readBody=async(req)=>{let s='';for await(const c of req)s+=c;return s?JSON.parse(s):{}};
(async()=>{
  // pair for user A
  let res=mockRes(); await sp.handle(mockReq('POST','/api/plugins/sms/pair',{},JSON.stringify({phone:'13800001111'})),res,{sess:{sub:'userA'},readBody});
  let j=JSON.parse(res.body); assert(j.code && j.installed===false, 'pair not installed yet');
  const [devId,secret]=j.code.split('.');
  const hash=crypto.createHash('sha256').update(secret).digest('hex');
  const sign=(raw)=>{const ts=String(Math.floor(Date.now()/1000));return {ts,sig:crypto.createHmac('sha256',hash).update(ts+'\n').update(raw).digest('hex')}};
  // connect with wrong secret fails
  let raw=JSON.stringify({phone:'13800001111'}); let s=sign(raw);
  res=mockRes(); await sp.handleConnect(mockReq('POST','/api/plugins/sms/connect',{'x-device':devId,'x-timestamp':s.ts,'x-signature':'00'.repeat(32)},raw),res);
  assert.strictEqual(res.code,401);
  assert.strictEqual(sp.has('userA'),false);
  // connect ok -> installed
  res=mockRes(); await sp.handleConnect(mockReq('POST','/api/plugins/sms/connect',{'x-device':devId,'x-timestamp':s.ts,'x-signature':s.sig},raw),res);
  assert.strictEqual(res.code,200,res.body); assert.strictEqual(sp.has('userA'),true);
  // ingest sms to number 138..., from 10086
  raw=JSON.stringify({from:'10086',to:'13800001111',sim:'1',body:'【中国移动】您的验证码是 654321，5分钟内有效',ts:1}); s=sign(raw);
  res=mockRes(); await sp.handleIngest(mockReq('POST','/api/sms',{'x-device':devId,'x-timestamp':s.ts,'x-signature':s.sig},raw),res);
  assert.strictEqual(res.code,200,res.body);
  const got=sp.latest('userA',{phone:'13800001111'}); assert(got&&got.code==='654321'&&got.from==='10086'&&got.to==='13800001111',JSON.stringify(got));
  assert.strictEqual(sp.latest('userB',{}),null,'isolation');
  assert.strictEqual(sp.latest('userA',{phone:'13999999999'}),null,'phone filter');
  // legacy ingest maps to mo
  raw=JSON.stringify({from:'95533',body:'验证码 112233',ts:1});
  const ts=String(Math.floor(Date.now()/1000));
  const sig=crypto.createHmac('sha256','oldsecret').update(ts+'\n').update(raw).digest('hex');
  res=mockRes(); await sp.handleIngest(mockReq('POST','/api/sms',{'x-timestamp':ts,'x-signature':sig},raw),res);
  assert.strictEqual(res.code,200,res.body);
  assert.strictEqual(sp.latest('mo',{}).code,'112233');
  // uninstall
  res=mockRes(); await sp.handle(mockReq('POST','/api/plugins/sms/uninstall',{},'{}'),res,{sess:{sub:'userA'},readBody});
  assert.strictEqual(sp.has('userA'),false);
  console.log('ALL PASS');
})().catch(e=>{console.error(e);process.exit(1)});
