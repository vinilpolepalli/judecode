"""Is there anything to learn from the labelled set `judecode learn` made?

For each decision type: how many records, how many of each answer, and how well a fixed rule and a logistic regression
tell the answers apart on the held-out sessions (AUC: 0.5 is a coin toss, 1.0 is perfect). The regression sees what the
decision model would see: the words of the rendered question, plus its facts as numbers. It is fitted on train, its
strength is chosen on valid, and the held-out sessions are scored once. Intervals resample whole sessions.

Needs numpy and scikit-learn, which judecode itself does not. Run:
  python signal_test.py [~/.jude-code/chats/decisions.db] [--extra texts.jsonl]
--extra adds a text per record ({"id", "text"}) to see whether showing the model more would help.
"""
import argparse, collections, json, math, os, re, sqlite3
import numpy as np
from scipy.sparse import csr_matrix, hstack
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import GroupKFold

ap = argparse.ArgumentParser()
ap.add_argument("db", nargs="?", default=os.path.expanduser("~/.jude-code/chats/decisions.db"))
ap.add_argument("--extra")
args = ap.parse_args()
db = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
db.row_factory = sqlite3.Row
extra = {}
if args.extra:
    for line in open(args.extra):
        row = json.loads(line)
        extra[row["id"]] = row["text"]

def load(kind):
    out = []
    for r in db.execute("SELECT id, session, step, state, label, meta FROM decisions WHERE type = ? ORDER BY ts", (kind,)):
        state, meta = json.loads(r["state"]), json.loads(r["meta"])
        out.append(dict(id=r["id"], session=r["session"], context=meta["context"], split=meta["split"], state=state, meta=meta, y=int(json.loads(r["label"]) == "yes")))
    return out

def numbers(r):
    f = {"step": math.log1p(r["state"].get("step") or 0)}
    for k, v in r["state"]["facts"].items():
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            f[k] = v if k == "kept_share" else math.log1p(max(0, v))
        else:
            f[f"{k}={v}"] = 1.0
    return f

TEXT = {
    "facts": lambda r: "",
    "facts + recent": lambda r: " ".join(r["state"].get("recent", [])),
    "question as rendered": lambda r: (r["state"].get("task") or "")[:700] + "\n" + "\n".join(r["state"].get("recent", [])) + "\n" + (r["state"].get("said") or "")[:500],
    "question + the call": lambda r: TEXT["question as rendered"](r) + "\n" + " ".join("ask_" + w for w in re.findall(r"\w{2,}", r["meta"].get("asked", ""))),
    "question + the call + the view": lambda r: TEXT["question + the call"](r) + "\n" + " ".join("view_" + w for w in re.findall(r"\w{2,}", extra.get(r["id"], ""))[:600]),
}

class Model:
    def __init__(self, text, c):
        self.text, self.c = TEXT[text], c
        self.words = None if text == "facts" else TfidfVectorizer(min_df=3, max_features=60000, ngram_range=(1, 2), sublinear_tf=True, token_pattern=r"\w{2,}")

    def _x(self, rows, fit=False):
        facts = [numbers(r) for r in rows]
        if fit:
            keys = sorted({k for f in facts for k in f})
            self.at = {k: i for i, k in enumerate(keys)}
            dense = np.zeros((len(rows), len(keys)))
            for i, f in enumerate(facts):
                for k, v in f.items():
                    dense[i, self.at[k]] = v
            self.mean, self.sd = dense.mean(0), dense.std(0) + 1e-9
        dense = np.zeros((len(rows), len(self.at)))
        for i, f in enumerate(facts):
            for k, v in f.items():
                if k in self.at:
                    dense[i, self.at[k]] = v
        parts = [csr_matrix((dense - self.mean) / self.sd * 0.3)]
        if self.words is not None:
            docs = [self.text(r) for r in rows]
            parts.append(self.words.fit_transform(docs) if fit else self.words.transform(docs))
        return hstack(parts).tocsr()

    def fit(self, rows):
        self.lr = LogisticRegression(C=self.c, max_iter=2000, class_weight="balanced").fit(self._x(rows, True), [r["y"] for r in rows])
        return self

    def score(self, rows):
        return self.lr.decision_function(self._x(rows))

def auc(rows, s):
    y = [r["y"] for r in rows]
    return roc_auc_score(y, s) if 0 < sum(y) < len(y) else float("nan")

def interval(rows, s, by, other=None, n=1000):
    groups = collections.defaultdict(list)
    for i, r in enumerate(rows):
        groups[r[by]].append(i)
    groups, rng, out, s = [np.array(g) for g in groups.values()], np.random.default_rng(7), [], np.asarray(s)
    y = np.array([r["y"] for r in rows])
    for _ in range(n):
        idx = np.concatenate([groups[j] for j in rng.integers(0, len(groups), len(groups))])
        if 0 < y[idx].sum() < len(idx):
            out.append(roc_auc_score(y[idx], s[idx]) - (roc_auc_score(y[idx], np.asarray(other)[idx]) if other is not None else 0))
    return np.percentile(out, [2.5, 97.5]) if out else (float("nan"),) * 2

def rate_rule(train, key):
    """One number per value of a fact: the share of yes in training."""
    base, by = np.mean([r["y"] for r in train]), collections.defaultdict(list)
    for r in train:
        by[key(r)].append(r["y"])
    rates = {k: (sum(v) + 5 * base) / (len(v) + 5) for k, v in by.items()}
    return lambda rows: [rates.get(key(r), base) for r in rows]

RULES = {
    "keep_output": {"rule: longer output, more needed": lambda tr: lambda rows: [r["state"]["facts"]["characters"] for r in rows], "rule: rate per kind of output": lambda tr: rate_rule(tr, lambda r: r["meta"]["class"])},
    "stop_now": {"rule: later step, more likely done": lambda tr: lambda rows: [r["state"]["step"] for r in rows], "rule: fewer failed checks, done": lambda tr: lambda rows: [-r["state"]["facts"]["failed_checks"] for r in rows]},
    "is_done": {"rule: last tests passed": lambda tr: lambda rows: [r["state"]["facts"]["last_check"] == "pass" for r in rows]},
}

def show(name, rows, s, ref=None):
    a, b, c = auc(rows, s), interval(rows, s, "session"), interval(rows, s, "context")
    line = f"  {name:38} {a:.3f}  by session [{b[0]:.3f}, {b[1]:.3f}]  by session file [{c[0]:.3f}, {c[1]:.3f}]"
    if ref is not None:
        d = interval(rows, s, "context", ref)
        line += f"  minus rule {a - auc(rows, ref):+.3f} [{d[0]:+.3f}, {d[1]:+.3f}]"
    print(line)

for kind in ["keep_output", "stop_now", "is_done"]:
    rows = load(kind)
    part = {k: [r for r in rows if r["split"] == k] for k in ["train", "valid", "holdout", "late"]}
    print(f"\n== {kind}: {len(rows)} records, {100 * np.mean([r['y'] for r in rows]):.1f}% yes" if rows else f"\n== {kind}: none")
    for k, p in part.items():
        if p:
            top = collections.Counter(r["session"] for r in p).most_common(1)[0][1]
            print(f"  {k:8} {len(p):5} records  {100 * np.mean([r['y'] for r in p]):5.1f}% yes  {len({r['session'] for r in p}):4} sessions  {len({r['context'] for r in p}):4} session files  largest session {100 * top / len(p):.0f}%")
    texts = [t for t in TEXT if t != "question + the call + the view" or extra]
    if kind != "keep_output":
        texts = texts[:3]
    fit_on = part["train"]
    if len(part["holdout"]) >= 100 and len(fit_on) >= 100:
        print(" held-out sessions, scored once:")
        rules = {name: make(fit_on)(part["holdout"]) for name, make in RULES[kind].items()}
        for name, s in rules.items():
            show(name, part["holdout"], s)
        best_rule = max(RULES[kind], key=lambda name: auc(part["valid"], RULES[kind][name](fit_on)(part["valid"])) if part["valid"] else 0)
        for text in texts:
            grid = [0.03, 0.1, 0.3, 1, 3, 10]
            tuned = [auc(part["valid"], Model(text, c).fit(fit_on).score(part["valid"])) for c in grid]
            c = grid[int(np.nanargmax(tuned))] if not all(map(math.isnan, tuned)) else 1
            show(f"regression: {text} (C={c})", part["holdout"], Model(text, c).fit(fit_on).score(part["holdout"]), rules[best_rule])
        print(f"  (the rule compared against is the one that did better on valid: {best_rule})")
    # Every session in turn, for the types with too few held-out records to say anything.
    y = [r["y"] for r in rows]
    if len(rows) >= 60 and 0 < sum(y) < len(y):
        print(" five folds by session, over all records (settings fixed at C=1):")
        folds = list(GroupKFold(5).split(rows, y, [r["session"] for r in rows]))
        def cv(make):
            s = np.zeros(len(rows))
            for tr, te in folds:
                a, b = [rows[i] for i in tr], [rows[i] for i in te]
                z = np.asarray(make(a)(b), float)
                s[te] = (np.argsort(np.argsort(z)) + 0.5) / len(z)
            return s
        ref = None
        for name, make in RULES[kind].items():
            ref = cv(make)
            show(name, rows, ref)
        for text in texts:
            show(f"regression: {text}", rows, cv(lambda a, text=text: Model(text, 1).fit(a).score), ref)
