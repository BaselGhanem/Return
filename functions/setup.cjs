'use strict';

const fs = require('node:fs');
const readline = require('node:readline');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { inventoryId } = require('./workflow.cjs');

const [command, projectId, input, role, name] = process.argv.slice(2);
const allowedRoles = new Set(['rep','head','supervisor','manager','finance','admin']);

async function main() {
  if (!projectId || !input || !['catalog','device'].includes(command)) {
    throw new Error('Usage: node functions/setup.cjs catalog PROJECT catalog.ndjson | device PROJECT UID ROLE "NAME"');
  }
  const db = getFirestore(initializeApp({ projectId }));
  if (command === 'device') {
    if (!allowedRoles.has(role) || !name || input.includes('/')) throw new Error('Specify a UID, supported role and display name.');
    const displayName = name.normalize('NFKC').replace(/\s+/gu,' ').trim();
    if (!displayName) throw new Error('Display name must not be blank.');
    const profile = { active:true, role, displayName };
    if (role === 'rep') profile.representativeName = displayName;
    if (role === 'supervisor') profile.supervisorName = displayName;
    await db.collection('returnPilotDevices').doc(input).set(profile);
    console.log('Pilot device enabled.');
    return;
  }
  const source = fs.createReadStream(input, { encoding: 'utf8' });
  const records = readline.createInterface({ input: source, crlfDelay: Infinity });
  const writer = db.bulkWriter();
  let count = 0;
  let pending = [];
  try {
    for await (const line of records) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (!Number.isSafeInteger(record.capacity) || record.capacity < 0 ||
          !['rep','pharmacy','pharmacyName','product','batch','supervisor'].every(key=>typeof record[key]==='string' && record[key])) {
        throw new Error('Invalid catalog entry.');
      }
      const ref = db.collection('returnCatalog').doc(inventoryId(record.rep,record.pharmacy,record.product,record.batch));
      pending.push(writer.set(ref, record));
      count++;
      if (pending.length === 300) {
        await Promise.all(pending);
        pending = [];
      }
    }
    await Promise.all(pending);
  } finally {
    await writer.close();
  }
  console.log('Catalog balances written:', count);
}
main().catch(issue=>{console.error(issue.message);process.exitCode=1;});
