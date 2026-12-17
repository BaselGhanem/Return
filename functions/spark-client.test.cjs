'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const index=[path.join(__dirname,'../index.html'),path.join(__dirname,'../../index.html')].find(p=>fs.existsSync(p));
const source=fs.readFileSync(index,'utf8');
const code=source.slice(source.indexOf('function makeGroupedReturns('),source.indexOf('function cloudErrorMessage'));
const key=JSON.stringify(['A','B']);
function setup(){
  let pending=Promise.resolve();
  const store=new Map([['returnSparkStock/P',{rep:'Rep',pharmacyName:'Test Pharmacy',supervisor:'Supervisor',items:{[key]:{product:'A',batch:'B',capacity:10,expiry:'2026-12-01'}},used:{},lastOrder:'',lastRevision:0}]]);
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
  const payload={nonce:'test',pharmacy:'P',type:'حسب حالة الباتش',note:'',lines:[{product:'A',batch:'B',quantity:7,paid:5,bonus:2,expiry:'2026-12-01',damaged:false}]};
  await assert.rejects(one.submit({...payload,lines:[{...payload.lines[0],expiry:'2026-12-02'}]}));
  await assert.rejects(one.submit({...payload,lines:[{...payload.lines[0],damaged:undefined}]}));
  const results=await Promise.allSettled([one.submit(payload),two.submit(payload)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(store.get('returnSparkStock/P').used[key],7);
  const order=results.find(r=>r.status==='fulfilled').value.data;
  await head.decide({id:order.id,revision:1,target:7,reason:'test'});
  assert.equal(store.get('returnSparkStock/P').used[key],0);
  const next=(await two.submit({...payload,nonce:'test2'})).data;
  const edit=(client,revision,quantity,paid,bonus)=>client.decide({id:next.id,revision,editOnly:true,lines:[{product:'A',batch:'B',quantity,paid,bonus,expiry:'2026-12-01',damaged:false}],reason:''});
  await assert.rejects(edit(finance,1,8,6,2));
  await assert.rejects(edit(head,1,11,9,2));
  await assert.rejects(edit(head,1,8,7,2));
  await edit(head,1,8,6,2);
  assert.equal(store.get('returnSparkStock/P').used[key],8);
  await head.decide({id:next.id,revision:2,target:1,reason:''});
  // Head now has authority at every approval stage.
  await edit(supervisor,3,6,4,2);
  assert.equal(store.get('returnSparkStock/P').used[key],6);
  await supervisor.decide({id:next.id,revision:4,target:2,reason:''});
  await edit(manager,5,7,3,4);
  await assert.rejects(finance.decide({id:next.id,revision:6,target:6,reason:''}));
  await manager.decide({id:next.id,revision:6,target:6,reason:''});
  assert.equal(store.get('returnSparkStock/P').used[key],7);
  assert.equal(store.get('returnSparkOrders/'+next.id).status,6);
  await assert.rejects(edit(manager,7,8,6,2));
  // Emulate a previously approved legacy line, without a paid/bonus breakdown.
  const old=store.get('returnSparkOrders/'+next.id);
  old.lines=[{product:'A',batch:'B',quantity:7}];
  const allocate=(quantity,paid,bonus)=>manager.decide({id:next.id,revision:7,editOnly:true,allocationOnly:true,lines:[{product:'A',batch:'B',quantity,paid,bonus}],reason:''});
  await assert.rejects(allocate(8,5,3));
  await allocate(7,5,2);
  assert.equal(store.get('returnSparkStock/P').used[key],7);
  assert.deepEqual(store.get('returnSparkOrders/'+next.id).lines,[{product:'A',batch:'B',quantity:7,paid:5,bonus:2}]);
  await assert.rejects(manager.decide({id:next.id,revision:8,editOnly:true,allocationOnly:true,lines:[{product:'A',batch:'B',quantity:7,paid:6,bonus:1}],reason:''}));
  await head.decide({id:next.id,revision:8,target:7,reason:'cancel approved'});
  assert.equal(store.get('returnSparkStock/P').used[key],0);
  await head.decide({id:next.id,revision:9,target:6,reason:''});
  assert.equal(store.get('returnSparkStock/P').used[key],7);
  await head.decide({id:next.id,revision:10,target:1,reason:''});
  assert.equal(store.get('returnSparkStock/P').used[key],7);
  assert.equal(store.get('returnSparkOrders/'+next.id).status,1);
});

test('Head can approve, cancel and restore a grouped return without duplicate reservations',async()=>{
  const {store,device}=setup();
  const rep=await device('rep','rep'),head=await device('head','head');
  const stock=store.get('returnSparkStock/P');
  const lines=Array.from({length:11},(_,i)=>({product:'A',batch:String(i),quantity:3,paid:2,bonus:1,expiry:'2026-12-01',damaged:false}));
  for(const l of lines)stock.items[JSON.stringify([l.product,l.batch])]={product:l.product,batch:l.batch,capacity:10,expiry:l.expiry};
  const {data}=await rep.submit({nonce:'large',pharmacy:'P',type:'حسب حالة الباتش',note:'',lines});
  const get=()=>store.get('returnSparkGroups/'+data.id);
  const used=()=>lines.reduce((n,l)=>n+(store.get('returnSparkStock/P').used[JSON.stringify([l.product,l.batch])]??0),0);
  assert.equal(used(),33);
  await head.decide({grouped:true,id:data.id,revision:get().revision,target:6,reason:''});
  assert.equal(get().status,6);
  await head.decide({grouped:true,id:data.id,revision:get().revision,target:7,reason:'cancel'});
  assert.equal(get().status,7);assert.equal(used(),0);
  await head.decide({grouped:true,id:data.id,revision:get().revision,target:2,reason:''});
  assert.equal(get().status,2);assert.equal(used(),33);
  assert.equal(store.get('returnSparkStock/P').groupLock,'');
});
