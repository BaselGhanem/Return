#!/usr/bin/env python3
import argparse
import json
from pathlib import Path
from datetime import date, datetime
from openpyxl.utils.datetime import from_excel
from unicodedata import normalize

from openpyxl import load_workbook


def text(value):
    return " ".join(normalize("NFKC", "" if value is None else str(value)).split())


def source_rows(file, sheet, fields):
    workbook = load_workbook(file, read_only=True, data_only=True)
    try:
        rows = iter(workbook[sheet].values)
        headers = [text(value) for value in next(rows)]
        columns = [headers.index(field) for field in fields]
        for row in rows:
            yield tuple(row[index] for index in columns)
    finally:
        workbook.close()


def number(value):
    if value is None or value == "":
        return 0
    return float(value)


def expiry_date(value):
    if isinstance(value, (date,datetime)):
        return value.strftime("%Y-%m-%d")
    if isinstance(value,(int,float)):
        return from_excel(value).strftime("%Y-%m-%d")
    for fmt in ("%Y-%m-%d","%d/%m/%Y","%d-%m-%Y"):
        try: return datetime.strptime(text(value),fmt).strftime("%Y-%m-%d")
        except ValueError: pass
    raise ValueError("Invalid expiry: "+text(value))


def catalog(mapping, sales):
    supervisors = {}
    for name, owner in source_rows(mapping, "Supervisors", ("اسم المندوب", "اسم المشرف")):
        name, owner = text(name), text(owner)
        if not name or not owner:
            continue
        if name in supervisors and supervisors[name] != owner:
            raise ValueError(f"Conflicting supervisor mapping: {name}")
        supervisors[name] = owner

    entries = {}
    fields = ("اسم المندوب", "كود الصيدلية", "اسم الصيدلية", "اسم الصنف", "Batch", "الكمية المباعة", "البونص", "تاريخ الانتهاء")
    for path in sorted(sales):
        for raw_row in source_rows(path, "Sales", fields):
            rep, pharmacy, name, product, batch = map(text, raw_row[:5])
            if not all((rep, pharmacy, name, product, batch)):
                continue
            if rep not in supervisors:
                raise ValueError(f"Missing supervisor mapping: {rep}")
            key = (rep, pharmacy, product, batch)
            record = entries.setdefault(key, {
                "rep": rep, "pharmacy": pharmacy, "pharmacyName": name,
                "product": product, "batch": batch, "supervisor": supervisors[rep],
                "quantity": 0, "bonus": 0,
            })
            expiry=expiry_date(raw_row[7])
            if record.get("expiry",expiry)!=expiry:
                raise ValueError(f"Conflicting expiry: {product} {batch}")
            record["expiry"]=expiry
            record["pharmacyName"] = name
            record["quantity"] += number(raw_row[5])
            record["bonus"] += number(raw_row[6])

    if not entries:
        raise ValueError("No catalog entries found in the supplied workbooks.")
    for record in entries.values():
        record["capacity"] = int(max(record.pop("quantity"), 0) + max(record.pop("bonus"), 0))
    return list(entries.values())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mapping", type=Path)
    parser.add_argument("sales", type=Path, nargs="+")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    records = catalog(args.mapping, args.sales)
    with args.output.open("w", encoding="utf-8") as target:
        for record in records:
            target.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"Prepared {len(records):,} balances without importing returns.")


if __name__ == "__main__":
    main()
