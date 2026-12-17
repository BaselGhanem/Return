#!/usr/bin/env python3
"""Backfill only expiry dates on the existing trusted catalog, never orders or used stock."""
import argparse, importlib.util, json, subprocess, urllib.request, urllib.parse, urllib.error
from pathlib import Path
parser=argparse.ArgumentParser()
parser.add_argument("project")
parser.add_argument("--account",required=True)
parser.add_argument("--apply",action="store_true")
args=parser.parse_args()
if not args.apply:parser.error("--apply required")
root=Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location("exporter",root/"tools"/"export-catalog.py")
exporter=importlib.util.module_from_spec(spec);spec.loader.exec_module(exporter)
files=sorted(x for x in (root/"Batches").glob("*.xlsx") if not x.name.startswith("~$"))
records=exporter.catalog(root/"Mapping.xlsx",files)
lookup={(r["rep"],r["pharmacy"],json.dumps([r["product"],r["batch"]],ensure_ascii=False,separators=(",",":"))):r["expiry"] for r in records}
base=f"projects/{args.project}/databases/(default)/documents"
url="https://firestore.googleapis.com/v1/"+base
token=subprocess.check_output(["gcloud","auth","print-access-token",f"--account={args.account}"],text=True).strip()
def request(suffix,data=None):
    req=urllib.request.Request(url+suffix,data=None if data is None else json.dumps(data,ensure_ascii=False,separators=(",",":")).encode(),headers={"Authorization":f"Bearer {token}","Content-Type":"application/json"},method="GET" if data is None else "POST")
    try:
        with urllib.request.urlopen(req,timeout=120) as res:return json.load(res)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Firestore HTTP {e.code}: {e.read().decode()[:1200]}") from None
page="";writes=[];missing=[];count=0
while True:
    result=request("/returnSparkStock?"+urllib.parse.urlencode({"pageSize":100,"pageToken":page}))
    for doc in result.get("documents",[]):
        fields=doc["fields"];code=fields["pharmacy"]["stringValue"];rep=fields["rep"]["stringValue"]
        if code=="TEST-PHARMACY-001":continue
        items=fields["items"]["mapValue"]["fields"];changed=False
        for key,value in items.items():
            expiry=lookup.get((rep,code,key));item=value["mapValue"]["fields"]
            if not expiry:
                missing.append((code,key));continue
            if item.get("expiry",{}).get("stringValue")!=expiry:
                if "expiry" in item:raise ValueError("Existing expiry differs; review catalog before overwrite: "+code+" "+key)
                item["expiry"]={"stringValue":expiry};changed=True
            count+=1
        if changed:
            writes.append({"update":{"name":doc["name"],"fields":{"items":fields["items"]}},"updateMask":{"fieldPaths":["items"]},"currentDocument":{"updateTime":doc["updateTime"]}})
    page=result.get("nextPageToken","")
    if not page:break
if missing:raise ValueError(f"{len(missing)} existing batches missing from workbooks; no writes made. First: {missing[0]}")
if not count:raise ValueError("No existing stock found.")
print(f"Verified {count} existing batches; {len(writes)} pharmacy documents need expiry.",flush=True)
for i in range(0,len(writes),60):
    part=writes[i:i+60]
    if len(json.dumps({"writes":part},ensure_ascii=False).encode())>8_000_000:raise ValueError("Request too large")
    request(":commit",{"writes":part})
    print(f"Updated {min(i+60,len(writes))}/{len(writes)} pharmacies.",flush=True)
print("SUCCESS: Expiry dates synchronized. Stock quantities, orders and reservations untouched.")
