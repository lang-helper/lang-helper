"""生成 web/data/poke.json：宝可梦、招式、特性的中 / 日 / 英名称表（宝可梦查询用它认名字，不用去各个 wiki 搜）。

数据来自 PokeAPI 的公开 CSV（https://github.com/PokeAPI/pokeapi ，BSD 3-Clause）。出了新世代时重新跑一次：
    python dev/build-poke.py

每行的格式（zhHant 只在和简体不同时才有，否则是空字符串）：
    types      [zh, ja, en]，下标 = 属性编号 - 1
    pokemon    [编号, zh, ja, en, zhHant, [属性下标…]]
    moves      [编号, zh, ja, en, zhHant, 属性下标, 分类(1 变化 2 物理 3 特殊), 威力, 命中, PP]（没有的数值是 0）
    abilities  [编号, zh, ja, en, zhHant]
    chains     [图鉴编号…]，一条进化链一行：进化前在前，分支按图鉴编号；没有进化的不列
"""

import csv
import io
import json
import sys
import urllib.request
from pathlib import Path

BASE = "https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv/"
OUT = Path(__file__).resolve().parent.parent / "web" / "data" / "poke.json"
ZH, ZH_HANT, JA, JA_KANA, EN = "12", "4", "11", "1", "9"


def rows(name):
    with urllib.request.urlopen(BASE + name + ".csv", timeout=60) as r:
        return list(csv.DictReader(io.StringIO(r.read().decode("utf-8"))))


def names(table, key):
    out = {}
    for r in rows(table):
        out.setdefault(int(r[key]), {})[r["local_language_id"]] = r["name"].strip()
    return out


def four(n):
    hant, en = n.get(ZH_HANT, ""), n.get(EN, "")
    zh = n.get(ZH) or hant
    return [zh, n.get(JA) or n.get(JA_KANA, ""), en, hant if hant != zh else ""]


def chains():
    """进化链，按「先自己、再依次每个分支」排：皮丘 → 皮卡丘 → 雷丘；刺尾虫 → 甲壳茧 → 狩猎凤蝶 → 盾甲茧 → 毒粉蛾"""
    kids = {}
    for r in rows("pokemon_species"):
        kids.setdefault(int(r["evolves_from_species_id"] or 0), []).append(int(r["id"]))

    def walk(i):
        return [i] + [x for k in sorted(kids.get(i, [])) for x in walk(k)]

    return [c for root in sorted(kids[0]) if len(c := walk(root)) > 1]


def main():
    num = lambda s: int(s) if s else 0
    types = names("type_names", "type_id")
    tn = [four(types[i])[:3] for i in range(1, 19)]

    ptypes = {}
    for r in rows("pokemon_types"):
        ptypes.setdefault(int(r["pokemon_id"]), []).append((int(r["slot"]), int(r["type_id"]) - 1))
    species = names("pokemon_species_names", "pokemon_species_id")
    pokemon = [[i, *four(n), [t for _, t in sorted(ptypes.get(i, []))]] for i, n in sorted(species.items())]

    mn = names("move_names", "move_id")
    moves = [
        [i, *four(mn[i]), int(r["type_id"]) - 1, int(r["damage_class_id"]), num(r["power"]), num(r["accuracy"]), num(r["pp"])]
        for r in rows("moves")
        if (i := int(r["id"])) < 10000 and i in mn
    ]
    an = names("ability_names", "ability_id")
    abilities = [[i, *four(an[i])] for r in rows("abilities") if r["is_main_series"] == "1" and (i := int(r["id"])) in an]

    data = {"types": tn, "pokemon": pokemon, "moves": moves, "abilities": abilities, "chains": chains()}
    OUT.parent.mkdir(exist_ok=True)
    body = ",\n".join(
        f'"{k}":[\n' + ",\n".join(json.dumps(x, ensure_ascii=False, separators=(",", ":")) for x in v) + "\n]" for k, v in data.items()
    )
    OUT.write_text("{" + body + "}\n", encoding="utf-8", newline="\n")
    for k, v in data.items():
        print(k, len(v), "missing name:", [] if k == "chains" else [x for x in v if not all(x[1:4] if k != "types" else x)][:5])
    print(OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
