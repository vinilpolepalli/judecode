"""licences.py FOLDER : writes the licence list of the terminal UI, for a folder made by prepare.sh, to THIRD_PARTY_LICENSES
next to this file. Run it after a change of UPSTREAM or of what the UI is built from. Needs cargo.

script/release.sh adds the list to the one of judecode. It stops here when a package has a licence that nobody looked at.
"""
import json, os, re, subprocess, sys, textwrap

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.abspath(sys.argv[1])
TARGETS = ("aarch64-apple-darwin", "aarch64-unknown-linux-gnu", "x86_64-unknown-linux-gnu")
FINE = {"0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0", "CC0-1.0", "CDLA-Permissive-2.0", "ISC", "MIT", "MIT-0", "Unicode-3.0", "Unicode-DFS-2016", "Unlicense", "Zlib", "bzip2-1.0.6"}
MPL = ("MPL-2.0", "MPL-2.0+")
RULE = "=" * 118


def run(*command):
    return subprocess.run(command, cwd=root, capture_output=True, text=True, check=True).stdout


known = {(p["name"], p["version"]): p for p in json.loads(run("cargo", "metadata", "--format-version", "1", "--locked"))["packages"]}
used = set()
for target in TARGETS:
    for line in run("cargo", "tree", "-p", "judecode-tui", "-e", "normal,no-proc-macro", "--target", target, "--prefix", "none", "-f", "{p}", "--locked").splitlines():
        found = re.match(r"(\S+) v(\S+)", line)
        if found:
            used.add((found[1], found[2]))

CHANGED = {"crossterm": "changed by crossterm.patch in packages/pager"}
outside = sorted(k for k in used if known[k]["source"] is not None or k[0] in CHANGED)
mpl = []
for key in outside:
    licence = known[key]["license"] or ""
    choices = [set(re.split(r"\s+AND\s+", part.strip("() "))) for part in re.split(r"\s+OR\s+|/", re.sub(r"\(([^()]*)\)", lambda m: m[1].split(" OR ")[0], licence))]
    if any(names <= FINE for names in ({re.sub(r" WITH LLVM-exception$", "", n.strip("() ")) for n in c} for c in choices)):
        continue
    if licence in MPL:
        mpl.append(key)
    else:
        sys.exit(f"{key[0]} {key[1]} has a licence that nobody looked at: {licence or 'none'}")

upstream = open(f"{root}/THIRD-PARTY-NOTICES", encoding="utf-8").read()
vendored = open(f"{root}/third_party/NOTICE", encoding="utf-8").read()
mermaid = open(f"{root}/third_party/mermaid-to-svg/THIRD_PARTY_NOTICES", encoding="utf-8").read()
TEXT = re.compile(r"(?i)(un)?(licen[cs]e|copying|copyright|notice)([-._].*)?$")
CODE = re.compile(r"\.(rs|py|sh)$")
SKIP = {"tests", "test", "test_data", "testdata", "scripts", "target", ".git", "examples", "benches", "winhttp", "dotzlib", "cmake"}


def texts(key):
    folder = os.path.dirname(known[key]["manifest_path"])
    for base, folders, files in os.walk(folder):
        folders[:] = sorted(f for f in folders if f not in SKIP)
        for name in sorted(files):
            if TEXT.match(name) and not CODE.search(name):
                yield os.path.relpath(os.path.join(base, name), folder), open(os.path.join(base, name), encoding="utf-8", errors="replace").read().strip()


parts, seen = [], {}
for key in outside:
    named = f"\n{key[0]} {key[1]}\n" in upstream
    # Upstream's file has the packages it names. What a package brings along from others is added here.
    here_too = [(name, text) for name, text in texts(key) if text and (not named or os.sep in name)]
    if not named and not here_too:
        here_too = [("Cargo.toml", f"Licence: {known[key]['license']}. The package has no licence text of its own; the standard text is in part 3.\nAuthors: {', '.join(known[key]['authors']) or 'not named'}")]
    for name, text in here_too:
        first = seen.setdefault(text, f"{key[0]} {key[1]}, {name}")
        same = first != f"{key[0]} {key[1]}, {name}"
        parts.append(f"{'-' * 118}\n{key[0]} {key[1]}, {name}\n{'-' * 118}\n" + (f"The same text as {first}." if same else text))


def where(key):
    # A package can come from a commit instead of crates.io, and then its source is not the one crates.io has.
    commit = re.match(r"git\+(https://github\.com/[^?#]+?)(?:\.git)?(?:\?[^#]*)?#([0-9a-f]{40})$", known[key]["source"] or "")
    return f"{commit[1]}/tree/{commit[2]}" if commit else f"https://crates.io/crates/{key[0]}/{key[1]}"


git = next(k for k in outside if k[0] == "libgit2-sys")
mpl_list = "\n".join(f"  {name} {version}, {where((name, version))}" for name, version in mpl)
packages = "\n".join(f"{name} {version}  {known[(name, version)]['license']}  {known[(name, version)]['repository'] or where((name, version))}{f' ({CHANGED[name]})' if name in CHANGED else ''}" for name, version in outside)
wrap = lambda text: textwrap.fill(" ".join(text.split()), 118, break_long_words=False, break_on_hyphens=False)
out = f"""{RULE}
SOFTWARE BY OTHERS IN THE TERMINAL UI (factory/judecode-tui)
{RULE}

{wrap('''The terminal UI is a program of its own next to judecode. It is built from Grok Build, https://github.com/xai-org/grok-build, Copyright 2023-2026 SpaceXAI, under the Apache License 2.0, with the changes in packages/pager of the Jude Code repository, and from the software listed here. Part 1 names the parts whose licence asks for more than keeping its notice, part 2 lists every package, part 3 is the notice file of Grok Build with its licence texts, and part 4 has the texts of what that file does not name.''')}

{RULE}
PART 1. PARTS OF THE TERMINAL UI WITH FURTHER TERMS
{RULE}

Under the Mozilla Public License 2.0, unchanged. Their source is at these addresses:
{mpl_list}

{wrap(f'''libgit2 {git[1].split("+")[-1]}, linked statically, unchanged: GNU GPL 2 with an exception that allows linking it into other programs without restriction; its diff code (xdiff) is under the GNU LGPL 2.1 or later. The source is in the package libgit2-sys {git[1]}, {where(git)}, and attached to each release in the file whose name ends in ui-sources.tar.xz. The terminal UI is open source, so you can change libgit2 and build the UI again with it: packages/pager/README.md says how. You may modify it for your own use, and reverse engineer the program to debug such changes.''')}

{RULE}
PART 2. EVERY PACKAGE IN THE TERMINAL UI
{RULE}

{packages}

{RULE}
PART 3. THE NOTICE FILES OF GROK BUILD
{RULE}

{upstream.strip()}

{vendored.strip()}

{mermaid.strip()}

{RULE}
PART 4. TEXTS OF WHAT IS NOT NAMED ABOVE
{RULE}

""" + "\n\n".join(parts) + "\n"
open(f"{here}/THIRD_PARTY_LICENSES", "w", encoding="utf-8").write(out)
print(f"{len(outside)} packages, {len(mpl)} under the MPL, {len(parts)} texts added, {len(out)} bytes")
