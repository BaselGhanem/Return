'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const index=[path.join(__dirname,'../index.html'),path.join(__dirname,'../../index.html')].find(p=>fs.existsSync(p));
const source=fs.readFileSync(index,'utf8');
const code=source.slice(source.indexOf('const cloudWorkflow ='),source.indexOf('function cloudErrorMessage'));
const key=JSON.stringify(['A','B']);
function setup(){
  let pending=Promise.resolve();
  const store=new Map([['returnSparkStock/P',{rep:'Rep',pharmacyName:'Test Pharmacy',supervisor:'Supervisor',items:{[key]:{product:'A',batch:'B',capacity:10}},used:{},lastOrder:'',lastRevision:0}]]);
  const f={doc:(_,c,id)=>c+'/'+id,serverTimestamp:()=>Date.now(),runTransaction:(_,fn)=>{
    const work=pending.then(async()=>{
      const writes=[];
      const result=await fn({get:async ref=>({exists:()=>store.has(ref),data:()=>structuredClone(store.get(ref))}),update:(ref,data)=>writes.push([ref,{...store.get(ref),...structuredClone(data)}]),set:(ref,data)=>writes.push([ref,structuredClone(data)])});
      for(const [k,v] of writes)store.set(k,v);
      return result;
    });
    pending=work.catch(()=>{});
    return work;
  }};
  async function device(uid,role){
    const context=vm.createContext({getReturnsFirebase:async()=>({db:{},firestore:f,auth:{currentUser:{uid}}}),returnRecordKey:(p,b)=>JSON.stringify([p,b]),clean:x=>x??'',console});
    vm.runInContext(code+`\ncloudWorkflow.member={role:'${role}',name:'${role}',representative:'Rep',supervisor:'Supervisor'};`,context);
    return vm.runInContext('cloudReturnsClient()',context);
  }
  return {store,device};
}
test('Spark client atomic stock contention, rejection and approval ledger',async()=>{
  const {store,device}=setup();
  const [one,two,head,supervisor,manager,finance]=await Promise.all([device('one','rep'),device('two','rep'),device('head','head'),device('super','supervisor'),device('mgr','manager'),device('fin','finance')]);
  const payload={nonce:'test',pharmacy:'P',type:'بضاعة جيدة',note:'',lines:[{product:'A',batch:'B',quantity:7}]};
  const results=await Promise.allSettled([one.submit(payload),two.submit(payload)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(store.get('returnSparkStock/P').used[key],7);
  const order=results.find(r=>r.status==='fulfilled').value.data;
  await head.decide({id:order.id,revision:1,target:7,reason:'test'});
  assert.equal(store.get('returnSparkStock/P').used[key],0);
  const next=(await two.submit({...payload,nonce:'test2'})).data;
  for(const [client,target,revision] of [[head,1,1],[supervisor,2,2],[manager,3,3],[finance,6,4]]) await client.decide({id:next.id,revision,target,reason:''});
  assert.equal(store.get('returnSparkStock/P').used[key],7);
  await assert.rejects(finance.decide({id:next.id,revision:4,target:6,reason:''}));
});
