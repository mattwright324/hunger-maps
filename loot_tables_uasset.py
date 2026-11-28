"""
Decoder for DT_LootTables.uasset (UE5 zen/IoStore package, raw export from FModel).

FModel/CUE4Parse can't read this DataTable because the row struct LootTableRow is
STRUCT_SerializeNative (custom C++ serialization), so rows are not tagged/unversioned
properties. The native layout per row is:

    FName    RowName
    int32    EntryCount
    LootTableEntry[EntryCount]:
        uint8    bAlwaysSpawn
        float    Weight
        FSoftObjectPath ItemTable = FName PackageName, FName AssetName, FString SubPath
    double   WeightSum

Usage: python loot_tables_uasset.py <DT_LootTables.uasset> [out.json]
(default output: DT_LootTables.json next to the uasset)
"""
import json
import os
import struct
import sys


class Reader:
    def __init__(self, data, pos=0):
        self.b = data
        self.p = pos

    def read(self, fmt):
        v = struct.unpack_from("<" + fmt, self.b, self.p)
        self.p += struct.calcsize("<" + fmt)
        return v[0] if len(v) == 1 else v

    def fstring(self):
        n = self.read("i")
        if n == 0:
            return ""
        if n < 0:  # UTF-16, length includes null terminator
            s = self.b[self.p:self.p - 2 * n].decode("utf-16le")
            self.p += -2 * n
        else:
            s = self.b[self.p:self.p + n].decode("latin1")
            self.p += n
        return s.rstrip("\0")


def f32(value):
    """Shortest decimal that round-trips the float32 (e.g. 102.54692, not 102.54692077636719)."""
    for digits in range(1, 10):
        short = float(f"{value:.{digits}g}")
        if struct.pack("<f", short) == struct.pack("<f", value):
            return short
    return value


def read_name_map(b):
    """Zen package summary + name batch (UE 5.6 layout: name map starts at 0x3C)."""
    has_versioning, header_size = struct.unpack_from("<II", b, 0)
    if has_versioning:
        raise ValueError("Versioned zen packages are not supported")
    r = Reader(b, 0x3C)
    count = r.read("I")
    r.read("I")   # string bytes
    r.read("Q")   # hash version
    r.p += 8 * count  # hashes
    lengths = [struct.unpack_from(">h", b, r.p + 2 * i)[0] for i in range(count)]
    r.p += 2 * count
    names = []
    for length in lengths:
        if length < 0:  # wide string
            n = length & 0x7FFF
            names.append(b[r.p:r.p + 2 * n].decode("utf-16le"))
            r.p += 2 * n
        else:
            names.append(b[r.p:r.p + length].decode("latin1"))
            r.p += length
    return names, header_size


def read_loot_tables(path):
    with open(path, "rb") as f:
        b = f.read()
    names, header_size = read_name_map(b)
    r = Reader(b, header_size)

    def fname():
        index, number = r.read("II")
        name = names[index]
        return name if number == 0 else f"{name}_{number - 1}"

    # UDataTable unversioned properties: expect a single fragment with RowStruct only
    frag = r.read("H")
    value_num = frag >> 9
    if frag & 0x80 or value_num != 1:
        raise ValueError(f"Unexpected DataTable property header 0x{frag:04x}")
    r.read("i")  # RowStruct (FPackageIndex)
    r.read("i")  # UObject bHasGuid = false
    row_count = r.read("i")

    tables = {}
    item_tables = set()
    for _ in range(row_count):
        row_name = fname()
        entries = []
        for _ in range(r.read("i")):
            always_spawn = r.read("B") != 0
            weight = r.read("f")
            package, asset = fname(), fname()
            r.fstring()  # sub path, always empty here
            entries.append((always_spawn, weight, package, asset))
        weight_sum = r.read("d")
        tables[row_name] = {
            "weight_sum": weight_sum,
            "n_entries": len(entries),
            "entries": [
                {
                    "item_table": asset,
                    "item_table_path": f"{package}.{asset}",
                    "weight": f32(weight),
                    "pct": round(100 * weight / weight_sum, 4) if weight_sum else None,
                    "always_spawn": always_spawn,
                }
                for always_spawn, weight, package, asset in entries
            ],
        }
        item_tables.update(asset for *_, asset in entries)

    return {
        "_meta": {
            "source": "/Game/Data/Loot/DT_LootTables",
            "row_struct": "LootTableRow",
            "rows": row_count,
            "distinct_item_tables": len(item_tables),
            "note": "Decoded from raw uasset by loot_tables_uasset.py. pct = 100 * weight / weight_sum.",
        },
        "tables": tables,
    }


def write_json(data, path):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    print(f"Wrote {data['_meta']['rows']} rows to {path}")


def convert(uasset_path, json_path=None):
    """Decode the uasset and (over)write its JSON, by default next to it as DT_LootTables.json."""
    data = read_loot_tables(uasset_path)
    write_json(data, json_path or os.path.splitext(uasset_path)[0] + ".json")
    return data


if __name__ == "__main__":
    convert(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
