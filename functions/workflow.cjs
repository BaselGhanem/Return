'use strict';

const { createHash } = require('node:crypto');
const memberRoles = new Set([`rep`, `head`, `supervisor`, `manager`, `finance`, `admin`]);

class WorkflowError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const error = (code, message) => { throw new WorkflowError(code, message); };
const normalize = value => typeof value === `string` ? value.normalize(`NFKC`).replace(/\s+/gu, ` `).trim() : ``;
const digest = parts => createHash(`sha256`).update(JSON.stringify(parts)).digest(`hex`);
const inventoryId = (rep, pharmacy, product, batch) => digest([rep, pharmacy, product, batch]);

function requiredText(value, maximum, label) {
  const normalized = normalize(value);
  if (!normalized || normalized.length > maximum) error(`invalid-argument`, `قيمة غير صالحة: ${label}.`);
  return normalized;
}

function requestLines(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 150) {
    error(`invalid-argument`, `ادخل من سطر واحد الى 150 سطرا.`);
  }
  const lines = value.map(line => {
    const product = requiredText(line?.product, 350, `الصنف`);
    const batch = requiredText(line?.batch, 120, `الباتش`);
    if (!Number.isSafeInteger(line?.quantity) || line.quantity < 1) error(`invalid-argument`, `الكمية لازم تكون عددا صحيحا اكبر من صفر.`);
    return { product, batch, quantity: line.quantity };
  });
  if (new Set(lines.map(line => JSON.stringify([line.product, line.batch]))).size !== lines.length) {
    error(`invalid-argument`, `لا تكرر نفس الصنف والباتش في الطلب.`);
  }
  return lines;
}

function memberRef(db, auth) {
  if (!auth?.uid) error(`unauthenticated`, `لازم تفعل الجهاز اولا.`);
  const collection = auth.token?.firebase?.sign_in_provider === `anonymous` ? `returnPilotDevices` : `returnProfiles`;
  return db.collection(collection).doc(auth.uid);
}

function profileFrom(snapshot, auth) {
  const data = snapshot.data();
  if (!snapshot.exists || data?.active !== true || !memberRoles.has(data.role)) {
    error(`permission-denied`, `هذا الجهاز لسه ما تفعل للمزامنة.`);
  }
  const representative = normalize(data.representativeName);
  const supervisor = normalize(data.supervisorName);
  if ((data.role === `rep` && !representative) || (data.role === `supervisor` && !supervisor)) {
    error(`permission-denied`, `صلاحية الجهاز ناقصة.`);
  }
  return { uid: auth.uid, role: data.role, representative, supervisor, name: normalize(data.displayName) || representative || supervisor || data.role };
}

function canDecide(member, order, target) {
  switch (member.role) {
    case `rep`: return order.rep === member.representative && order.status === 5 && target === 0;
    case `head`: return [0,4].includes(order.status) && ([5,7].includes(target) || (target === 1 && Boolean(order.supervisor)));
    case `supervisor`: return order.supervisor === member.supervisor && order.status === 1 && [2,4].includes(target);
    case `manager`: return order.status === 2 && [3,4].includes(target);
    case `finance`: return order.status === 3 && target === 6;
    default: return false;
  }
}

function catalogLine(db, rep, pharmacy, line) {
  const id = inventoryId(rep,pharmacy,line.product,line.batch);
  return { ...line, catalog: db.collection(`returnCatalog`).doc(id), reservation: db.collection(`returnReservations`).doc(id) };
}

function availabilityWrites(catalog, balance, line, rep, pharmacy, previous) {
  const source = catalog.data();
  if (!catalog.exists || source.rep !== rep || source.pharmacy !== pharmacy ||
      source.product !== line.product || source.batch !== line.batch || !Number.isSafeInteger(source.capacity) || source.capacity < 0) {
    error(`failed-precondition`, `رصيد الصنف او الباتش غير موجود لهذه الصيدلية في مصدر المبيعات المعتمد.`);
  }
  const already = balance.exists ? balance.data().used : 0;
  const used = already - previous + line.quantity;
  if (!Number.isSafeInteger(already) || already < previous || !Number.isSafeInteger(used) || used < 0) {
    error(`failed-precondition`, `سجل الرصيد يحتاج مراجعة.`);
  }
  if (line.quantity > previous && used > source.capacity) {
    error(`failed-precondition`, `الكمية تتجاوز رصيد الباتش ${line.batch}. المتاح ${Math.max(0,source.capacity-already+previous)}.`);
  }
  return { rep, pharmacy, product: line.product, batch: line.batch, used };
}

function createWorkflow(db, clock = Date.now) {
  async function session(auth) {
    return profileFrom(await memberRef(db,auth).get(),auth);
  }

  async function submit(auth, data) {
    const user = memberRef(db,auth);
    const pharmacy = requiredText(data?.pharmacy,80,`كود الصيدلية`);
    const type = requiredText(data?.type,60,`نوع المرتجع`);
    if (![`بضاعة جيدة`,`منتهية الصلاحية`].includes(type)) error(`invalid-argument`, `نوع المرتجع غير صالح.`);
    const note = normalize(data?.note);
    if (note.length > 500) error(`invalid-argument`, `الملاحظة تتجاوز 500 حرف.`);
    const lines = requestLines(data?.lines);
    const nonce = requiredText(data?.nonce,80,`معرف الارسال`);
    if (!/^[a-zA-Z0-9-]{18,80}$/u.test(nonce)) error(`invalid-argument`, `معرف الارسال غير صالح.`);
    const id = digest([auth.uid,nonce]).slice(0,24);
    const orderRef = db.collection(`returnRequestsV1`).doc(id);
    const signature = digest([pharmacy,type,note,lines]);

    return db.runTransaction(async tx => {
      const [actorSnapshot, previous] = await tx.getAll(user,orderRef);
      const actor = profileFrom(actorSnapshot,auth);
      if (actor.role !== `rep`) error(`permission-denied`, `ادخال المرتجع متاح للمندوب.`);
      if (previous.exists) {
        const order = previous.data();
        if (order.senderUid !== actor.uid || order.signature !== signature) error(`already-exists`, `هذا الارسال مسجل بطلب مختلف. راجع مرتجعاتي قبل المحاولة.`);
        return { id, revision: order.revision };
      }
      const records = lines.map(line=>catalogLine(db,actor.representative,pharmacy,line));
      const snapshots = await tx.getAll(...records.flatMap(line=>[line.catalog,line.reservation]));
      const reserved = records.map((line,index)=>availabilityWrites(snapshots[index*2],snapshots[index*2+1],line,actor.representative,pharmacy,0));
      const source = snapshots[0].data();
      if (typeof source.supervisor !== `string` || !source.supervisor) error(`failed-precondition`, `المندوب يحتاج مشرفا معتمدا في ملف الربط.`);
      if (snapshots.some((snap,i)=>i%2===0 && snap.data().supervisor!==source.supervisor)) {
        error(`failed-precondition`, `ربط المشرف مختلف بين الباتشات. راجع مصدر المبيعات.`);
      }
      const at = clock();
      records.forEach((line,index)=>tx.set(line.reservation,reserved[index]));
      tx.create(orderRef,{
        id, workflow: true, pharmacy, pharmacyName: source.pharmacyName, rep: actor.representative, supervisor: source.supervisor,
        status: 0, reason: ``, type, note, lines, createdAt: at, updatedAt: at, revision: 1,
        senderUid: actor.uid, signature, history: [{ status: 0, at, name: actor.name, role: actor.role }],
        date: new Intl.DateTimeFormat(`en-GB`,{timeZone:`Asia/Amman`}).format(new Date(at)).replaceAll(`/`,`-`),
      });
      return { id, revision: 1 };
    });
  }

  async function decide(auth, data) {
    const user = memberRef(db,auth);
    const id = requiredText(data?.id,24,`رقم الطلب`);
    if (!/^[a-f0-9]{24}$/u.test(id) || !Number.isSafeInteger(data?.revision) ||
        !Number.isInteger(data?.target) || data.target < 0 || data.target > 7) error(`invalid-argument`, `بيانات القرار غير صالحة.`);
    const target = data.target;
    const reason = normalize(data.reason);
    if (reason.length > 500 || ([4,5,7].includes(target) && !reason)) error(`invalid-argument`, `ادخل سبب القرار بما لا يتجاوز 500 حرف.`);
    const ref = db.collection(`returnRequestsV1`).doc(id);

    return db.runTransaction(async tx => {
      const [actorSnapshot, found] = await tx.getAll(user,ref);
      const actor = profileFrom(actorSnapshot,auth);
      if (!found.exists) error(`not-found`, `طلب المرتجع غير موجود.`);
      const order = found.data();
      if (!canDecide(actor,order,target)) error(`permission-denied`, `هذا القرار غير متاح لحسابك في المرحلة الحالية.`);
      if (order.revision !== data.revision) error(`aborted`, `تغيرت حالة الطلب. افتحه مرة ثانية.`);
      const proposed = target === 0 ? requestLines(data.lines) : order.lines;
      if (target === 0 && (proposed.length !== order.lines.length || proposed.some((line,index) =>
        line.product !== order.lines[index].product || line.batch !== order.lines[index].batch))) {
        error(`invalid-argument`, `اعادة الارسال تسمح بتعديل الكميات فقط.`);
      }
      if (target === 0 || target === 7) {
        const records = proposed.map(line=>catalogLine(db,order.rep,order.pharmacy,line));
        const snapshots = await tx.getAll(...records.flatMap(line=>[line.catalog,line.reservation]));
        const changes = records.map((line,index)=>availabilityWrites(
          snapshots[index*2],snapshots[index*2+1],{...line,quantity: target===7 ? 0 : line.quantity},
          order.rep,order.pharmacy,order.lines[index].quantity
        ));
        records.forEach((line,index)=>{
          if (changes[index].used === 0) tx.delete(line.reservation);
          else tx.set(line.reservation,changes[index]);
        });
      }
      const at = clock();
      const revision = order.revision + 1;
      tx.update(ref,{
        status:target, reason, lines:proposed, updatedAt:at, revision,
        history:[...(order.history ?? []).slice(-99),{status:target,at,name:actor.name,role:actor.role}],
      });
      return { id, revision };
    });
  }

  return { session, submit, decide };
}

module.exports = { createWorkflow, inventoryId, WorkflowError };
