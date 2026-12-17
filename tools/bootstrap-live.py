#!/usr/bin/env python3
"""Initialize actual sales capacities and two explicitly authorized pilot devices.
Never writes an order or resets an existing reservation. Requires operator IAM."""
import argparse
import importlib.util
import json
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

parser=argparse.ArgumentParser()
parser.add_argument("project")
parser.add_argument("rep_uid")
parser.add_argument("head_uid")
parser.add_argument("--account", required=True)
parser.add_argument("--apply", action="store_true")
args=parser.parse_args()
if not args.apply or args.rep_uid==args.head_uid or not all(v.isalnum() for v in [args.rep_uid,args.head_uid]):
    parser.error("Use --apply and two different valid Firebase device UIDs.")
root=Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location("catalog_export",root/"tools"/"export-catalog.py")
exporter=importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)
files=sorted(p for p in (root/"Batches").glob("*.xlsx") if not p.name.startswith("~$"))
if not files:
    raise SystemExit("No sales files found under Batches.")
records=exporter.catalog(root/"Mapping.xlsx",files)
pharmacies={}
for r in records:
    code=r["pharmacy"]
    if not code or "/" in code or code=="TEST-PHARMACY-001":
        raise ValueError("Invalid or reserved pharmacy code.")
    p=pharmacies.setdefault(code,{k:r[k] for k in ["rep","pharmacy","pharmacyName","supervisor"]}|{"items":{},"used":{},"lastOrder":"","lastRevision":0})
    if p["rep"]!=r["rep"] or p["supervisor"]!=r["supervisor"]:
        raise ValueError("Conflicting ownership at "+code)
    key=json.dumps([r["product"],r["batch"]],ensure_ascii=False,separators=(",",":"))
    p["items"][key]={k:r[k] for k in ["product","batch","capacity","expiry"]}
names=sorted({p["rep"] for p in pharmacies.values()})
print(f"Loaded {len(files)} workbooks, {len(pharmacies)} pharmacies, {len(records)} batch balances.",flush=True)

def field(v):
    if isinstance(v,bool): return {"booleanValue":v}
    if isinstance(v,int): return {"integerValue":str(v)}
    if isinstance(v,str): return {"stringValue":v}
    if isinstance(v,list): return {"arrayValue":{"values":[field(x) for x in v]}}
    if isinstance(v,dict): return {"mapValue":{"fields":{k:field(x) for k,x in v.items()}}}
    raise TypeError(type(v))

def decode(f):
    if "stringValue" in f:return f["stringValue"]
    if "integerValue" in f:return int(f["integerValue"])
    if "booleanValue" in f:return f["booleanValue"]
    if "mapValue" in f:return {k:decode(v) for k,v in f["mapValue"].get("fields",{}).items()}
    if "arrayValue" in f:return [decode(v) for v in f["arrayValue"].get("values",[])]
    return f

def decoded(doc):
    return {k:decode(v) for k,v in doc.get("fields",{}).items()}
base=f"projects/{args.project}/databases/(default)/documents"
url="https://firestore.googleapis.com/v1/"+base
token=subprocess.check_output(["gcloud","auth","print-access-token",f"--account={args.account}"],text=True).strip()
def request(suffix, data=None, missing_ok=False):
    req=urllib.request.Request(url+suffix,
        data=None if data is None else json.dumps(data,ensure_ascii=False,separators=(",",":")).encode("utf-8"),
        headers={"Authorization":f"Bearer {token}","Content-Type":"application/json"},
        method="GET" if data is None else "POST")
    try:
        with urllib.request.urlopen(req,timeout=120) as response:return json.load(response)
    except urllib.error.HTTPError as e:
        if missing_ok and e.code==404:return None
        raise RuntimeError(f"Firestore HTTP {e.code}: {e.read().decode()[:1500]}") from None

def write(path,data):
    return {"update":{"name":base+"/"+path,"fields":{k:field(v) for k,v in data.items()}},"currentDocument":{"exists":False}}
def get_doc(path):
    return request("/"+urllib.parse.quote(path,safe="/"),missing_ok=True)

existing={}
page=""
while True:
    result=request("/returnSparkStock?"+urllib.parse.urlencode({"pageSize":100,"pageToken":page}))
    for doc in result.get("documents",[]):existing[doc["name"].rsplit("/",1)[1]]=decoded(doc)
    page=result.get("nextPageToken","")
    if not page:break
writes=[]
for code,p in pharmacies.items():
    if len(json.dumps(p,ensure_ascii=False).encode())>500000:
        raise ValueError("Catalog too large: "+code)
    if code in existing:
        old=existing[code]
        if any(old.get(k)!=p[k] for k in ["rep","pharmacy","pharmacyName","supervisor"]) or ({k:{f:v for f,v in item.items() if f!="expiry"} for k,item in old.get("items",{}).items()} != {k:{f:v for f,v in item.items() if f!="expiry"} for k,item in p["items"].items()}):
            raise ValueError("Existing stock differs; no balances overwritten: "+code)
        continue
    writes.append(write("returnSparkStock/"+code,p))
config=get_doc("returnSparkConfig/representatives")
if config is not None and sorted(decoded(config).get("names",[]))!=names:
    raise ValueError("Existing representatives differ; no configuration overwritten.")
tail=[]
if config is None:tail.append(write("returnSparkConfig/representatives",{"names":names}))
profiles={
    args.rep_uid:{"active":True,"role":"rep","displayName":"","representativeName":"","selectionAllowed":True},
    args.head_uid:{"active":True,"role":"head","displayName":"رئيس قسم الطلبيات"},
}
for uid,profile in profiles.items():
    path="returnPilotDevices/"+uid
    old=get_doc(path)
    if old is None:tail.append(write(path,profile))
    else:
        d=decoded(old)
        if not d.get("active") or d.get("role")!=profile["role"] or (profile["role"]=="rep" and d.get("representativeName") not in ["",*names]):
            raise ValueError("Existing device profile is different; no profile overwritten.")
total=len(writes)
for i in range(0,total,80):
    part=writes[i:i+80]
    if len(json.dumps({"writes":part},ensure_ascii=False).encode())>8_000_000:
        raise ValueError("Batch exceeds safe request size")
    request(":commit",{"writes":part})
    print(f"Initialized {min(i+80,total)}/{total} new pharmacies.",flush=True)
if tail:request(":commit",{"writes":tail})
print("SUCCESS: Actual balances and authorized device profiles ready. No order was created.")
