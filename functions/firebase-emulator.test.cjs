'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { inventoryId } = require('./workflow.cjs');

const project = 'demo-returns';
const local = value => /^(?:localhost|127\.0\.0\.1):\d+$/u.test(value ?? '');
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST || '127.0.0.1:5001';
const ready = local(authHost) && local(firestoreHost) && local(functionsHost);

test('separate Firebase sessions share reservations and approvals', {skip:!ready}, async()=>{
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const app = initializeApp({projectId:project});
  const db = getFirestore(app);
  const rep = 'Emulator rep '+randomUUID();
  const supervisor = 'Emulator supervisor';
  const code = '0004';
  const product = 'Sample item';
  const batch = 'B1';

  async function device(profile) {
    const endpoint = 'http://'+authHost+'/identitytoolkit.googleapis.com/v1/accounts:signUp?key=emulator';
    const auth = await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:'{"returnSecureToken":true}'});
    assert.equal(auth.status,200);
    const credentials=await auth.json();
    await db.collection('returnPilotDevices').doc(credentials.localId).set({active:true,...profile});
    const headers={Authorization:'Bearer '+credentials.idToken,'Content-Type':'application/json'};
    return {
      call: async (method,data={})=>{
        const response = await fetch('http://'+functionsHost+'/'+project+'/us-central1/'+method,{method:'POST',headers,body:JSON.stringify({data})});
        return {status:response.status,...await response.json()};
      },
      read: id => fetch('http://'+firestoreHost+'/v1/projects/'+project+'/databases/(default)/documents/returnRequestsV1/'+id,{headers}),
    };
  }

  try {
    await db.collection('returnCatalog').doc(inventoryId(rep,code,product,batch)).set({
      rep, supervisor, pharmacy:code, pharmacyName:'Test pharmacy', product, batch, capacity:10,
    });
    const [repA,repB,head,outsider] = await Promise.all([
      device({role:'rep',representativeName:rep}),
      device({role:'rep',representativeName:rep}),
      device({role:'head'}),
      device({role:'rep',representativeName:'Different rep'}),
    ]);
    const payload = () => ({nonce:randomUUID(),pharmacy:code,type:'بضاعة جيدة',lines:[{product,batch,quantity:7}]});
    const race=await Promise.all([repA.call('returnsSubmit',payload()),repB.call('returnsSubmit',payload())]);
    assert.equal(race.filter(x=>x.status===200).length,1);
    assert.equal(race.find(x=>x.status!==200).error.status,'FAILED_PRECONDITION');
    const created=race.find(x=>x.status===200).result;
    assert.equal((await outsider.read(created.id)).status,403);
    assert.equal((await head.read(created.id)).status,200);
    const decision=await head.call('returnsDecide',{id:created.id,revision:created.revision,target:7,reason:'Released as part of the emulator test'});
    assert.equal(decision.status,200);
    const own=await repA.read(created.id);
    assert.equal((await own.json()).fields.status.integerValue,'7');
    assert.equal((await repB.call('returnsSubmit',payload())).status,200);
  } finally {
    await deleteApp(app);
  }
});
