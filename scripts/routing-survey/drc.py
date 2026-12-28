# drc.py <drc.json> -> JSON: unrouted, and violation counts by type (library and courtyard noise kept, labelled)
import sys, json, collections
d = json.load(open(sys.argv[1]))
c = collections.Counter(v["type"] for v in d["violations"])
print(json.dumps({"unrouted": len(d.get("unconnected_items", [])), "violations": dict(sorted(c.items()))}))
