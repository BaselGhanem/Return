'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWorkflow, inventoryId } = require('./workflow.cjs');

function transactionalStore() {
  const data = new Map();
  let clock = 0;
  let conflicts = 0;
  const clone = item => structuredClone(item);
  const snapshot = key => ({ exists:data.has(key), data:()=>clone(data.get(key)?.body) });
  const set = (key,body) => data.set(key,{version:++clock,body:clone(body)});
  const db = {
    collection: collection => ({ doc: id => {
      const key = collection+'/'+id;
      return { key, get: async()=>snapshot(key) };
    }}),
    async runTransaction(work) {
      for (let attempt=0; attempt<5; attempt++) {
        const reads = new Map();
        const writes = [];
        const tx = {
          async getAll(...refs) {
            assert.equal(writes.length,0,'all reads must occur before writes');
            return refs.map(({key})=>{ reads.set(key,data.get(key)?.version); return snapshot(key); });
          },
          set(ref,body){ writes.push([ref.key,body]); },
          create(ref,body){ writes.push([ref.key,body]); },
          update(ref,patch){ writes.push([ref.key,{...snapshot(ref.key).data(),...patch}]); },
          delete(ref){ writes.push([ref.key,null]); },
        };
        const result = await work(tx);
        // Model an optimistic conflict between two independent callers.
        if (Array.from(reads).some(([key,version])=>data.get(key)?.version!==version)) {
          conflicts++;
          continue;
        }
        for (const [key,body] of writes) {
          if (body) set(key,body);
          else data.delete(key);
        }
        return result;
      }
      throw new Error('Transaction contention limit reached');
    },
  };
  return {db,set,get:key=>snapshot(key).data(),conflicts:()=>conflicts};
}

const auth = uid => ({uid,token:{firebase:{sign_in_provider:'anonymous'}}});

function scenario() {
  const state = transactionalStore();
  const representativeName = 'المندوب الاول';
  const supervisorName = 'المشرف الاول';
  const devices = {
    'phone-a': { role:'rep', representativeName },
    'phone-b': { role:'rep', representativeName },
    'desk-head': { role:'head' },
    'desk-supervisor': { role:'supervisor', supervisorName },
    'desk-outsider': { role:'supervisor', supervisorName:'مشرف اخر' },
    'desk-manager': { role:'manager' },
    'desk-finance': { role:'finance' },
  };
  for (const [uid,profile] of Object.entries(devices)) state.set('returnPilotDevices/'+uid,{active:true,displayName:uid,...profile});
  const pharmacy = '2109';
  for (let i=1;i<=10;i++) {
    const batch = 'B'+i;
    const record = {rep:representativeName,supervisor:supervisorName,pharmacy,pharmacyName:'صيدلية اختبار',product:'الصنف الاول',batch,capacity:10};
    state.set('returnCatalog/'+inventoryId(representativeName,pharmacy,record.product,batch),record);
  }
  const data = (nonce,quantity,batch='B1')=>({nonce,pharmacy,type:'بضاعة جيدة',note:'',lines:[{product:'الصنف الاول',batch,quantity}]});
  const call = uid => {
    const service = createWorkflow(state.db);
    return {
      session:()=>service.session(auth(uid)),
      submit:input=>service.submit(auth(uid),input),
      decide:input=>service.decide(auth(uid),input),
    };
  };
  const used = batch => state.get('returnReservations/'+inventoryId(representativeName,pharmacy,'الصنف الاول',batch))?.used ?? 0;
  return {...state,data,call,used};
}

test('two independent devices contend for the same sales balance without overselling',async()=>{
  const s=scenario();
  const a=s.call('phone-a');
  const b=s.call('phone-b');
  const list = await Promise.allSettled([
    a.submit(s.data('aaaaaaaaaaaaaaaaaa',7)),
    b.submit(s.data('bbbbbbbbbbbbbbbbbb',7)),
  ]);
  assert.equal(list.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(list.find(result=>result.status==='rejected').reason.code,'failed-precondition');
  assert.equal(s.used('B1'),7);
  assert(s.conflicts()>0);
  const result = await b.submit(s.data('cccccccccccccccccc',3));
  assert.equal(s.used('B1'),10);
  assert.equal((await b.submit(s.data('cccccccccccccccccc',3))).id,result.id);
  assert.equal(s.used('B1'),10);
});

test('the approval chain stays scoped and rejection releases shared reservations',async()=>{
  const s=scenario();
  const rep=s.call('phone-a');
  const input=s.data('dddddddddddddddddd',2);
  input.lines=Array.from({length:10},(_,i)=>({...input.lines[0],batch:'B'+(i+1)}));
  const {id}=await rep.submit(input);
  const ref='returnRequestsV1/'+id;
  assert.equal(s.get(ref).status,0);
  await assert.rejects(()=>s.call('unpaired').session(),{code:'permission-denied'});
  await assert.rejects(()=>rep.decide({id,revision:1,target:1}),{code:'permission-denied'});
  await s.call('desk-head').decide({id,revision:1,target:1});
  await assert.rejects(()=>s.call('desk-outsider').decide({id,revision:2,target:2}),{code:'permission-denied'});
  await s.call('desk-supervisor').decide({id,revision:2,target:4,reason:'يرجى المراجعة'});
  await s.call('desk-head').decide({id,revision:3,target:5,reason:'راجع الكمية'});
  await rep.decide({id,revision:4,target:0,lines:input.lines.map(line=>({...line,quantity:3}))});
  assert.equal(s.used('B10'),3);
  await s.call('desk-head').decide({id,revision:5,target:7,reason:'رفض'});
  assert.equal(s.used('B1'),0);
  assert.equal(s.used('B10'),0);
  assert.deepEqual(s.get(ref).history.map(entry=>entry.status),[0,1,4,5,0,7]);
});

test('financial approval retains deducted quantity and cannot be repeated',async()=>{
  const s=scenario();
  const {id}=await s.call('phone-a').submit(s.data('eeeeeeeeeeeeeeeeee',5));
  for(const [uid,revision,target] of [['desk-head',1,1],['desk-supervisor',2,2],['desk-manager',3,3],['desk-finance',4,6]]) {
    await s.call(uid).decide({id,revision,target});
  }
  assert.equal(s.get('returnRequestsV1/'+id).status,6);
  assert.equal(s.used('B1'),5);
  await assert.rejects(()=>s.call('desk-finance').decide({id,revision:4,target:6}),{code:'permission-denied'});
});
