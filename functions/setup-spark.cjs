'use strict';
const fs = require('node:fs');
const {initializeApp} = require('firebase-admin/app');
const {getFirestore} = require('firebase-admin/firestore');
const [projectId, input, flag] = process.argv.slice(2);
async function main(){
  if (!projectId || !input || flag !== '--apply') throw new Error('Usage: node functions/setup-spark.cjs PROJECT catalog.ndjson --apply');
  const db=getFirestore(initializeApp({projectId}));
  const pharmacies=new Map();
  for(const row of fs.readFileSync(input,'utf8').split('\n').filter(Boolean)){
    const r=JSON.parse(row);
    if(!r.pharmacy || r.pharmacy.includes('/') || !Number.isSafeInteger(r.capacity) || r.capacity<0 || !r.rep || !r.supervisor || !r.product || !r.batch) throw new Error('Invalid source record');
    const initial={rep:r.rep,pharmacy:r.pharmacy,pharmacyName:r.pharmacyName,supervisor:r.supervisor,items:{}};
    const record=pharmacies.get(r.pharmacy) ?? initial;
    if(record.rep!==r.rep || record.supervisor!==r.supervisor) throw new Error('Conflicting pharmacy ownership: '+r.pharmacy);
    record.items[JSON.stringify([r.product,r.batch])]={product:r.product,batch:r.batch,capacity:r.capacity};
    pharmacies.set(r.pharmacy,record);
  }
  for(const [code,record] of pharmacies){
    if(Buffer.byteLength(JSON.stringify(record))>500000) throw new Error('Pharmacy catalog too large: '+code);
  }
  const entries=[...pharmacies];
  for(let i=0;i<entries.length;i+=100){
    await Promise.all(entries.slice(i,i+100).map(([code,record])=>db.runTransaction(async tx=>{
      const ref=db.collection('returnSparkStock').doc(code);
      const old=await tx.get(ref);
      if(old.exists){
        const prior=old.data();
        if(prior.rep!==record.rep || prior.supervisor!==record.supervisor) throw new Error('Pharmacy assignment changed: '+code);
        for(const [key,qty] of Object.entries(prior.used ?? {})){
          if(qty>0 && !Object.hasOwn(record.items,key)) throw new Error('Existing reserved batch removed: '+code);
        }
        tx.update(ref,record);
      }else tx.create(ref,{...record,used:{},lastOrder:'',lastRevision:0});
    })));
  }
  console.log('Pharmacies initialized/updated without resetting used quantities:', entries.length);
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
