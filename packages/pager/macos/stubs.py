"""stubs.py OUT : linker stubs for the Apple frameworks the UI calls. Each lists only names, written here by hand from
the undefined symbols the linker reported; nothing is taken from Apple's SDK."""
import os, sys

out = sys.argv[1]
SYMBOLS = {
    "CoreFoundation": "",
    "CoreServices": "",
    "Foundation": "",
    "AppKit": "",
    "Security": "",
    "SystemConfiguration": "",
    "IOKit": "",
    "CoreGraphics": "",
    "ApplicationServices": "",
    "ImageIO": "",
    "CoreText": "",
    "Carbon": "",
}
PATHS = {"ApplicationServices": "A", "CoreFoundation": "A", "CoreServices": "A", "Foundation": "C", "AppKit": "C", "Security": "A",
         "SystemConfiguration": "A", "IOKit": "A", "CoreGraphics": "A", "ImageIO": "A", "CoreText": "A", "Carbon": "A"}
extra = {}
if len(sys.argv) > 2:
    for line in open(sys.argv[2]):
        name, _, syms = line.strip().partition(":")
        extra[name] = syms.split()


def tbd(install, symbols, classes=()):
    text = ["--- !tapi-tbd", "tbd-version:     4", "targets:         [ arm64-macos ]", f"install-name:    '{install}'", "current-version: 1.0", "compatibility-version: 1.0"]
    if symbols or classes:
        text += ["exports:", "  - targets:         [ arm64-macos ]"]
        if symbols: text.append("    symbols:         [ " + ", ".join(sorted(set(symbols))) + " ]")
        if classes: text.append("    objc-classes:    [ " + ", ".join(sorted(set(classes))) + " ]")
    return "\n".join(text + ["...", ""])


for name, version in PATHS.items():
    d = f"{out}/Frameworks/{name}.framework"
    os.makedirs(d, exist_ok=True)
    everything = extra.get(name, [])
    classes = [s[len("_OBJC_CLASS_$_"):] for s in everything if s.startswith("_OBJC_CLASS_$_")]
    plain = [s for s in everything if not s.startswith("_OBJC_CLASS_$_")]
    open(f"{d}/{name}.tbd", "w").write(tbd(f"/System/Library/Frameworks/{name}.framework/Versions/{version}/{name}", plain, classes))
os.makedirs(f"{out}/lib", exist_ok=True)
for lib, install in (("libobjc", "/usr/lib/libobjc.A.dylib"), ("libiconv", "/usr/lib/libiconv.2.dylib")):
    open(f"{out}/lib/{lib}.tbd", "w").write(tbd(install, extra.get(lib, [])))
